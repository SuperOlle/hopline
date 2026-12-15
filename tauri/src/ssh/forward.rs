//! Local port forwarding (ssh -L). Hopline listens on 127.0.0.1 only; each accepted socket gets
//! its own direct-tcpip channel on the connection's target, so tunnels work through jump chains
//! and share the connection with the terminal and SFTP. Not supported: -R, -D, agent and X11.
use std::io::ErrorKind;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::{AbortHandle, JoinHandle};

use super::{lookup, timed, SshCore, TaskGuard, REQUEST_TIMEOUT};

pub const MAX_FORWARDS: usize = 16;
const MAX_SOCKETS: u64 = 256;

#[derive(Default)]
struct Counters {
    accepted: AtomicU64,
    active: AtomicU64,
    bytes_in: AtomicU64,
    bytes_out: AtomicU64,
}

pub struct Forward {
    pub connection: u32,
    connection_name: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
    counters: Arc<Counters>,
    last_error: Arc<Mutex<Option<String>>>,
    stopped: AtomicBool,
    tasks: Arc<Mutex<Vec<AbortHandle>>>,
    accept_task: Mutex<Option<JoinHandle<()>>>,
}

impl Forward {
    pub fn abort_all(&self) {
        let mut tasks = self.tasks.lock().unwrap();
        self.stopped.store(true, Ordering::SeqCst);
        for task in tasks.drain(..) {
            task.abort();
        }
    }

    pub async fn stop_and_wait(&self) {
        self.abort_all();
        let handle = self.accept_task.lock().unwrap().take();
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }
}

impl Drop for Forward {
    fn drop(&mut self) {
        self.abort_all();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardStatus {
    pub id: u32,
    pub connection: u32,
    pub connection_name: String,
    pub local_port: u16,
    pub local_address: String,
    pub remote_host: String,
    pub remote_port: u16,
    pub connections: u64,
    pub active: u64,
    pub bytes_in: u64,
    pub bytes_out: u64,
    pub last_error: Option<String>,
}

fn is_transient_accept_error(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::ConnectionAborted | ErrorKind::ConnectionReset | ErrorKind::Interrupted
    )
}

fn is_resource_accept_error(error: &std::io::Error) -> bool {
    if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::OutOfMemory) {
        return true;
    }
    #[cfg(unix)]
    if matches!(error.raw_os_error(), Some(libc::EMFILE | libc::ENFILE)) {
        return true;
    }
    false
}

/// Copies one direction, counting bytes as they pass.
async fn pump<R, W>(mut from: R, mut to: W, counter: &AtomicU64) -> std::io::Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut buffer = vec![0u8; 32 * 1024];
    loop {
        let read = from.read(&mut buffer).await?;
        if read == 0 {
            return to.shutdown().await;
        }
        to.write_all(&buffer[..read]).await?;
        counter.fetch_add(read as u64, Ordering::Relaxed);
    }
}

impl SshCore {
    pub async fn forward_start(self: &Arc<Self>, connection: u32, local_port: u16, remote_host: &str, remote_port: u16) -> Result<u32, String> {
        if local_port < 1024 {
            return Err("Choose a local port from 1024 to 65535.".into());
        }
        super::check_host(remote_host, remote_port as u32).map_err(|_| "Enter a valid remote host and port for the tunnel.".to_string())?;
        let conn = self.connection(connection)?;
        if self.forwards.lock().unwrap().values().filter(|forward| forward.connection == connection).count() >= MAX_FORWARDS {
            return Err(format!("Use at most {MAX_FORWARDS} tunnels per connection."));
        }
        let listener = TcpListener::bind(("127.0.0.1", local_port)).await.map_err(|error| match error.kind() {
            ErrorKind::AddrInUse => format!(
                "Port {local_port} on this device is already in use. Stop the program using it or choose another local port."
            ),
            ErrorKind::PermissionDenied => format!("Hopline may not listen on port {local_port}. Choose another local port."),
            _ => format!("Hopline could not listen on port {local_port}: {error}."),
        })?;
        let forward = Arc::new(Forward {
            connection,
            connection_name: conn.name.clone(),
            local_port,
            remote_host: remote_host.to_string(),
            remote_port,
            counters: Arc::default(),
            last_error: Arc::default(),
            stopped: AtomicBool::new(false),
            tasks: Arc::default(),
            accept_task: Mutex::new(None),
        });
        let id = self.next_id();
        let core = Arc::downgrade(self);
        let weak = Arc::downgrade(&forward);
        let guard = TaskGuard::new(&self.live_tasks);
        let accept_join = tokio::spawn(async move {
            let _guard = guard;
            loop {
                match listener.accept().await {
                    Ok((socket, peer)) => {
                        let (Some(core), Some(forward)) = (core.upgrade(), weak.upgrade()) else { break };
                        if forward.stopped.load(Ordering::SeqCst) {
                            break;
                        }
                        if forward.counters.active.load(Ordering::Relaxed) >= MAX_SOCKETS {
                            *forward.last_error.lock().unwrap() = Some("Too many tunnel connections at once.".into());
                            continue;
                        }
                        let Ok(conn) = core.connection(forward.connection) else { break };
                        let task = core.spawn(&conn, tunnel(conn.clone(), forward.clone(), socket, peer));
                        let mut tasks = forward.tasks.lock().unwrap();
                        if forward.stopped.load(Ordering::SeqCst) {
                            task.abort();
                            break;
                        }
                        tasks.retain(|task| !task.is_finished());
                        tasks.push(task);
                    }
                    Err(error) if is_transient_accept_error(&error) => continue,
                    Err(error) if is_resource_accept_error(&error) => {
                        if let Some(forward) = weak.upgrade() {
                            *forward.last_error.lock().unwrap() = Some(format!("Tunnel temporarily busy: {error}."));
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                    Err(error) => {
                        if let Some(forward) = weak.upgrade() {
                            *forward.last_error.lock().unwrap() = Some(format!("Tunnel listener stopped: {error}."));
                        }
                        if let Some(core) = core.upgrade() {
                            core.forwards.lock().unwrap().remove(&id);
                            core.changed();
                        }
                        break;
                    }
                }
            }
        });
        let accept_abort = accept_join.abort_handle();
        // Populate accept_task and tasks BEFORE inserting into self.forwards so a concurrent
        // forward_stop / shutdown / close_all always sees and awaits the accept task.
        forward.tasks.lock().unwrap().push(accept_abort.clone());
        *forward.accept_task.lock().unwrap() = Some(accept_join);
        // Re-check connection state and MAX_FORWARDS atomically under the forwards -> connections lock order.
        let insert_err = {
            let mut forwards = self.forwards.lock().unwrap();
            if conn.is_closed() || !self.connections.lock().unwrap().contains_key(&connection) {
                Some("The SSH connection is closed.".to_string())
            } else if forwards.values().filter(|f| f.connection == connection).count() >= MAX_FORWARDS {
                Some(format!("Use at most {MAX_FORWARDS} tunnels per connection."))
            } else {
                forwards.insert(id, forward.clone());
                None
            }
        };
        if let Some(err) = insert_err {
            forward.stop_and_wait().await;
            return Err(err);
        }
        conn.track(accept_abort);
        self.changed();
        Ok(id)
    }

    pub async fn forward_stop(&self, id: u32) {
        let forward = self.forwards.lock().unwrap().remove(&id);
        if let Some(forward) = forward {
            forward.stop_and_wait().await;
            self.changed();
        }
    }

    pub fn forward_list(&self) -> Vec<ForwardStatus> {
        let mut list: Vec<_> = self
            .forwards
            .lock()
            .unwrap()
            .iter()
            .map(|(id, forward)| ForwardStatus {
                id: *id,
                connection: forward.connection,
                connection_name: forward.connection_name.clone(),
                local_port: forward.local_port,
                local_address: format!("127.0.0.1:{}", forward.local_port),
                remote_host: forward.remote_host.clone(),
                remote_port: forward.remote_port,
                connections: forward.counters.accepted.load(Ordering::Relaxed),
                active: forward.counters.active.load(Ordering::Relaxed),
                bytes_in: forward.counters.bytes_in.load(Ordering::Relaxed),
                bytes_out: forward.counters.bytes_out.load(Ordering::Relaxed),
                last_error: forward.last_error.lock().unwrap().clone(),
            })
            .collect();
        list.sort_by_key(|status| status.id);
        list
    }

    pub fn forward_exists(&self, id: u32) -> bool {
        lookup(&self.forwards, id, "tunnel").is_ok()
    }
}

async fn tunnel(conn: Arc<super::Connection>, forward: Arc<Forward>, socket: TcpStream, peer: std::net::SocketAddr) {
    let counters = forward.counters.clone();
    counters.accepted.fetch_add(1, Ordering::Relaxed);
    counters.active.fetch_add(1, Ordering::Relaxed);
    let _ = socket.set_nodelay(true);
    let channel = timed(
        REQUEST_TIMEOUT,
        conn.target().channel_open_direct_tcpip(forward.remote_host.clone(), forward.remote_port as u32, peer.ip().to_string(), peer.port() as u32),
        "The server did not open the tunnel in time.",
    )
    .await;
    let result = match channel {
        Ok(channel) => {
            let stream = channel.into_stream();
            let (remote_read, remote_write) = tokio::io::split(stream);
            let (local_read, local_write) = socket.into_split();
            let up = pump(local_read, remote_write, &counters.bytes_out);
            let down = pump(remote_read, local_write, &counters.bytes_in);
            match tokio::try_join!(up, down) {
                Ok(_) => Ok(()),
                Err(error) if matches!(error.kind(), ErrorKind::BrokenPipe | ErrorKind::ConnectionReset) => Ok(()),
                Err(error) => Err(format!("A tunnel connection failed: {error}.")),
            }
        }
        Err(error) => Err(format!(
            "The server could not reach {}:{}. {error}",
            forward.remote_host, forward.remote_port
        )),
    };
    if let Err(error) = result {
        *forward.last_error.lock().unwrap() = Some(error);
    }
    counters.active.fetch_sub(1, Ordering::Relaxed);
}
