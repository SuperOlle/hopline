//! Hopline's SSH core on russh (PLATFORM.md, sshNative). One connection is a chain of SSH
//! sessions (jump hosts, then the target), each reached through a direct-tcpip channel on the
//! one before it. The target's session multiplexes every channel the page opens on it:
//! terminal, history exec, SFTP and port forwards run at the same time on one connection.
//!
//! The page decides about trust and credentials. Host keys it trusts arrive with the hop; for
//! an unknown key the core asks (after verifying the key-exchange signature, before any
//! credential is sent). Credentials come in answers to `Ask::Auth`, `Ask::Passphrase` and
//! `Ask::Prompt`, are held in `Zeroizing` buffers for that authentication only, and are never
//! logged or written anywhere.
pub mod channels;
pub mod commands;
pub mod forward;
pub mod sftp;
#[cfg(test)]
mod tests;

use std::borrow::Cow;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, DisconnectReason, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::ssh_key::{self, LineEnding};
use russh::keys::{Algorithm, EcdsaCurve, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{cipher, compression, kex, mac, MethodKind, MethodSet, Names, Preferred};
use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::task::AbortHandle;
use zeroize::Zeroizing;

/// Key exchange, best first: hybrid post-quantum ML-KEM-768 + X25519 (OpenSSH 9.9 and later),
/// then X25519 and NIST P-256. The extension names ask for ext-info (server-sig-algs) and
/// OpenSSH's strict key exchange, which `Client::kex_done` requires (Terrapin, CVE-2023-48795).
pub const KEX_ORDER: &[kex::Name] = &[
    kex::MLKEM768X25519_SHA256,
    kex::CURVE25519,
    kex::ECDH_SHA2_NISTP256,
    kex::EXTENSION_SUPPORT_AS_CLIENT,
    kex::EXTENSION_OPENSSH_STRICT_KEX_AS_CLIENT,
];
/// AEAD ciphers only: their integrity check makes a separate MAC unnecessary.
pub const CIPHER_ORDER: &[cipher::Name] = &[cipher::AES_256_GCM, cipher::AES_128_GCM, cipher::CHACHA20_POLY1305];
/// Only offered for negotiation; the AEAD ciphers above never use them.
pub const MAC_ORDER: &[mac::Name] = &[mac::HMAC_SHA256_ETM, mac::HMAC_SHA512_ETM];
const COMPRESSION_ORDER: &[compression::Name] = &[compression::NONE];

pub const MAX_HOPS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const CANCELED: &str = "SSH connection canceled.";
/// Keepalives detect a connection that went away without closing (Wi-Fi dropped, a NAT
/// forgot it): after three unanswered ones the connection is reported closed.
pub const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(30);
pub const KEEPALIVE_MAX: usize = 3;

fn host_key_order(preferred: Option<&str>) -> Vec<Algorithm> {
    let mut keys = vec![
        Algorithm::Ed25519,
        Algorithm::Ecdsa { curve: EcdsaCurve::NistP256 },
        Algorithm::Rsa { hash: Some(HashAlg::Sha512) },
        Algorithm::Rsa { hash: Some(HashAlg::Sha256) },
    ];
    // Ask for the key type the page trusts first, so a server with several host keys shows
    // the one whose fingerprint was saved.
    if let Some(position) = preferred.and_then(|name| keys.iter().position(|key| key.as_str() == name)) {
        let key = keys.remove(position);
        keys.insert(0, key);
    }
    keys
}

pub fn client_config(preferred_host_key: Option<&str>, keepalive: Duration) -> Arc<client::Config> {
    Arc::new(client::Config {
        preferred: Preferred {
            kex: Cow::Borrowed(KEX_ORDER),
            key: Cow::Owned(host_key_order(preferred_host_key)),
            host_key_certificates: Cow::Borrowed(&[]),
            cipher: Cow::Borrowed(CIPHER_ORDER),
            mac: Cow::Borrowed(MAC_ORDER),
            compression: Cow::Borrowed(COMPRESSION_ORDER),
        },
        keepalive_interval: Some(keepalive),
        keepalive_max: KEEPALIVE_MAX,
        nodelay: true,
        ..Default::default()
    })
}

/// One SSH leg of a connection, as the page describes it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hop {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    /// The host key the page trusts for this hop (scoped to the hop before it).
    #[serde(default)]
    pub trusted: Option<Trusted>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Trusted {
    pub fingerprint: String,
    #[serde(default)]
    pub algorithm: Option<String>,
}

/// What the core asks the page during a connect. `hop` counts from 1; `hops` is the chain length.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Ask {
    #[serde(rename_all = "camelCase")]
    HostKey { hop: usize, hops: usize, name: String, host: String, port: u16, fingerprint: String, algorithm: String },
    #[serde(rename_all = "camelCase")]
    Auth { hop: usize, hops: usize, name: String, host: String, user: String, methods: Vec<String> },
    #[serde(rename_all = "camelCase")]
    Passphrase { hop: usize, hops: usize, name: String, host: String },
    #[serde(rename_all = "camelCase")]
    Prompt { hop: usize, hops: usize, name: String, host: String, title: String, instructions: String, label: String, echo: bool },
}

/// The page's answer. `None` (null) cancels the connect.
#[derive(Deserialize)]
pub struct AnswerFields {
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Default)]
pub struct Answer {
    pub method: Option<String>,
    pub key: Option<Zeroizing<String>>,
    pub password: Option<Zeroizing<String>>,
    pub value: Option<Zeroizing<String>>,
}

impl From<AnswerFields> for Answer {
    fn from(fields: AnswerFields) -> Self {
        // The strings move into Zeroizing wrappers without copying their buffers.
        Answer {
            method: fields.method,
            key: fields.key.map(Zeroizing::new),
            password: fields.password.map(Zeroizing::new),
            value: fields.value.map(Zeroizing::new),
        }
    }
}

pub type AskFuture = Pin<Box<dyn Future<Output = Option<Answer>> + Send>>;
/// Puts a question to the page and resolves with its answer (or None when it cancels).
pub type Asker = Arc<dyn Fn(Ask) -> AskFuture + Send + Sync>;
/// Told once when the target's session ends, with the reason.
pub type Closed = Arc<dyn Fn(String) + Send + Sync>;

/// What the page learns about each hop after connecting (shown in the session details).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HopInfo {
    pub name: String,
    pub fingerprint: String,
    pub host_key_algorithm: String,
    pub kex: String,
    pub cipher: String,
}

#[derive(Default)]
struct HopState {
    host: String,
    trusted: Option<Trusted>,
    fingerprint: Option<String>,
    refused: Option<String>,
    first_kex: Option<(String, String, String)>,
    key_exchanges: usize,
    closed: Option<Closed>,
    reported: bool,
}

#[derive(Debug)]
pub enum ClientError {
    Ssh(russh::Error),
    Refused(String),
}

impl From<russh::Error> for ClientError {
    fn from(error: russh::Error) -> Self {
        ClientError::Ssh(error)
    }
}

pub struct Client {
    state: Arc<Mutex<HopState>>,
}

impl Client {
    fn refuse(&self, message: String) -> ClientError {
        self.state.lock().unwrap().refused = Some(message.clone());
        ClientError::Refused(message)
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let closed = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.reported {
                None
            } else {
                state.reported = true;
                state.closed.clone()
            }
        };
        if let Some(closed) = closed {
            closed("The server closed the connection.".into());
        }
    }
}

impl client::Handler for Client {
    type Error = ClientError;

    async fn check_server_key(&mut self, server: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = server else {
            return Err(self.refuse("The server presented a host certificate. Hopline verifies host keys.".into()));
        };
        if let Some(rsa) = key.key_data().rsa() {
            if rsa.key_size() < 2048 {
                return Err(self.refuse("The server's RSA host key is shorter than 2048 bits.".into()));
            }
        }
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
        let mut state = self.state.lock().unwrap();
        if let Some(seen) = &state.fingerprint {
            if *seen != fingerprint {
                drop(state);
                return Err(self.refuse("The server changed its host key during this session.".into()));
            }
            return Ok(true);
        }
        if let Some(trusted) = &state.trusted {
            if trusted.fingerprint != fingerprint {
                let host = state.host.clone();
                drop(state);
                return Err(self.refuse(format!(
                    "The host key has changed for {host}. Confirm the change with your server administrator before reconnecting."
                )));
            }
        }
        // An unknown key is accepted for the key exchange only: the page is asked before
        // anything is authenticated or opened.
        state.fingerprint = Some(fingerprint);
        Ok(true)
    }

    async fn kex_done(&mut self, _secret: Option<&[u8]>, names: &Names, _session: &mut client::Session) -> Result<(), Self::Error> {
        let first = {
            let mut state = self.state.lock().unwrap();
            state.key_exchanges += 1;
            state.first_kex.is_none()
        };
        if first {
            if !names.strict_kex() {
                return Err(self.refuse(
                    "The server does not support strict key exchange (Terrapin protection). Update its OpenSSH to 9.6 or later.".into(),
                ));
            }
            self.state.lock().unwrap().first_kex = Some((
                names.kex.as_ref().to_string(),
                names.key.as_str().to_string(),
                names.client_cipher.as_ref().to_string(),
            ));
        }
        Ok(())
    }

    async fn disconnected(&mut self, reason: DisconnectReason<Self::Error>) -> Result<(), Self::Error> {
        let message = match &reason {
            DisconnectReason::ReceivedDisconnect(info) if !info.message.trim().is_empty() => {
                format!("The server closed the connection: {}", info.message.trim())
            }
            DisconnectReason::ReceivedDisconnect(_) => "The server closed the connection.".to_string(),
            DisconnectReason::Error(error) => describe_client(error),
        };
        let closed = {
            let mut state = self.state.lock().unwrap();
            if state.reported {
                None
            } else {
                state.reported = true;
                state.closed.clone()
            }
        };
        if let Some(closed) = closed {
            closed(message);
        }
        match reason {
            DisconnectReason::ReceivedDisconnect(_) => Ok(()),
            DisconnectReason::Error(error) => Err(error),
        }
    }
}

pub fn describe(error: &russh::Error) -> String {
    use russh::Error as E;
    match error {
        E::IO(error) => format!("The connection failed: {error}."),
        E::Disconnect | E::HUP | E::RecvError | E::SendError => "The server closed the connection.".into(),
        E::ConnectionTimeout | E::KeepaliveTimeout | E::InactivityTimeout => "The server stopped responding.".into(),
        E::NoCommonAlgo { kind, .. } => format!(
            "No compatible SSH {kind:?} algorithm. Hopline needs ML-KEM, X25519 or P-256 key exchange, AES-GCM or ChaCha20-Poly1305 encryption and Ed25519, ECDSA P-256 or RSA SHA-2 host keys."
        ),
        E::WrongServerSig => "The server's key exchange signature is invalid.".into(),
        E::ChannelOpenFailure(reason) => format!("The server refused the channel ({reason:?})."),
        E::Version => "This host did not offer SSH version 2.".into(),
        other => format!("SSH error: {other}."),
    }
}

fn describe_client(error: &ClientError) -> String {
    match error {
        ClientError::Refused(message) => message.clone(),
        ClientError::Ssh(error) => describe(error),
    }
}

/// The page's names for the hops, used in every error: "Hop 2 of 3: proxmox".
fn hop_prefix(index: usize, total: usize, name: &str) -> String {
    if total == 1 { String::new() } else { format!("Hop {} of {}: {} ", index + 1, total, name) }
}

fn with_hop(index: usize, total: usize, name: &str, message: String) -> String {
    if total == 1 { message } else { format!("Hop {} of {}: {name}: {message}", index + 1, total) }
}

async fn timed<T, E>(duration: Duration, future: impl Future<Output = Result<T, E>>, timeout: &str) -> Result<T, String>
where
    E: Into<ErrorText>,
{
    match tokio::time::timeout(duration, future).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(error.into().0),
        Err(_) => Err(timeout.to_string()),
    }
}

pub struct ErrorText(pub String);
impl From<russh::Error> for ErrorText {
    fn from(error: russh::Error) -> Self {
        ErrorText(describe(&error))
    }
}
impl From<String> for ErrorText {
    fn from(error: String) -> Self {
        ErrorText(error)
    }
}

/// One open connection: the hops' sessions (the target last) and the tasks working for it.
pub struct Connection {
    pub id: u32,
    pub name: String,
    handles: Vec<Arc<Handle<Client>>>,
    states: Vec<Arc<Mutex<HopState>>>,
    tasks: Mutex<Vec<AbortHandle>>,
    closed: std::sync::atomic::AtomicBool,
    reported: Arc<std::sync::atomic::AtomicBool>,
    page_closed: Closed,
}

impl Connection {
    pub fn target(&self) -> &Handle<Client> {
        self.handles.last().expect("a connection has at least one hop")
    }

    /// How many key exchanges each hop has done (the first plus every rekey).
    pub fn key_exchanges(&self) -> Vec<usize> {
        self.states.iter().map(|state| state.lock().unwrap().key_exchanges).collect()
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst) || self.handles.iter().any(|h| h.is_closed())
    }

    fn track(&self, task: AbortHandle) {
        let mut tasks = self.tasks.lock().unwrap();
        tasks.retain(|task| !task.is_finished());
        if self.closed.load(Ordering::SeqCst) {
            task.abort();
        } else {
            tasks.push(task);
        }
    }
}

/// Everything open, by the numbers the page holds. Each item remembers its connection, so
/// closing a connection closes its shells, files, SFTP sessions and forwards.
#[derive(Default)]
pub struct SshCore {
    next: AtomicU32,
    connections: Mutex<HashMap<u32, Arc<Connection>>>,
    shells: Mutex<HashMap<u32, Arc<channels::Shell>>>,
    sftp: Mutex<HashMap<u32, Arc<sftp::Sftp>>>,
    files: Mutex<HashMap<u32, Arc<sftp::RemoteFile>>>,
    forwards: Mutex<HashMap<u32, Arc<forward::Forward>>>,
    asks: Mutex<HashMap<u32, (u32, oneshot::Sender<Option<Answer>>)>>,
    /// Tasks the core spawned that are still running (tests check it returns to zero).
    pub live_tasks: Arc<AtomicUsize>,
    /// Bumped by close_all, so a connect that finishes afterwards is closed at once.
    generation: AtomicU32,
    /// Told the counts whenever a connection or tunnel opens or closes (Android's
    /// foreground service and its notification).
    listener: Mutex<Option<ActivityListener>>,
    /// The keepalive interval, shorter in tests.
    pub(crate) keepalive: Mutex<Option<Duration>>,
}

/// What is open: tunnels (forward listeners) and sessions (connections without tunnels:
/// terminals and file browsers).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Activity {
    pub tunnels: usize,
    pub sessions: usize,
}

pub type ActivityListener = Arc<dyn Fn(Activity) + Send + Sync>;

/// Counts a spawned task while it runs.
pub(crate) struct TaskGuard(Arc<AtomicUsize>);
impl TaskGuard {
    pub(crate) fn new(counter: &Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::SeqCst);
        TaskGuard(counter.clone())
    }
}
impl Drop for TaskGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(crate) fn lookup<T>(map: &Mutex<HashMap<u32, Arc<T>>>, id: u32, what: &str) -> Result<Arc<T>, String> {
    map.lock().unwrap().get(&id).cloned().ok_or_else(|| format!("The {what} is closed."))
}

impl SshCore {
    pub fn next_id(&self) -> u32 {
        self.next.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn connection(&self, id: u32) -> Result<Arc<Connection>, String> {
        let connection = lookup(&self.connections, id, "SSH connection")?;
        if connection.is_closed() {
            return Err("The SSH connection is closed.".into());
        }
        Ok(connection)
    }

    /// Runs `future` for a connection; closing the connection aborts it.
    pub(crate) fn spawn<F>(&self, connection: &Connection, future: F) -> AbortHandle
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let guard = TaskGuard::new(&self.live_tasks);
        let task = tokio::spawn(async move {
            let _guard = guard;
            future.await;
        });
        let abort = task.abort_handle();
        connection.track(abort.clone());
        abort
    }

    /// Creates the asker for one connect: questions carry an id the page answers with
    /// `answer`. `send` delivers the question (with its id) to the page.
    pub fn asker(self: &Arc<Self>, attempt: u32, send: Arc<dyn Fn(u32, &Ask) -> bool + Send + Sync>) -> Asker {
        let core = self.clone();
        Arc::new(move |ask: Ask| {
            let core = core.clone();
            let send = send.clone();
            Box::pin(async move {
                let id = core.next_id();
                let (sender, receiver) = oneshot::channel();
                core.asks.lock().unwrap().insert(id, (attempt, sender));
                if !send(id, &ask) {
                    core.asks.lock().unwrap().remove(&id);
                    return None;
                }
                receiver.await.ok().flatten()
            }) as AskFuture
        })
    }

    /// The page's answer to question `id`. Unknown ids (already answered or canceled) are ignored.
    pub fn answer(&self, id: u32, answer: Option<Answer>) {
        if let Some((_, sender)) = self.asks.lock().unwrap().remove(&id) {
            let _ = sender.send(answer);
        }
    }

    /// Cancels the questions of one connect attempt (the page closed the session).
    pub fn cancel_asks(&self, attempt: u32) {
        self.asks.lock().unwrap().retain(|_, (owner, _)| *owner != attempt);
    }

    /// Connects through `hops` (jump hosts first, the target last).
    pub async fn connect(self: &Arc<Self>, hops: Vec<Hop>, ask: Asker, closed: Closed) -> Result<(u32, Vec<HopInfo>), String> {
        check_hops(&hops)?;
        let generation = self.generation.load(Ordering::SeqCst);
        let registered = Arc::new(AtomicU32::new(0));
        let reported = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let page_closed = closed.clone();
        let closed: Closed = {
            let (core, registered, reported, page) = (Arc::downgrade(self), registered.clone(), reported.clone(), closed);
            Arc::new(move |reason: String| {
                if reported.swap(true, Ordering::SeqCst) {
                    return;
                }
                let id = registered.load(Ordering::SeqCst);
                if id == 0 {
                    // Connection has not finished registering yet; connect() will observe closure.
                    return;
                }
                page(reason);
                if let Some(core) = core.upgrade() {
                    if let Ok(rt) = tokio::runtime::Handle::try_current() {
                        rt.spawn(async move { core.close(id).await });
                    }
                }
            })
        };
        let total = hops.len();
        let mut handles: Vec<Arc<Handle<Client>>> = Vec::with_capacity(total);
        let mut states = Vec::with_capacity(total);
        let mut infos = Vec::with_capacity(total);
        let result = async {
            for index in 0..total {
                let (handle, state, info) = self.connect_hop(&hops, index, handles.last().cloned(), &ask, &closed).await?;
                handles.push(Arc::new(handle));
                states.push(state);
                infos.push(info);
            }
            Ok::<(), String>(())
        }
        .await;
        if let Err(error) = result {
            reported.store(true, Ordering::SeqCst);
            for state in &states {
                state.lock().unwrap().reported = true;
            }
            close_handles(&handles).await;
            return Err(error);
        }
        let id = self.next_id();
        let connection = Arc::new(Connection {
            id,
            name: hops.last().map(|hop| hop.name.clone()).unwrap_or_default(),
            handles,
            states,
            tasks: Mutex::new(Vec::new()),
            closed: false.into(),
            reported: reported.clone(),
            page_closed,
        });
        // Check generation and insert under the same lock that close_all() uses when bumping generation.
        let inserted = {
            let mut map = self.connections.lock().unwrap();
            if self.generation.load(Ordering::SeqCst) != generation {
                false
            } else {
                map.insert(id, connection.clone());
                registered.store(id, Ordering::SeqCst);
                true
            }
        };
        if !inserted {
            reported.store(true, Ordering::SeqCst);
            for state in &connection.states {
                state.lock().unwrap().reported = true;
            }
            close_handles(&connection.handles).await;
            return Err(CANCELED.into());
        }
        if connection.is_closed() || reported.load(Ordering::SeqCst) {
            // A hop dropped while the chain was being registered.
            self.close(id).await;
            return Err("The server closed the connection.".into());
        }
        self.changed();
        Ok((id, infos))
    }

    async fn connect_hop(
        &self,
        hops: &[Hop],
        index: usize,
        previous: Option<Arc<Handle<Client>>>,
        ask: &Asker,
        closed: &Closed,
    ) -> Result<(Handle<Client>, Arc<Mutex<HopState>>, HopInfo), String> {
        let total = hops.len();
        let hop = &hops[index];
        let fail = |message: String| with_hop(index, total, &hop.name, message);
        let hop_name = hop.name.clone();
        let shared = closed.clone();
        let hop_closed: Closed = Arc::new(move |reason: String| {
            shared(with_hop(index, total, &hop_name, reason));
        });
        let state = Arc::new(Mutex::new(HopState {
            host: hop.host.clone(),
            trusted: hop.trusted.clone(),
            closed: Some(hop_closed),
            ..Default::default()
        }));
        let client = Client { state: state.clone() };
        let keepalive = self.keepalive.lock().unwrap().unwrap_or(KEEPALIVE_INTERVAL);
        let config = client_config(hop.trusted.as_ref().and_then(|trusted| trusted.algorithm.as_deref()), keepalive);
        let handshake = match &previous {
            None => {
                let socket = match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((hop.host.as_str(), hop.port))).await {
                    Ok(Ok(socket)) => socket,
                    Ok(Err(error)) => return Err(fail(format!("Hopline could not connect to {}:{}: {error}.", hop.host, hop.port))),
                    Err(_) => return Err(fail(format!("Hopline could not reach {}:{} in time.", hop.host, hop.port))),
                };
                let _ = socket.set_nodelay(true);
                tokio::time::timeout(HANDSHAKE_TIMEOUT, client::connect_stream(config, socket, client)).await
            }
            Some(previous) => {
                let before = &hops[index - 1];
                let channel = timed(
                    REQUEST_TIMEOUT,
                    previous.channel_open_direct_tcpip(hop.host.clone(), hop.port as u32, "127.0.0.1", 0),
                    "The jump host stopped responding.",
                )
                .await
                .map_err(|error| {
                    format!("{}could not reach {}:{}. {error}", hop_prefix(index - 1, total, &before.name), hop.host, hop.port)
                })?;
                tokio::time::timeout(HANDSHAKE_TIMEOUT, client::connect_stream(config, channel.into_stream(), client)).await
            }
        };
        let mut handle = match handshake {
            Ok(Ok(handle)) => handle,
            Ok(Err(error)) => {
                let refused = state.lock().unwrap().refused.clone();
                return Err(fail(refused.unwrap_or_else(|| describe_client(&error))));
            }
            Err(_) => return Err(fail("The server did not finish the SSH handshake in time.".into())),
        };
        let (fingerprint, first_kex) = {
            let state = state.lock().unwrap();
            (state.fingerprint.clone(), state.first_kex.clone())
        };
        let (Some(fingerprint), Some((kex, host_key_algorithm, cipher))) = (fingerprint, first_kex) else {
            return Err(fail("The server did not complete the key exchange.".into()));
        };
        let result = async {
            if hop.trusted.is_none() {
                let question = Ask::HostKey {
                    hop: index + 1,
                    hops: total,
                    name: hop.name.clone(),
                    host: hop.host.clone(),
                    port: hop.port,
                    fingerprint: fingerprint.clone(),
                    algorithm: host_key_algorithm.clone(),
                };
                ask(question).await.ok_or_else(|| CANCELED.to_string())?;
            }
            authenticate(&mut handle, hops, index, ask).await
        }
        .await;
        if let Err(error) = result {
            let _ = handle.disconnect(russh::Disconnect::ByApplication, "", "en").await;
            return Err(if error == CANCELED { error } else { fail(error) });
        }
        Ok((handle, state, HopInfo { name: hop.name.clone(), fingerprint, host_key_algorithm, kex, cipher }))
    }

    /// Closes a connection and everything open on it. Closing twice is fine.
    pub async fn close(&self, id: u32) {
        let Some(connection) = self.connections.lock().unwrap().remove(&id) else { return };
        self.shutdown(connection).await;
        self.changed();
    }

    async fn shutdown(&self, connection: Arc<Connection>) {
        connection.closed.store(true, Ordering::SeqCst);
        connection.reported.store(true, Ordering::SeqCst);
        for state in &connection.states {
            state.lock().unwrap_or_else(|e| e.into_inner()).reported = true;
        }
        let id = connection.id;
        let shells: Vec<_> = {
            let mut map = self.shells.lock().unwrap();
            let ids: Vec<u32> = map.iter().filter(|(_, s)| s.connection == id).map(|(k, _)| *k).collect();
            ids.into_iter().filter_map(|key| map.remove(&key)).collect()
        };
        for shell in shells {
            shell.close().await;
        }
        let sessions: Vec<_> = {
            let mut sftp = self.sftp.lock().unwrap();
            let ids: Vec<u32> = sftp.iter().filter(|(_, s)| s.connection == id).map(|(k, _)| *k).collect();
            ids.into_iter().filter_map(|key| sftp.remove(&key)).collect()
        };
        self.files.lock().unwrap().retain(|_, file| file.connection != id);
        let forwards: Vec<_> = {
            let mut map = self.forwards.lock().unwrap();
            let ids: Vec<u32> = map.iter().filter(|(_, f)| f.connection == id).map(|(k, _)| *k).collect();
            ids.into_iter().filter_map(|key| map.remove(&key)).collect()
        };
        for forward in forwards {
            forward.stop_and_wait().await;
        }
        for task in connection.tasks.lock().unwrap().drain(..) {
            task.abort();
        }
        for session in sessions {
            session.close();
        }
        close_handles(&connection.handles).await;
    }

    /// Closes every connection (an explicit lock, restart, or app quit).
    pub async fn close_all(&self) {
        self.asks.lock().unwrap().clear();
        // Bump generation while holding connections lock so connect() cannot race past it.
        let all: Vec<_> = {
            let mut conns = self.connections.lock().unwrap();
            self.generation.fetch_add(1, Ordering::SeqCst);
            conns.drain().map(|(_, c)| c).collect()
        };
        for connection in all {
            self.shutdown(connection).await;
        }
        // Unconditionally drain all resource maps in case any entry raced during shutdown.
        let orphan_shells: Vec<_> = self.shells.lock().unwrap().drain().map(|(_, s)| s).collect();
        for shell in orphan_shells {
            shell.close().await;
        }
        let orphan_sftp: Vec<_> = self.sftp.lock().unwrap().drain().map(|(_, s)| s).collect();
        self.files.lock().unwrap().clear();
        let orphan_forwards: Vec<_> = self.forwards.lock().unwrap().drain().map(|(_, f)| f).collect();
        for forward in orphan_forwards {
            forward.stop_and_wait().await;
        }
        for session in orphan_sftp {
            session.close();
        }
        self.changed();
    }

    /// Closes connections that have no active port forwards (and drops page-bound shells/SFTP),
    /// keeping running tunnels alive across Android Activity recreation or a WebView reload.
    pub async fn close_non_tunnel_connections(&self) {
        self.asks.lock().unwrap().clear();
        let shells: Vec<_> = self.shells.lock().unwrap().drain().map(|(_, s)| s).collect();
        for shell in shells {
            shell.close().await;
        }
        let sftp_sessions: Vec<_> = self.sftp.lock().unwrap().drain().map(|(_, s)| s).collect();
        self.files.lock().unwrap().clear();
        for session in sftp_sessions {
            session.close();
        }
        // Keep the same forwards -> connections lock order as forward_start(), and bump generation
        // under the connections lock so an in-flight connect() cannot register an orphan afterwards.
        let to_close: Vec<_> = {
            let forwards = self.forwards.lock().unwrap();
            let tunnel_conns: std::collections::HashSet<u32> = forwards.values().map(|f| f.connection).collect();
            let mut conns = self.connections.lock().unwrap();
            self.generation.fetch_add(1, Ordering::SeqCst);
            let ids: Vec<u32> = conns.keys().copied().filter(|id| !tunnel_conns.contains(id)).collect();
            ids.into_iter().filter_map(|id| conns.remove(&id)).collect()
        };
        for connection in to_close {
            self.shutdown(connection).await;
        }
        self.changed();
    }

    /// Closes everything and tells the page why for each connection (the notification's Stop all).
    pub async fn stop_all(&self, reason: &str) {
        let all: Vec<_> = self.connections.lock().unwrap().values().cloned().collect();
        for connection in all {
            let should_report = !connection.reported.swap(true, Ordering::SeqCst);
            for state in &connection.states {
                state.lock().unwrap_or_else(|e| e.into_inner()).reported = true;
            }
            if should_report {
                // Call the raw page callback directly (no "Hop 1 of N" prefix and no detached close task).
                (connection.page_closed)(reason.to_string());
            }
        }
        self.close_all().await;
    }

    pub fn activity(&self) -> Activity {
        let tunnel_connections: std::collections::HashSet<u32> =
            self.forwards.lock().unwrap().values().map(|forward| forward.connection).collect();
        let tunnels = {
            let forwards = self.forwards.lock().unwrap();
            forwards.len()
        };
        let sessions = self.connections.lock().unwrap().keys().filter(|id| !tunnel_connections.contains(id)).count();
        Activity { tunnels, sessions }
    }

    pub fn set_listener(&self, listener: ActivityListener) {
        *self.listener.lock().unwrap() = Some(listener);
    }

    pub(crate) fn changed(&self) {
        let listener = self.listener.lock().unwrap().clone();
        if let Some(listener) = listener {
            listener(self.activity());
        }
    }

    pub fn connection_count(&self) -> usize {
        self.connections.lock().unwrap().len()
    }
}

/// Disconnects the target first, then each jump host.
async fn close_handles(handles: &[Arc<Handle<Client>>]) {
    for handle in handles.iter().rev() {
        let _ = tokio::time::timeout(
            Duration::from_secs(2),
            handle.disconnect(russh::Disconnect::ByApplication, "", "en"),
        )
        .await;
    }
}

/// Host names: letters, digits, dots, colons and dashes, up to 253 characters.
pub fn check_host(host: &str, port: u32) -> Result<u16, String> {
    if host.is_empty() || host.len() > 253 || !host.bytes().all(|b| b.is_ascii_alphanumeric() || b".:-".contains(&b)) {
        return Err("Invalid SSH host.".into());
    }
    u16::try_from(port).ok().filter(|port| *port > 0).ok_or_else(|| "Invalid SSH port.".into())
}

fn check_hops(hops: &[Hop]) -> Result<(), String> {
    if hops.is_empty() || hops.len() > MAX_HOPS {
        return Err(format!("Use at most {} jump hosts.", MAX_HOPS - 1));
    }
    for hop in hops {
        check_host(&hop.host, hop.port as u32)?;
        if hop.user.is_empty() || hop.user.len() > 64 || hop.user.chars().any(|c| c.is_control()) {
            return Err("Enter a valid SSH user name in the connection.".into());
        }
        if hop.name.chars().count() > 90 {
            return Err("Enter a connection name up to 90 characters.".into());
        }
    }
    Ok(())
}

fn method_names(methods: &MethodSet) -> Vec<String> {
    methods
        .iter()
        .filter(|kind| matches!(kind, MethodKind::PublicKey | MethodKind::Password | MethodKind::KeyboardInteractive))
        .map(|kind| <&str>::from(kind).to_string())
        .collect()
}

/// What the identity editor learns about a pasted key, before saving it.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeyCheck {
    /// ssh-ed25519, ecdsa-sha2-nistp256 or ssh-rsa.
    pub algorithm: String,
    /// It needs a passphrase, asked when it is used.
    pub encrypted: bool,
    pub public_key: String,
    pub fingerprint: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedKey {
    pub private_key: String,
    pub public_key: String,
    pub fingerprint: String,
    pub algorithm: String,
}

/// Reads an OpenSSH private key (the public part when it is encrypted) and checks it is a
/// kind the core signs with: Ed25519, ECDSA P-256 or RSA of 2048 bits or more.
fn read_private_key(pem: &str) -> Result<PrivateKey, String> {
    let pem = pem.trim();
    if !pem.starts_with("-----BEGIN OPENSSH PRIVATE KEY-----") || !pem.ends_with("-----END OPENSSH PRIVATE KEY-----") {
        return Err("Paste an OpenSSH private key.".into());
    }
    if pem.len() > 65536 {
        return Err("The SSH credentials are too long.".into());
    }
    let key = PrivateKey::from_openssh(pem).map_err(|_| "This OpenSSH key is invalid.".to_string())?;
    check_algorithm(&key)?;
    Ok(key)
}

fn check_algorithm(key: &PrivateKey) -> Result<(), String> {
    match key.algorithm() {
        Algorithm::Ed25519 | Algorithm::Ecdsa { curve: EcdsaCurve::NistP256 } => Ok(()),
        Algorithm::Rsa { .. } => {
            let bits = key.public_key().key_data().rsa().map(|rsa| rsa.key_size()).unwrap_or(0);
            if bits < 2048 {
                return Err("Use an RSA key of at least 2048 bits.".into());
            }
            Ok(())
        }
        _ => Err("Use an Ed25519, ECDSA P-256 or RSA OpenSSH key.".into()),
    }
}

/// The identity editor's check of a pasted private key, without its passphrase.
pub fn check_private_key(pem: &str) -> Result<KeyCheck, String> {
    let key = read_private_key(pem)?;
    let public = key.public_key();
    let public_key = public.to_openssh().map_err(|_| "This OpenSSH key is invalid.".to_string())?;
    let fingerprint = public.fingerprint(HashAlg::Sha256).to_string();
    Ok(KeyCheck {
        algorithm: key.algorithm().as_str().to_string(),
        encrypted: key.is_encrypted(),
        public_key,
        fingerprint,
    })
}

/// Generates a fresh Ed25519 key pair in OpenSSH format (unencrypted; the vault encrypts it).
pub fn generate_ed25519_key(comment: &str) -> Result<GeneratedKey, String> {
    let mut seed = Zeroizing::new([0u8; 32]);
    getrandom::getrandom(&mut *seed).map_err(|_| "System random generator is unavailable.".to_string())?;
    let clean_comment: String = comment
        .chars()
        .filter(|c| !c.is_control() && *c != '\r' && *c != '\n')
        .take(90)
        .collect();
    let clean_comment = clean_comment.trim();
    let comment_text = if clean_comment.is_empty() { "hopline" } else { clean_comment };
    let keypair = ssh_key::private::Ed25519Keypair::from_seed(&seed);
    let key = PrivateKey::new(ssh_key::private::KeypairData::Ed25519(keypair), comment_text)
        .map_err(|_| "Could not generate an Ed25519 key.".to_string())?;
    let private_key = key
        .to_openssh(LineEnding::LF)
        .map_err(|_| "Could not encode the generated private key.".to_string())?
        .to_string();
    let public = key.public_key();
    let public_key = public
        .to_openssh()
        .map_err(|_| "Could not encode the generated public key.".to_string())?;
    let fingerprint = public.fingerprint(HashAlg::Sha256).to_string();
    Ok(GeneratedKey {
        private_key,
        public_key,
        fingerprint,
        algorithm: key.algorithm().as_str().to_string(),
    })
}

/// Decrypts an encrypted OpenSSH private key with the supplied passphrase and returns it as
/// an unencrypted OpenSSH PEM string (to be stored encrypted inside the Hopline vault).
pub fn decrypt_private_key(pem: &str, passphrase: &str) -> Result<String, String> {
    let key = read_private_key(pem)?;
    if !key.is_encrypted() {
        return key
            .to_openssh(LineEnding::LF)
            .map(|s| s.to_string())
            .map_err(|_| "This OpenSSH key is invalid.".to_string());
    }
    if passphrase.is_empty() {
        return Err("Enter the private key passphrase.".into());
    }
    let decrypted = key
        .decrypt(passphrase.as_bytes())
        .map_err(|_| "The private key passphrase is incorrect or the key is damaged.".to_string())?;
    check_algorithm(&decrypted)?;
    decrypted
        .to_openssh(LineEnding::LF)
        .map(|s| s.to_string())
        .map_err(|_| "Could not encode the decrypted key.".to_string())
}

/// Reads an OpenSSH private key from the page, decrypted with a passphrase the page is asked
/// for when the key needs one.
async fn private_key(pem: &str, hops: &[Hop], index: usize, ask: &Asker) -> Result<PrivateKey, String> {
    let mut key = read_private_key(pem)?;
    if key.is_encrypted() {
        let hop = &hops[index];
        let answer = ask(Ask::Passphrase { hop: index + 1, hops: hops.len(), name: hop.name.clone(), host: hop.host.clone() })
            .await
            .ok_or_else(|| CANCELED.to_string())?;
        let passphrase = answer.value.filter(|value| !value.is_empty()).ok_or("Enter the private key passphrase.")?;
        key = tokio::task::spawn_blocking(move || {
            key.decrypt(passphrase.as_bytes())
                .map_err(|_| "The private key passphrase is incorrect or the key is damaged.".to_string())
        })
        .await
        .map_err(|_| "The private key could not be decrypted.".to_string())??;
        check_algorithm(&key)?;
    }
    Ok(key)
}

async fn authenticate(handle: &mut Handle<Client>, hops: &[Hop], index: usize, ask: &Asker) -> Result<(), String> {
    let hop = &hops[index];
    let user = hop.user.as_str();
    let mut result =
        timed(REQUEST_TIMEOUT, handle.authenticate_none(user), "The server did not start SSH authentication.").await?;
    for _ in 0..8 {
        let methods = match result {
            russh::client::AuthResult::Success => return Ok(()),
            russh::client::AuthResult::Failure { remaining_methods, .. } => method_names(&remaining_methods),
        };
        if methods.is_empty() {
            return Err("The server does not offer a supported SSH sign-in method.".into());
        }
        let question = Ask::Auth {
            hop: index + 1,
            hops: hops.len(),
            name: hop.name.clone(),
            host: hop.host.clone(),
            user: user.to_string(),
            methods: methods.clone(),
        };
        let answer = ask(question).await.ok_or_else(|| CANCELED.to_string())?;
        let method = answer.method.clone().unwrap_or_default();
        if !methods.contains(&method) {
            return Err("No supported SSH authentication method is available.".into());
        }
        result = match method.as_str() {
            "publickey" => {
                let pem = answer.key.ok_or("Paste an OpenSSH private key.")?;
                let key = private_key(&pem, hops, index, ask).await?;
                drop(pem);
                let hash = if key.algorithm().is_rsa() {
                    match timed(REQUEST_TIMEOUT, handle.best_supported_rsa_hash(), "The server stopped responding.").await? {
                        Some(Some(hash)) => Some(hash),
                        Some(None) => return Err("The server only accepts RSA signatures with SHA-1, which Hopline does not use.".into()),
                        // No server-sig-algs: every OpenSSH since 7.2 accepts rsa-sha2-256.
                        None => Some(HashAlg::Sha256),
                    }
                } else {
                    None
                };
                let key = PrivateKeyWithHashAlg::new(Arc::new(key), hash);
                timed(REQUEST_TIMEOUT, handle.authenticate_publickey(user, key), "The server stopped responding.").await?
            }
            "password" => {
                let password = answer.password.ok_or("Enter the password.")?;
                timed(REQUEST_TIMEOUT, handle.authenticate_password(user, password.as_str()), "The server stopped responding.").await?
            }
            _ => keyboard_interactive(handle, hops, index, ask).await?,
        };
    }
    Err("Too many SSH authentication attempts.".into())
}

async fn keyboard_interactive(handle: &mut Handle<Client>, hops: &[Hop], index: usize, ask: &Asker) -> Result<russh::client::AuthResult, String> {
    let hop = &hops[index];
    let mut reply = timed(
        REQUEST_TIMEOUT,
        handle.authenticate_keyboard_interactive_start(hop.user.as_str(), None::<String>),
        "The server stopped responding.",
    )
    .await?;
    for _ in 0..8 {
        match reply {
            KeyboardInteractiveAuthResponse::Success => return Ok(russh::client::AuthResult::Success),
            KeyboardInteractiveAuthResponse::Failure { remaining_methods, partial_success } => {
                return Ok(russh::client::AuthResult::Failure { remaining_methods, partial_success })
            }
            KeyboardInteractiveAuthResponse::InfoRequest { name, instructions, prompts } => {
                if prompts.len() > 32 {
                    return Err("The server sent too many authentication prompts.".into());
                }
                let mut answers = Vec::with_capacity(prompts.len());
                for prompt in prompts {
                    let question = Ask::Prompt {
                        hop: index + 1,
                        hops: hops.len(),
                        name: hop.name.clone(),
                        host: hop.host.clone(),
                        title: name.chars().take(120).collect(),
                        instructions: instructions.chars().take(500).collect(),
                        label: prompt.prompt.chars().take(250).collect(),
                        echo: prompt.echo,
                    };
                    let answer = ask(question).await.ok_or_else(|| CANCELED.to_string())?;
                    answers.push(answer.value.map(|value| value.to_string()).unwrap_or_default());
                }
                reply = timed(
                    REQUEST_TIMEOUT,
                    handle.authenticate_keyboard_interactive_respond(answers),
                    "The server stopped responding.",
                )
                .await?;
            }
        }
    }
    Err("The server sent too many authentication challenges.".into())
}
