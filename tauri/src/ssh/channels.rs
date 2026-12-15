//! Terminal and exec channels on an open connection.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::Msg;
use russh::{ChannelMsg, ChannelWriteHalf};
use tokio::sync::Notify;

use super::{describe, lookup, timed, SshCore, REQUEST_TIMEOUT};

/// Receives terminal output; `None` marks the end. Returns false when nobody listens anymore.
pub type Sink = Arc<dyn Fn(Option<&[u8]>) -> bool + Send + Sync>;

pub const MAX_WRITE: usize = 1024 * 1024;
pub const EXEC_LIMIT: usize = 16 * 1024 * 1024;
pub const SHELL_OUTPUT_BUDGET: usize = 512 * 1024;

/// Bounded unacknowledged-byte credit for terminal output backpressure.
pub struct OutputBudget {
    budget: usize,
    state: Mutex<(usize, bool)>,
    notify: Notify,
}

impl OutputBudget {
    pub fn new(budget: usize) -> Self {
        Self { budget, state: Mutex::new((0, false)), notify: Notify::new() }
    }

    pub async fn acquire(&self, bytes: usize) -> bool {
        loop {
            let notified = self.notify.notified();
            {
                let mut state = self.state.lock().unwrap();
                if state.1 {
                    return false;
                }
                if state.0 < self.budget {
                    state.0 = state.0.saturating_add(bytes);
                    return true;
                }
            }
            notified.await;
        }
    }

    pub fn release(&self, bytes: usize) {
        {
            let mut state = self.state.lock().unwrap();
            state.0 = state.0.saturating_sub(bytes);
        }
        self.notify.notify_waiters();
    }

    pub fn close(&self) {
        {
            let mut state = self.state.lock().unwrap();
            state.1 = true;
        }
        self.notify.notify_waiters();
    }
}

pub struct Shell {
    pub connection: u32,
    writer: tokio::sync::Mutex<ChannelWriteHalf<Msg>>,
    budget: Option<Arc<OutputBudget>>,
    reader_task: Mutex<Option<tokio::task::AbortHandle>>,
}

impl Shell {
    pub fn close_credit(&self) {
        if let Some(budget) = &self.budget {
            budget.close();
        }
    }

    pub async fn close(&self) {
        self.close_credit();
        if let Some(task) = self.reader_task.lock().unwrap().take() {
            task.abort();
        }
        let writer = self.writer.lock().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), writer.close()).await;
    }
}

/// Awaits a `ChannelMsg::Success` or `ChannelMsg::Failure` reply to a `want_reply = true` request.
/// Any early data sent by the server before `Success` is collected into `early`, bounded by
/// `max_early_bytes` so a server cannot OOM the process before the shell budget is active.
pub(crate) async fn await_reply(
    channel: &mut russh::Channel<Msg>,
    timeout: Duration,
    refused: &str,
    timed_out: &str,
    mut early: Option<&mut Vec<Vec<u8>>>,
    max_early_bytes: usize,
) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut buffered: usize = early
        .as_deref()
        .map(|buf| buf.iter().map(Vec::len).sum())
        .unwrap_or(0);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(timed_out.to_string());
        }
        match tokio::time::timeout(remaining, channel.wait()).await {
            Ok(Some(ChannelMsg::Success)) => return Ok(()),
            Ok(Some(ChannelMsg::Failure)) => return Err(refused.to_string()),
            Ok(Some(ChannelMsg::Close | ChannelMsg::Eof)) | Ok(None) => return Err(refused.to_string()),
            Ok(Some(ChannelMsg::Data { data })) | Ok(Some(ChannelMsg::ExtendedData { data, .. })) => {
                if let Some(buf) = early.as_deref_mut() {
                    buffered = buffered.saturating_add(data.len());
                    if buffered > max_early_bytes {
                        return Err("The server sent too much output before the shell started.".into());
                    }
                    buf.push(data.to_vec());
                }
            }
            Ok(Some(_)) => {}
            Err(_) => return Err(timed_out.to_string()),
        }
    }
}

fn terminal_size(cols: u32, rows: u32) -> Result<(u32, u32), String> {
    if !(1..=1000).contains(&cols) || !(1..=1000).contains(&rows) {
        return Err("The terminal size is invalid.".into());
    }
    Ok((cols, rows))
}

impl SshCore {
    /// Opens an interactive shell with an xterm-256color terminal of `cols` x `rows`.
    pub async fn open_shell(self: &Arc<Self>, connection: u32, cols: u32, rows: u32, sink: Sink) -> Result<u32, String> {
        self.open_shell_with_budget(connection, cols, rows, sink, None).await
    }

    pub async fn open_shell_with_budget(
        self: &Arc<Self>,
        connection: u32,
        cols: u32,
        rows: u32,
        sink: Sink,
        budget_bytes: Option<usize>,
    ) -> Result<u32, String> {
        let (cols, rows) = terminal_size(cols, rows)?;
        let conn = self.connection(connection)?;
        let mut channel = timed(REQUEST_TIMEOUT, conn.target().channel_open_session(), "The server did not open a session.").await?;
        let mut early = Vec::new();
        let early_limit = budget_bytes.unwrap_or(SHELL_OUTPUT_BUDGET);
        let setup = async {
            timed(REQUEST_TIMEOUT, channel.request_pty(true, "xterm-256color", cols, rows, 0, 0, &[]), "The server did not open a terminal.")
                .await?;
            await_reply(
                &mut channel,
                REQUEST_TIMEOUT,
                "The server refused to open a terminal (PTY).",
                "The server did not open a terminal.",
                Some(&mut early),
                early_limit,
            )
            .await?;
            timed(REQUEST_TIMEOUT, channel.request_shell(true), "The server did not start a shell.").await?;
            await_reply(
                &mut channel,
                REQUEST_TIMEOUT,
                "The server refused to start an interactive shell.",
                "The server did not start a shell.",
                Some(&mut early),
                early_limit,
            )
            .await
        }
        .await;
        if let Err(error) = setup {
            let _ = tokio::time::timeout(Duration::from_secs(2), channel.close()).await;
            return Err(error);
        }
        let (mut reader, writer) = channel.split();
        let id = self.next_id();
        let budget = budget_bytes.map(|b| Arc::new(OutputBudget::new(b)));
        let shell = Arc::new(Shell {
            connection,
            writer: tokio::sync::Mutex::new(writer),
            budget: budget.clone(),
            reader_task: Mutex::new(None),
        });
        {
            let mut shells = self.shells.lock().unwrap();
            if conn.is_closed() || !self.connections.lock().unwrap().contains_key(&connection) {
                drop(shells);
                let w = shell.writer.lock().await;
                let _ = tokio::time::timeout(Duration::from_secs(2), w.close()).await;
                return Err("The SSH connection is closed.".into());
            }
            shells.insert(id, shell.clone());
        }
        // Tells the page the terminal ended however the reader stops, closing included.
        struct End(Sink, std::sync::Weak<SshCore>, u32);
        impl Drop for End {
            fn drop(&mut self) {
                if let Some(core) = self.1.upgrade() {
                    if let Some(shell) = core.shells.lock().unwrap().remove(&self.2) {
                        shell.close_credit();
                    }
                }
                (self.0)(None);
            }
        }
        let end = End(sink, Arc::downgrade(self), id);
        let reader_abort = self.spawn(&conn, async move {
            for chunk in early {
                if let Some(ref b) = budget {
                    if !b.acquire(chunk.len()).await {
                        return;
                    }
                }
                if !(end.0)(Some(&chunk)) {
                    return;
                }
            }
            while let Some(message) = reader.wait().await {
                match message {
                    ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                        if let Some(ref b) = budget {
                            if !b.acquire(data.len()).await {
                                break;
                            }
                        }
                        if !(end.0)(Some(&data)) {
                            break;
                        }
                    }
                    ChannelMsg::Eof | ChannelMsg::Close => break,
                    _ => {}
                }
            }
            drop(end);
        });
        *shell.reader_task.lock().unwrap() = Some(reader_abort);
        Ok(id)
    }

    pub fn shell_ack(&self, id: u32, bytes: usize) {
        if let Some(shell) = self.shells.lock().unwrap().get(&id).cloned() {
            if let Some(budget) = &shell.budget {
                budget.release(bytes);
            }
        }
    }

    pub async fn shell_write(&self, id: u32, data: Vec<u8>) -> Result<(), String> {
        if data.len() > MAX_WRITE {
            return Err("Too much terminal input at once.".into());
        }
        let shell = lookup(&self.shells, id, "terminal")?;
        let writer = shell.writer.lock().await;
        writer.data_bytes(data).await.map_err(|error| describe(&error))
    }

    pub async fn shell_resize(&self, id: u32, cols: u32, rows: u32) -> Result<(), String> {
        let (cols, rows) = terminal_size(cols, rows)?;
        let shell = lookup(&self.shells, id, "terminal")?;
        let writer = shell.writer.lock().await;
        writer.window_change(cols, rows, 0, 0).await.map_err(|error| describe(&error))
    }

    pub async fn shell_close(&self, id: u32) {
        let shell = self.shells.lock().unwrap().remove(&id);
        if let Some(shell) = shell {
            shell.close_credit();
            let writer = shell.writer.lock().await;
            let _ = writer.eof().await;
            let _ = writer.close().await;
        }
    }

    /// Runs `command` without a terminal and returns its standard output (at most `EXEC_LIMIT`
    /// bytes, within `timeout`). Standard error is discarded. Used for the history import.
    pub async fn exec(&self, connection: u32, command: &str, timeout: Duration) -> Result<(Vec<u8>, Option<u32>), String> {
        if command.is_empty() || command.len() > 4096 {
            return Err("The command is invalid.".into());
        }
        let conn = self.connection(connection)?;
        let channel = timed(REQUEST_TIMEOUT, conn.target().channel_open_session(), "The server did not open a session.").await?;
        let (mut reader, writer) = channel.split();
        let run = async {
            writer.exec(true, command).await.map_err(|error| describe(&error))?;
            let mut output = Vec::new();
            let mut status = None;
            while let Some(message) = reader.wait().await {
                match message {
                    ChannelMsg::Data { data } => {
                        if output.len() + data.len() > EXEC_LIMIT {
                            return Err("The command printed more than 16 MiB.".to_string());
                        }
                        output.extend_from_slice(&data);
                    }
                    ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                    ChannelMsg::Failure => return Err("The server refused to run the command.".to_string()),
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            Ok((output, status))
        };
        let result = match tokio::time::timeout(timeout, run).await {
            Ok(result) => result,
            Err(_) => Err("The command did not finish in time.".into()),
        };
        // Always close the channel on completion, failure, or timeout so open channels never leak.
        let _ = tokio::time::timeout(Duration::from_secs(2), writer.close()).await;
        result
    }
}
