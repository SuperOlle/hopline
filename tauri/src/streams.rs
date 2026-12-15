//! Open byte streams the page holds by number: files (read by the page) and the local
//! terminal (pushed to the page by a reader thread). SSH runs in the SSH core; the page opens
//! no network connections of its own.
use std::collections::HashMap;
use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};

pub const MAX_STREAMS: usize = 64;
pub const PTY_OUTPUT_BUDGET: usize = 512 * 1024;
const BUSY: &str = "Close an existing Hopline session and try again.";

/// Bounded unacknowledged-byte credit for blocking PTY reader threads so rapid output (`yes`)
/// applies backpressure instead of growing memory unboundedly.
pub struct OutputCredit {
    budget: usize,
    state: Mutex<(usize, bool)>,
    ready: Condvar,
}

impl OutputCredit {
    pub fn new(budget: usize) -> Self {
        Self { budget, state: Mutex::new((0, false)), ready: Condvar::new() }
    }

    pub fn acquire(&self, bytes: usize) -> bool {
        let mut guard = self.state.lock().unwrap();
        while guard.0 >= self.budget && !guard.1 {
            guard = self.ready.wait(guard).unwrap();
        }
        if guard.1 {
            return false;
        }
        guard.0 = guard.0.saturating_add(bytes);
        true
    }

    pub fn release(&self, bytes: usize) {
        let mut guard = self.state.lock().unwrap();
        guard.0 = guard.0.saturating_sub(bytes);
        self.ready.notify_all();
    }

    pub fn close(&self) {
        let mut guard = self.state.lock().unwrap();
        guard.1 = true;
        self.ready.notify_all();
    }
}

pub struct Pty {
    master: Box<dyn MasterPty + Send>,
    #[cfg(not(windows))]
    writer: Box<dyn Write + Send>,
    #[cfg(windows)]
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    child: Box<dyn Child + Send + Sync>,
    /// Windows: the job holding the shell and what it starts; closing it ends them all.
    #[cfg(windows)]
    job: Option<job::Job>,
    /// Windows: notified once ConPTY's startup cursor-position query (ESC[6n) is answered.
    #[cfg(windows)]
    handshake: Arc<(Mutex<bool>, Condvar)>,
}

impl Pty {
    pub fn write_all(&mut self, data: &[u8]) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            let (lock, ready) = &*self.handshake;
            let guard = lock.lock().unwrap();
            let _ = ready.wait_timeout_while(guard, Duration::from_secs(2), |done| !*done);
            let mut writer = self.writer.lock().unwrap();
            writer.write_all(data)?;
            writer.flush()
        }
        #[cfg(not(windows))]
        {
            self.writer.write_all(data)?;
            self.writer.flush()
        }
    }
}

#[cfg(any(windows, test))]
mod conpty_dsr {
    use std::io::{self, Read, Write};
    use std::sync::{Arc, Condvar, Mutex};

    const DSR: &[u8] = b"\x1b[6n";
    const CPR: &[u8] = b"\x1b[1;1R";
    const SCAN_LIMIT: usize = 256;

    /// portable-pty 0.9 passes PSEUDOCONSOLE_INHERIT_CURSOR to CreatePseudoConsole, so ConPTY
    /// emits ESC[6n on startup and stalls child output (and swallows non-CPR input) until it
    /// receives a cursor position report (ESC[1;1R). This reader answers that one startup
    /// query and hides it so the terminal emulator does not send a second reply, then passes
    /// every later byte straight through (including ESC[6n from interactive programs).
    pub struct StartupDsrFilter<R, W> {
        inner: R,
        writer: Option<Arc<Mutex<W>>>,
        handshake: Arc<(Mutex<bool>, Condvar)>,
        pending: Vec<u8>,
        scanned: usize,
    }

    impl<R: Read, W: Write> StartupDsrFilter<R, W> {
        pub fn new(inner: R, writer: Arc<Mutex<W>>, handshake: Arc<(Mutex<bool>, Condvar)>) -> Self {
            Self { inner, writer: Some(writer), handshake, pending: Vec::new(), scanned: 0 }
        }

        fn mark_ready(&mut self) {
            self.writer = None;
            let (lock, ready) = &*self.handshake;
            let mut done = lock.lock().unwrap();
            if !*done {
                *done = true;
                ready.notify_all();
            }
        }

        fn trailing_dsr_prefix(data: &[u8]) -> usize {
            for len in (1..DSR.len()).rev() {
                if data.ends_with(&DSR[..len]) {
                    return len;
                }
            }
            0
        }

        fn find_dsr(data: &[u8]) -> Option<usize> {
            data.windows(DSR.len()).position(|window| window == DSR)
        }
    }

    impl<R, W> Drop for StartupDsrFilter<R, W> {
        fn drop(&mut self) {
            self.writer = None;
            let (lock, ready) = &*self.handshake;
            if let Ok(mut done) = lock.lock() {
                if !*done {
                    *done = true;
                    ready.notify_all();
                }
            }
        }
    }

    impl<R: Read, W: Write> Read for StartupDsrFilter<R, W> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if buf.is_empty() {
                return Ok(0);
            }
            if self.writer.is_none() && self.pending.is_empty() {
                return self.inner.read(buf);
            }
            loop {
                if self.writer.is_some() {
                    if let Some(pos) = Self::find_dsr(&self.pending) {
                        self.pending.drain(pos..pos + DSR.len());
                        if let Some(writer) = self.writer.take() {
                            if let Ok(mut guard) = writer.lock() {
                                let _ = guard.write_all(CPR).and_then(|_| guard.flush());
                            }
                        }
                        #[cfg(feature = "e2e")]
                        eprintln!("[e2e-pty] answered startup ESC[6n] at offset {pos}");
                        self.mark_ready();
                    }
                }
                let hold = if self.writer.is_some() {
                    if self.scanned + self.pending.len() >= SCAN_LIMIT {
                        #[cfg(feature = "e2e")]
                        eprintln!("[e2e-pty] no startup ESC[6n] within {SCAN_LIMIT} bytes");
                        self.mark_ready();
                        0
                    } else {
                        Self::trailing_dsr_prefix(&self.pending)
                    }
                } else {
                    0
                };
                let available = self.pending.len() - hold;
                if available > 0 {
                    let count = available.min(buf.len());
                    buf[..count].copy_from_slice(&self.pending[..count]);
                    self.pending.drain(..count);
                    self.scanned += count;
                    return Ok(count);
                }
                let mut chunk = [0u8; 4096];
                match self.inner.read(&mut chunk) {
                    Ok(0) => {
                        #[cfg(feature = "e2e")]
                        if self.writer.is_some() {
                            eprintln!("[e2e-pty] EOF before startup ESC[6n] (pending={} bytes)", self.pending.len());
                        }
                        self.mark_ready();
                        if self.pending.is_empty() {
                            return Ok(0);
                        }
                    }
                    Ok(size) => self.pending.extend_from_slice(&chunk[..size]),
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        self.mark_ready();
                        return Err(error);
                    }
                }
            }
        }
    }
}

#[cfg(windows)]
mod job {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    /// A job object that ends every process in it when Hopline closes it (or exits).
    pub struct Job(HANDLE);

    // SAFETY: a job handle may be used and closed from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        pub fn for_process(pid: u32) -> Result<Job, String> {
            let failed = || "Hopline could not set up the local shell's process group.".to_string();
            // SAFETY: plain Win32 calls on handles this function owns; the info struct is
            // zeroed and sized as the API expects.
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    return Err(failed());
                }
                let job = Job(handle);
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let size = std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
                if SetInformationJobObject(job.0, JobObjectExtendedLimitInformation, &info as *const _ as *const _, size) == 0 {
                    return Err(failed());
                }
                let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if process.is_null() {
                    return Err(failed());
                }
                let assigned = AssignProcessToJobObject(job.0, process);
                CloseHandle(process);
                if assigned == 0 {
                    return Err(failed());
                }
                Ok(job)
            }
        }

        pub fn terminate(&self) {
            // SAFETY: the handle is open until drop.
            unsafe { TerminateJobObject(self.0, 1) };
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closing the last handle ends the processes (KILL_ON_JOB_CLOSE).
            unsafe { CloseHandle(self.0) };
        }
    }
}

pub enum Stream {
    /// `durable` files are flushed to disk on close (vault and saved files).
    File { file: File, durable: bool },
    Pty(Pty),
}

fn closed() -> String {
    "The stream is closed.".into()
}

impl Stream {
    pub fn read(&mut self, limit: usize) -> Result<Vec<u8>, String> {
        let Stream::File { file, .. } = self else {
            return Err("This stream is read by the shell.".into());
        };
        let mut buffer = vec![0u8; limit];
        loop {
            match file.read(&mut buffer) {
                Ok(size) => {
                    buffer.truncate(size);
                    return Ok(buffer);
                }
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error) => return Err(format!("Hopline could not read the file: {error}")),
            }
        }
    }

    pub fn write(&mut self, data: &[u8]) -> Result<(), String> {
        let result = match self {
            Stream::File { file, .. } => file.write_all(data),
            Stream::Pty(pty) => pty.write_all(data),
        };
        result.map_err(|error| format!("Hopline could not write to the connection or file: {error}"))
    }

    pub fn resize(&mut self, columns: u32, rows: u32) -> Result<(), String> {
        let Stream::Pty(pty) = self else { return Err("Invalid terminal size.".into()) };
        let size = terminal_size(columns, rows)?;
        pty.master.resize(size).map_err(|error| format!("Hopline could not resize the terminal: {error}"))
    }

    pub fn close(self) -> Result<(), String> {
        match self {
            Stream::File { file, durable } => {
                if durable {
                    if let Err(error) = file.sync_all() {
                        // Cloud/pipe-backed Android SAF providers return EINVAL/ENOSYS/EOPNOTSUPP on fsync.
                        let non_syncable = matches!(error.kind(), ErrorKind::InvalidInput | ErrorKind::Unsupported);
                        #[cfg(unix)]
                        let non_syncable = non_syncable
                            || matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS | libc::EOPNOTSUPP));
                        if !non_syncable {
                            return Err("Could not close the file.".to_string());
                        }
                    }
                }
            }
            Stream::Pty(mut pty) => {
                #[cfg(feature = "e2e")]
                eprintln!("[e2e-pty] closing pid={:?} status_before_kill={:?}", pty.child.process_id(), pty.child.try_wait());
                // Hang up the whole process group, like closing a terminal window.
                #[cfg(unix)]
                if let Some(pid) = pty.child.process_id() {
                    unsafe { libc::killpg(pid as libc::pid_t, libc::SIGHUP) };
                }
                // Windows: end the shell and everything it started, then close the job handle
                // (KILL_ON_JOB_CLOSE) before waiting so the job is terminated before close returns.
                #[cfg(windows)]
                if let Some(job) = pty.job.take() {
                    job.terminate();
                    drop(job);
                }
                let deadline = Instant::now() + Duration::from_millis(500);
                let mut exited = false;
                while Instant::now() < deadline {
                    if matches!(pty.child.try_wait(), Ok(Some(_))) {
                        exited = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                if !exited {
                    let _ = pty.child.kill();
                    let _ = pty.child.wait();
                }
                drop(pty);
            }
        }
        Ok(())
    }
}

#[cfg(all(test, windows))]
impl Pty {
    fn resize_for_test(&mut self, columns: u32, rows: u32) {
        self.master.resize(terminal_size(columns, rows).unwrap()).unwrap();
    }
}

pub fn terminal_size(columns: u32, rows: u32) -> Result<PtySize, String> {
    let valid = |n: u32| (1..=65535).contains(&n);
    if !valid(columns) || !valid(rows) {
        return Err("Invalid terminal size.".into());
    }
    Ok(PtySize { rows: rows as u16, cols: columns as u16, pixel_width: 0, pixel_height: 0 })
}

/// The local shell. Linux: the user's shell (`$SHELL -i`). Android: `/system/bin/sh -i` with
/// a small fixed environment (as the 1.45 app had), at home in `directory`. Windows: the shell
/// chosen in Workspace settings (winshell.rs); `choice` is ignored elsewhere.
fn shell_command(directory: &Path, choice: Option<&str>) -> Result<CommandBuilder, String> {
    #[cfg(windows)]
    {
        let _ = directory;
        return crate::winshell::command(choice);
    }
    #[cfg(not(windows))]
    let _ = choice;
    #[cfg(target_os = "android")]
    {
        let mut command = CommandBuilder::new("/system/bin/sh");
        command.arg("-i");
        command.env_clear();
        command.env("PATH", "/system/bin:/system/xbin");
        command.env("HOME", directory);
        command.env("TERM", "xterm-256color");
        command.env("LANG", "C.UTF-8");
        Ok(command)
    }
    #[cfg(all(unix, not(target_os = "android")))]
    {
        let _ = directory;
        let shell = std::env::var("SHELL").ok().filter(|shell| !shell.is_empty()).unwrap_or_else(|| "/bin/sh".into());
        let mut command = CommandBuilder::new(&shell);
        command.arg("-i");
        command.env("TERM", "xterm-256color");
        Ok(command)
    }
}

/// Starts the local shell on a new pseudoterminal (ConPTY on Windows) in its own session.
pub fn open_pty(columns: u32, rows: u32, directory: &Path, choice: Option<&str>) -> Result<(Pty, Box<dyn Read + Send>), String> {
    let size = terminal_size(columns, rows)?;
    let mut command = shell_command(directory, choice)?;
    let failed = |error: String| format!("Hopline could not start the local shell: {error}");
    #[cfg(feature = "e2e")]
    let argv: Vec<String> = command.get_argv().iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
    let pair = native_pty_system().openpty(size).map_err(|e| failed(e.to_string()))?;
    command.cwd(directory);
    let mut child = pair.slave.spawn_command(command).map_err(|e| failed(e.to_string()))?;
    #[cfg(feature = "e2e")]
    eprintln!("[e2e-pty] spawned choice={choice:?} argv={argv:?} cwd={} pid={:?}", directory.display(), child.process_id());
    drop(pair.slave);
    #[cfg(windows)]
    let job = match child.process_id().map(job::Job::for_process) {
        Some(Ok(job)) => Some(job),
        // Without a job, closing still ends the shell itself (TerminateProcess).
        _ => None,
    };
    let reader = pair.master.try_clone_reader().map_err(|e| failed(e.to_string()));
    let writer = pair.master.take_writer().map_err(|e| failed(e.to_string()));
    let (reader, writer) = match (reader, writer) {
        (Ok(reader), Ok(writer)) => (reader, writer),
        (Err(error), _) | (_, Err(error)) => {
            let _ = child.kill();
            return Err(error);
        }
    };
    #[cfg(windows)]
    {
        let writer = Arc::new(Mutex::new(writer));
        let handshake = Arc::new((Mutex::new(false), Condvar::new()));
        let reader: Box<dyn Read + Send> = Box::new(conpty_dsr::StartupDsrFilter::new(
            reader,
            Arc::clone(&writer),
            Arc::clone(&handshake),
        ));
        Ok((Pty { master: pair.master, writer, child, job, handshake }, reader))
    }
    #[cfg(not(windows))]
    Ok((Pty { master: pair.master, writer, child }, reader))
}

#[derive(Default)]
pub struct Streams {
    next: AtomicU32,
    generation: AtomicU32,
    open: Mutex<HashMap<u32, Arc<Mutex<Option<Stream>>>>>,
    credits: Mutex<HashMap<u32, Arc<OutputCredit>>>,
}

impl Streams {
    pub fn generation(&self) -> u32 {
        self.generation.load(Ordering::SeqCst)
    }

    pub fn add(&self, stream: Stream) -> Result<u32, String> {
        let mut open = self.open.lock().unwrap();
        if open.len() >= MAX_STREAMS {
            drop(open);
            let _ = stream.close();
            return Err(BUSY.into());
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        open.insert(id, Arc::new(Mutex::new(Some(stream))));
        Ok(id)
    }

    /// Atomically registers a PTY stream and its output credit only if `close_all()` has not
    /// bumped `generation` since `pty_open` started. Otherwise closes the PTY immediately.
    pub fn add_pty(&self, stream: Stream, credit: Arc<OutputCredit>, expected_gen: u32) -> Result<u32, String> {
        let mut open = self.open.lock().unwrap();
        let mut credits = self.credits.lock().unwrap();
        if self.generation.load(Ordering::SeqCst) != expected_gen {
            drop(credits);
            drop(open);
            credit.close();
            let _ = stream.close();
            return Err(closed());
        }
        if open.len() >= MAX_STREAMS {
            drop(credits);
            drop(open);
            credit.close();
            let _ = stream.close();
            return Err(BUSY.into());
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        open.insert(id, Arc::new(Mutex::new(Some(stream))));
        credits.insert(id, credit);
        Ok(id)
    }

    pub fn ack(&self, id: u32, bytes: usize) {
        if let Some(credit) = self.credits.lock().unwrap().get(&id).cloned() {
            credit.release(bytes);
        }
    }

    pub fn with<T>(&self, id: u32, action: impl FnOnce(&mut Stream) -> Result<T, String>) -> Result<T, String> {
        let entry = self.open.lock().unwrap().get(&id).cloned().ok_or_else(closed)?;
        let mut guard = entry.lock().unwrap();
        action(guard.as_mut().ok_or_else(closed)?)
    }

    /// Closing an unknown or already closed stream succeeds.
    pub fn close(&self, id: u32) -> Result<(), String> {
        let entry = {
            let mut open = self.open.lock().unwrap();
            let credit = self.credits.lock().unwrap().remove(&id);
            if let Some(credit) = credit {
                credit.close();
            }
            open.remove(&id)
        };
        let Some(entry) = entry else { return Ok(()) };
        let stream = entry.lock().unwrap().take();
        stream.map(Stream::close).unwrap_or(Ok(()))
    }

    pub fn close_all(&self) {
        let (entries, credits): (Vec<_>, Vec<_>) = {
            let mut open = self.open.lock().unwrap();
            let mut creds = self.credits.lock().unwrap();
            self.generation.fetch_add(1, Ordering::SeqCst);
            (
                open.drain().map(|(_, entry)| entry).collect(),
                creds.drain().map(|(_, credit)| credit).collect(),
            )
        };
        for credit in credits {
            credit.close();
        }
        for entry in entries {
            if let Some(stream) = entry.lock().unwrap().take() {
                let _ = stream.close();
            }
        }
    }

    pub fn len(&self) -> usize {
        self.open.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_sizes_are_checked() {
        assert!(terminal_size(80, 24).is_ok());
        assert!(terminal_size(0, 24).is_err());
        assert!(terminal_size(80, 65536).is_err());
    }

    #[test]
    fn handles_are_limited_and_closing_twice_is_fine() {
        let dir = tempfile::tempdir().unwrap();
        let file = || Stream::File { file: File::create(dir.path().join("data")).unwrap(), durable: false };
        let streams = Streams::default();
        let mut ids = Vec::new();
        for _ in 0..MAX_STREAMS {
            ids.push(streams.add(file()).unwrap());
        }
        assert_eq!(streams.add(file()), Err(BUSY.into()));
        streams.close(ids[0]).unwrap();
        streams.close(ids[0]).unwrap();
        assert!(streams.with(ids[0], |s| s.write(b"x")).is_err());
        streams.close_all();
        assert_eq!(streams.len(), 0);
    }

    /// Strips ANSI CSI/OSC/ESC control sequences so ConPTY formatting cannot split matched text.
    fn strip_ansi(bytes: &[u8]) -> String {
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == 0x1b && i + 1 < bytes.len() {
                match bytes[i + 1] {
                    b'[' => {
                        i += 2;
                        while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                            i += 1;
                        }
                        if i < bytes.len() {
                            i += 1;
                        }
                        continue;
                    }
                    b']' => {
                        i += 2;
                        while i < bytes.len() {
                            if bytes[i] == 0x07 {
                                i += 1;
                                break;
                            }
                            if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                                i += 2;
                                break;
                            }
                            i += 1;
                        }
                        continue;
                    }
                    b'(' | b')' => {
                        i = (i + 3).min(bytes.len());
                        continue;
                    }
                    _ => {
                        i += 2;
                        continue;
                    }
                }
            }
            out.push(bytes[i]);
            i += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    #[test]
    fn startup_dsr_filter_answers_once_even_when_split() {
        struct Chunked(std::collections::VecDeque<Vec<u8>>);
        impl Read for Chunked {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let Some(mut front) = self.0.pop_front() else { return Ok(0) };
                let count = front.len().min(buf.len());
                buf[..count].copy_from_slice(&front[..count]);
                if count < front.len() {
                    self.0.push_front(front.split_off(count));
                }
                Ok(count)
            }
        }
        let chunks = Chunked(std::collections::VecDeque::from([
            b"\x1b[?25l\x1b[6".to_vec(),
            b"nC:\\>".to_vec(),
            b"later\x1b[6n".to_vec(),
        ]));
        let reply = Arc::new(Mutex::new(Vec::<u8>::new()));
        let handshake = Arc::new((Mutex::new(false), Condvar::new()));
        let mut reader = conpty_dsr::StartupDsrFilter::new(chunks, Arc::clone(&reply), Arc::clone(&handshake));
        let mut received = Vec::new();
        reader.read_to_end(&mut received).unwrap();
        assert_eq!(reply.lock().unwrap().as_slice(), b"\x1b[1;1R");
        assert!(*handshake.0.lock().unwrap());
        assert_eq!(received, b"\x1b[?25lC:\\>later\x1b[6n");
        assert_eq!(strip_ansi(b"\x1b]0;cmd.exe\x07\x1b[?25lhopline-\x1b[0m42\r\n"), "hopline-42\r\n");
    }

    #[cfg(windows)]
    #[test]
    fn windows_shells_run_and_closing_ends_the_process_tree() {
        let dir = tempfile::tempdir().unwrap();
        assert!(open_pty(80, 24, dir.path(), Some("wsl:not a name")).is_err());
        for choice in ["cmd", "powershell", "auto"] {
            let (mut pty, mut reader) = open_pty(80, 24, dir.path(), Some(choice)).unwrap();
            assert!(pty.job.is_some(), "{choice}: the shell runs in a job");
            let captured = Arc::new(Mutex::new(Vec::<u8>::new()));
            let log = Arc::clone(&captured);
            let (sender, received) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let mut buffer = [0u8; 4096];
                while let Ok(size) = reader.read(&mut buffer) {
                    if size == 0 {
                        break;
                    }
                    let mut output = log.lock().unwrap();
                    output.extend_from_slice(&buffer[..size]);
                    if strip_ansi(&output).contains("hopline-42") {
                        let _ = sender.send(());
                    }
                }
            });
            // Start the reader first so ConPTY's startup ESC[6n is answered before input arrives.
            // The typed line is echoed with %hopline_n% or $hopline_n unexpanded; only the result says 42.
            let line: &[u8] = if choice == "cmd" {
                b"set /a hopline_n=40+2 >nul\recho hopline-%hopline_n%\r"
            } else {
                b"$hopline_n = 40 + 2; \"hopline-$hopline_n\"\r"
            };
            pty.write_all(line).unwrap();
            if received.recv_timeout(Duration::from_secs(30)).is_err() {
                let raw = captured.lock().unwrap().clone();
                let stripped = strip_ansi(&raw);
                let child_state = pty.child.try_wait();
                let _ = Stream::Pty(pty).close();
                panic!(
                    "{choice} did not answer within 30s (raw {} bytes: {:?}, stripped: {:?}, child: {:?})",
                    raw.len(),
                    String::from_utf8_lossy(&raw),
                    stripped,
                    child_state
                );
            }
            pty.resize_for_test(100, 30);
            let pid = pty.child.process_id().unwrap();
            Stream::Pty(pty).close().unwrap();
            // Poll with a bounded timeout for Windows kernel/ConPTY process teardown after job termination.
            let needle = format!("\"{pid}\"");
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut last_output = String::new();
            let mut still_running = true;
            while Instant::now() < deadline {
                let alive = std::process::Command::new("tasklist")
                    .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
                    .output()
                    .unwrap();
                last_output = String::from_utf8_lossy(&alive.stdout).into_owned();
                if !last_output.contains(&needle) {
                    still_running = false;
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            assert!(!still_running, "{choice} (pid {pid}) still running after 5s: {last_output}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn local_shell_runs_and_hangs_up() {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("SHELL", "/bin/sh");
        let (mut pty, mut reader) = open_pty(80, 24, dir.path(), None).unwrap();
        pty.writer.write_all(b"echo hopline-$((40+2)); exit\n").unwrap();
        let mut output = Vec::new();
        let mut buffer = [0u8; 4096];
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline && !String::from_utf8_lossy(&output).contains("hopline-42") {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(size) => output.extend_from_slice(&buffer[..size]),
            }
        }
        assert!(String::from_utf8_lossy(&output).contains("hopline-42"));
        Stream::Pty(pty).close().unwrap();
    }
}
