//! Hopline's Tauri 2 shell for Linux, Windows and Android. The page (built from app/src by
//! scripts/build_page.py) talks to these commands through src/tauri.js, which implements PLATFORM.md.
#[cfg(target_os = "android")]
pub mod android;
pub mod files;
pub mod mcp;
pub mod secure;
pub mod ssh;
pub mod ssh_config;
pub mod streams;
pub mod winpath;
pub mod winshell;

use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::fs::DirBuilder;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request, Response};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};

use files::{Home, Listing, Vault};
use secure::{SecureStore, SystemKeyring};
use streams::{Stream, Streams};

/// Must match tauri.conf.json's identifier (the data folder name) and the .desktop file.
pub const APP_ID: &str = "dev.hopline.app";

pub const COMMANDS: &[&str] = &[
    "session_reset", "stream_read", "stream_write", "stream_resize", "stream_close", "stream_ack",
    "pty_open",
    "ssh_connect", "ssh_answer", "ssh_close", "ssh_open_shell", "ssh_write", "ssh_resize", "ssh_shell_ack", "ssh_exec",
    "sftp_open", "sftp_list", "sftp_read_text", "sftp_save_text", "sftp_download_open", "sftp_read", "sftp_upload_open", "sftp_write", "sftp_upload_finish", "sftp_file_close",
    "ssh_forward_start", "ssh_forward_stop", "ssh_forwards", "ssh_key_check", "ssh_key_generate", "ssh_key_decrypt",
    "ssh_config_read", "ssh_config_read_key", "ssh_config_clear_keys", "open_external",
    "vault_open", "vault_remove", "vault_list",
    "storage_root", "file_canonical", "file_list", "file_info", "file_open", "file_create", "file_move", "file_delete",
    "secure_available", "secure_wrap", "secure_unwrap",
    "mcp_start", "mcp_stop", "mcp_listen", "mcp_unlisten", "mcp_complete",
    "document_choose", "document_open",
    "app_leave", "keyboard_show", "update_notice", "background_permission", "device_name", "local_shells",
    "e2e_report", "e2e_document", "e2e_exit", "e2e_keystore",
];

/// A file the person chose: a path from the GTK dialog, or a Storage Access Framework URI.
#[derive(Clone)]
enum Document {
    #[cfg_attr(target_os = "android", allow(dead_code))]
    Path(PathBuf),
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Uri(String),
}

#[derive(Clone)]
struct DocumentEntry {
    doc: Document,
    writable: bool,
}

pub struct Shell {
    streams: Arc<Streams>,
    vault: Vault,
    home: Arc<Home>,
    data: PathBuf,
    /// Working folder for the local shell: device-files/ on Linux, the
    /// device-files root on Android.
    shell_directory: PathBuf,
    /// The hand-built Android app's private files folder, to notice an update from it.
    previous_app: Option<PathBuf>,
    #[cfg_attr(target_os = "android", allow(dead_code))]
    secure: Arc<SecureStore<SystemKeyring>>,
    mcp_inbox: Arc<mcp::Inbox>,
    mcp_server: Mutex<Option<mcp::Server>>,
    mcp_listener: AtomicU64,
    documents: Mutex<HashMap<u32, DocumentEntry>>,
    next_document: AtomicU32,
    allowed_ssh_keys: Mutex<HashSet<PathBuf>>,
    #[cfg(feature = "e2e")]
    e2e_documents: Mutex<Vec<PathBuf>>,
}

impl Shell {
    pub fn new(data: PathBuf, home: PathBuf) -> Result<Self, String> {
        let shell_directory = data.join("device-files");
        Self::with_folders(data, home, shell_directory, None)
    }

    pub fn with_folders(data: PathBuf, home: PathBuf, shell_directory: PathBuf, previous_app: Option<PathBuf>) -> Result<Self, String> {
        #[cfg(windows)]
        {
            // Keep %LOCALAPPDATA%\dev.hopline.app (shared with WebView2's EBWebView/) on Windows'
            // default per-user ACLs; restrict only Hopline's own subfolders once after locking.
            fs::create_dir_all(&data).map_err(|error| format!("Hopline could not create {}: {error}", data.display()))?;
            private_directory(&data.join("vault"))?;
            private_directory(&shell_directory)?;
        }
        #[cfg(not(windows))]
        {
            for folder in [&data, &shell_directory] {
                private_directory(folder)?;
            }
        }
        // Use the real paths: Android names its files folder /data/user/0/<package>/files, a
        // link to /data/data/<package>/files, and the vault refuses folders reached by a link.
        let real = |folder: &Path| files::real_path(folder).map_err(|error| format!("Hopline could not use {}: {error}", folder.display()));
        let (data, shell_directory) = (real(&data)?, real(&shell_directory)?);
        Ok(Shell {
            streams: Arc::new(Streams::default()),
            vault: Vault::new(data.join("vault")),
            home: Arc::new(Home::new(&home)?),
            data,
            shell_directory,
            previous_app,
            secure: Arc::new(SecureStore::new(SystemKeyring)),
            mcp_inbox: Arc::new(mcp::Inbox::default()),
            mcp_server: Mutex::new(None),
            mcp_listener: AtomicU64::new(0),
            documents: Mutex::new(HashMap::new()),
            next_document: AtomicU32::new(0),
            allowed_ssh_keys: Mutex::new(HashSet::new()),
            #[cfg(feature = "e2e")]
            e2e_documents: Mutex::new(Vec::new()),
        })
    }

    fn remember(&self, doc: Document, writable: bool, label: String) -> String {
        let id = self.next_document.fetch_add(1, Ordering::Relaxed) + 1;
        self.documents.lock().unwrap().insert(id, DocumentEntry { doc, writable });
        format!("{id}:{label}")
    }

    /// True once after updating from the hand-built Android app, whose data this build
    /// cannot see (another WebView origin and vault folder). The page then explains it.
    pub fn take_update_notice(&self) -> bool {
        let Some(previous) = &self.previous_app else { return false };
        let marker = self.data.join("update-notice-shown");
        if !previous.join("vault").is_dir() || marker.exists() {
            return false;
        }
        File::create(&marker).is_ok()
    }

    fn file(&self, file: File, durable: bool) -> Result<u32, String> {
        self.streams.add(Stream::File { file, durable })
    }
}

/// Creates the folder if needed and makes it private: mode 0700, or on Windows an access list
/// for the current user only, which everything inside inherits. Never a link.
#[cfg(unix)]
pub fn private_directory(path: &PathBuf) -> Result<(), String> {
    DirBuilder::new().recursive(true).mode(0o700).create(path).map_err(|e| format!("Hopline could not create {}: {e}", path.display()))?;
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!("Hopline needs a folder at {}.", path.display()));
    }
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())
}

#[cfg(windows)]
pub fn private_directory(path: &PathBuf) -> Result<(), String> {
    files::real_directory(path).map_err(|_| format!("Hopline needs a folder at {}.", path.display()))?;
    files::restrict_to_user(path)
}

/// Sends a reader's bytes to the page with bounded backpressure; `null` marks the end.
fn pump(mut reader: impl Read + Send + 'static, channel: Channel<InvokeResponseBody>, credit: Arc<streams::OutputCredit>) {
    std::thread::spawn(move || {
        let mut buffer = vec![0u8; 64 * 1024];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(size) => {
                    if !credit.acquire(size) {
                        break;
                    }
                    if channel.send(InvokeResponseBody::Raw(buffer[..size].to_vec())).is_err() {
                        break;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = channel.send(InvokeResponseBody::Json("null".into()));
    });
}

#[tauri::command]
async fn session_reset(
    shell: State<'_, Shell>,
    ssh: State<'_, Arc<ssh::SshCore>>,
    close_all: Option<bool>,
) -> Result<(), String> {
    // A page reload (Android Activity recreation) drops page-bound streams/shells while keeping
    // running tunnels alive so the page can rehydrate them; an explicit lock/restart closes all.
    let streams = shell.streams.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || streams.close_all()).await;
    shell.mcp_listener.fetch_add(1, Ordering::Relaxed);
    shell.documents.lock().unwrap().clear();
    shell.allowed_ssh_keys.lock().unwrap().clear();
    if close_all.unwrap_or(false) {
        ssh.close_all().await;
    } else {
        ssh.close_non_tunnel_connections().await;
    }
    Ok(())
}

#[tauri::command]
async fn stream_read(shell: State<'_, Shell>, id: u32) -> Result<Response, String> {
    let streams = shell.streams.clone();
    let data = tauri::async_runtime::spawn_blocking(move || streams.with(id, |stream| stream.read(64 * 1024)))
        .await
        .map_err(|_| "Could not read stream.".to_string())??;
    Ok(Response::new(data))
}

#[tauri::command]
async fn stream_write(shell: State<'_, Shell>, request: Request<'_>) -> Result<(), String> {
    let id: u32 = request
        .headers()
        .get("x-hopline-handle")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .ok_or("The stream is closed.")?;
    let bytes = body_bytes(request.body())?.into_owned();
    let streams = shell.streams.clone();
    tauri::async_runtime::spawn_blocking(move || streams.with(id, |stream| stream.write(&bytes)))
        .await
        .map_err(|_| "Could not write to stream.".to_string())?
}

/// The bytes of a write. Linux sends them raw; Android's WebView can't send a request body,
/// so Tauri passes them there as a JSON list of numbers.
fn body_bytes(body: &InvokeBody) -> Result<std::borrow::Cow<'_, [u8]>, String> {
    match body {
        InvokeBody::Raw(bytes) => Ok(bytes.as_slice().into()),
        InvokeBody::Json(serde_json::Value::Array(values)) => values
            .iter()
            .map(|value| value.as_u64().and_then(|byte| u8::try_from(byte).ok()))
            .collect::<Option<Vec<u8>>>()
            .map(Into::into)
            .ok_or_else(|| "Expected bytes.".into()),
        _ => Err("Expected bytes.".into()),
    }
}

#[tauri::command]
fn stream_resize(shell: State<'_, Shell>, id: u32, columns: u32, rows: u32) -> Result<(), String> {
    shell.streams.with(id, |stream| stream.resize(columns, rows))
}

#[tauri::command]
async fn stream_close(shell: State<'_, Shell>, id: u32) -> Result<bool, String> {
    let streams = shell.streams.clone();
    tauri::async_runtime::spawn_blocking(move || streams.close(id).map(|_| true))
        .await
        .map_err(|_| "Could not close stream.".to_string())?
}

#[tauri::command]
fn stream_ack(shell: State<'_, Shell>, id: u32, bytes: u32) {
    shell.streams.ack(id, bytes as usize);
}

/// `localShell` is the choice from Workspace settings (Windows only; see winshell.rs).
#[tauri::command]
async fn pty_open(
    shell: State<'_, Shell>,
    columns: u32,
    rows: u32,
    local_shell: Option<String>,
    channel: Channel<InvokeResponseBody>,
) -> Result<u32, String> {
    let dir = shell.shell_directory.clone();
    let streams = shell.streams.clone();
    let expected_gen = streams.generation();
    let (id, reader, credit) = tauri::async_runtime::spawn_blocking(move || {
        let (pty, reader) = streams::open_pty(columns, rows, &dir, local_shell.as_deref())?;
        let credit = Arc::new(streams::OutputCredit::new(streams::PTY_OUTPUT_BUDGET));
        let id = streams.add_pty(Stream::Pty(pty), credit.clone(), expected_gen)?;
        Ok::<_, String>((id, reader, credit))
    })
    .await
    .map_err(|_| "Hopline could not start the local shell.".to_string())??;
    pump(reader, channel, credit);
    Ok(id)
}

#[tauri::command]
fn vault_open(shell: State<'_, Shell>, path: String, create: bool) -> Result<u32, String> {
    let file = shell.vault.open(&path, create)?;
    shell.file(file, create)
}

#[tauri::command]
fn vault_remove(shell: State<'_, Shell>, path: String) -> Result<bool, String> {
    shell.vault.remove(&path)
}

#[tauri::command]
fn vault_list(shell: State<'_, Shell>) -> Result<Vec<String>, String> {
    shell.vault.list()
}

#[tauri::command]
fn storage_root(shell: State<'_, Shell>) -> String {
    shell.home.root.to_string_lossy().into_owned()
}

#[tauri::command]
fn file_canonical(shell: State<'_, Shell>, path: String) -> Result<String, String> {
    shell.home.canonical(&path)
}

#[tauri::command]
async fn file_list(shell: State<'_, Shell>, path: String) -> Result<Listing, String> {
    let home = shell.home.clone();
    tauri::async_runtime::spawn_blocking(move || home.list(&path))
        .await
        .map_err(|_| "Could not list files.".to_string())?
}

#[tauri::command]
fn file_info(shell: State<'_, Shell>, path: String) -> Result<&'static str, String> {
    shell.home.info(&path)
}

#[tauri::command]
fn file_open(shell: State<'_, Shell>, path: String) -> Result<u32, String> {
    let file = shell.home.open(&path)?;
    shell.file(file, false)
}

#[tauri::command]
fn file_create(shell: State<'_, Shell>, path: String) -> Result<u32, String> {
    let file = shell.home.create(&path)?;
    shell.file(file, true)
}

#[tauri::command]
fn file_move(shell: State<'_, Shell>, source: String, target: String) -> Result<bool, String> {
    shell.home.rename(&source, &target)
}

#[tauri::command]
fn file_delete(shell: State<'_, Shell>, path: String) -> Result<bool, String> {
    shell.home.delete(&path)
}

/// Linux: the Secret Service (secure.rs). Android: the Keystore through the Kotlin plugin.
#[tauri::command]
async fn secure_available(app: AppHandle, shell: State<'_, Shell>) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let _ = shell;
        Ok(app.state::<android::Bridge>().secure_available().await.unwrap_or(false))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        let secure = shell.secure.clone();
        Ok(tauri::async_runtime::spawn_blocking(move || secure.available())
            .await
            .unwrap_or(false))
    }
}

async fn secure_crypt(app: AppHandle, shell: State<'_, Shell>, value: String, wrap: bool) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        let _ = shell;
        app.state::<android::Bridge>().secure_crypt(&value, wrap).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        let secure = shell.secure.clone();
        tauri::async_runtime::spawn_blocking(move || secure.crypt(&value, wrap))
            .await
            .map_err(|_| "Could not access the system keyring.".to_string())?
    }
}

#[tauri::command]
async fn secure_wrap(app: AppHandle, shell: State<'_, Shell>, value: String) -> Result<String, String> {
    secure_crypt(app, shell, value, true).await
}

#[tauri::command]
async fn secure_unwrap(app: AppHandle, shell: State<'_, Shell>, value: String) -> Result<String, String> {
    secure_crypt(app, shell, value, false).await
}

#[tauri::command]
fn mcp_start(shell: State<'_, Shell>, token: String, port: u32) -> Result<String, String> {
    if !mcp::valid_token(&token) {
        return Err("Invalid MCP access token.".into());
    }
    let port = u16::try_from(port).ok().filter(|port| *port > 0).ok_or("Enter an MCP port from 1 to 65535.")?;
    let url = format!("http://127.0.0.1:{port}/mcp");
    let mut server = shell.mcp_server.lock().unwrap();
    if server.as_ref().map(|server| server.port) != Some(port) {
        let started = mcp::Server::start(port, shell.mcp_inbox.clone())
            .map_err(|_| format!("Hopline could not open MCP port {port}. Choose another port and try again."))?;
        if let Some(old) = server.replace(started) {
            old.stop();
        }
    }
    shell.mcp_inbox.configure(&token)?;
    Ok(url)
}

#[tauri::command]
fn mcp_stop(shell: State<'_, Shell>) {
    let _ = shell.mcp_inbox.configure("");
    shell.mcp_listener.fetch_add(1, Ordering::Relaxed);
    if let Some(server) = shell.mcp_server.lock().unwrap().take() {
        server.stop();
    }
}

/// Delivers waiting MCP requests to the page until the next listen, unlisten or stop.
#[tauri::command]
fn mcp_listen(app: AppHandle, shell: State<'_, Shell>, channel: Channel<mcp::McpRequest>) {
    let generation = shell.mcp_listener.fetch_add(1, Ordering::Relaxed) + 1;
    std::thread::spawn(move || {
        let shell = app.state::<Shell>();
        while shell.mcp_listener.load(Ordering::Relaxed) == generation {
            if let Some(request) = shell.mcp_inbox.next(Duration::from_millis(250)) {
                if shell.mcp_listener.load(Ordering::Relaxed) != generation || channel.send(request.clone()).is_err() {
                    // Not delivered: answer now rather than after the full timeout.
                    shell.mcp_inbox.complete(&request.id, (503, None));
                    break;
                }
            }
        }
    });
}

#[tauri::command]
fn mcp_unlisten(shell: State<'_, Shell>) {
    shell.mcp_listener.fetch_add(1, Ordering::Relaxed);
}

#[tauri::command]
fn mcp_complete(shell: State<'_, Shell>, id: String, status: u16, body: Option<String>) -> Result<(), String> {
    if !(100..=599).contains(&status) {
        return Err("Invalid MCP response.".into());
    }
    shell.mcp_inbox.complete(&id, (status, body));
    Ok(())
}

/// Shows a native open or save dialog (GTK on Linux, the Storage Access Framework on
/// Android). The page gets `<number>:<file name>`; the path or URI stays here.
#[tauri::command]
async fn document_choose(
    window: tauri::Window,
    shell: State<'_, Shell>,
    saving: bool,
    name: String,
) -> Result<Option<String>, String> {
    let name: String = name.chars().filter(|c| !matches!(c, '/' | '\\' | ':' | '\0')).take(200).collect();
    #[cfg(feature = "e2e")]
    if let Some(path) = shell.e2e_documents.lock().unwrap().pop() {
        let label = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        return Ok(Some(shell.remember(Document::Path(path), saving, label)));
    }
    #[cfg(target_os = "android")]
    {
        let picked = window.app_handle().state::<android::Bridge>().choose_document(saving, &name).await?;
        let Some(uri) = picked.uri else { return Ok(None) };
        let label = picked.name.unwrap_or_else(|| if saving { name } else { "file".into() });
        Ok(Some(shell.remember(Document::Uri(uri), saving, label)))
    }
    #[cfg(not(target_os = "android"))]
    {
        let mut dialog = rfd::AsyncFileDialog::new().set_parent(&window);
        let path = if saving {
            dialog = dialog.set_file_name(name);
            dialog.save_file().await.map(|file| file.path().to_owned())
        } else {
            dialog.pick_file().await.map(|file| file.path().to_owned())
        };
        let Some(path) = path else { return Ok(None) };
        let label = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        Ok(Some(shell.remember(Document::Path(path), saving, label)))
    }
}

#[tauri::command]
async fn document_open(app: AppHandle, shell: State<'_, Shell>, reference: String, write: bool) -> Result<u32, String> {
    let id: u32 = reference.split(':').next().and_then(|id| id.parse().ok()).ok_or("Choose the file again.")?;
    let entry = shell.documents.lock().unwrap().get(&id).cloned().ok_or("Choose the file again.")?;
    if write && !entry.writable {
        return Err("That file was opened for reading only.".into());
    }
    let path = match entry.doc {
        Document::Path(path) => path,
        Document::Uri(uri) => {
            #[cfg(target_os = "android")]
            {
                let file = app.state::<android::Bridge>().open_document(&uri, write).await?;
                return shell.file(file, write);
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = uri;
                return Err("Choose the file again.".into());
            }
        }
    };
    let _ = &app;
    let opened = if write {
        // The person confirmed the name (and any replacement) in the save dialog.
        OpenOptions::new().write(true).create(true).truncate(true).open(&path)
    } else {
        if !fs::metadata(&path).map(|meta| meta.is_file()).unwrap_or(false) {
            return Err("Choose a regular file.".into());
        }
        File::open(&path)
    };
    let file = opened.map_err(|e| format!("Hopline could not open the file: {e}"))?;
    shell.file(file, write)
}

fn unknown() -> String {
    "Unknown Hopline operation.".into()
}

/// Android Back with nothing left to close: hand Back to the system (the app goes to the
/// background, as in the hand-built app). Linux has no such button.
#[tauri::command]
async fn app_leave(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return app.state::<android::Bridge>().leave().await;
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(unknown())
    }
}

/// Android: show the on-screen keyboard for the focused terminal.
#[tauri::command]
async fn keyboard_show(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return app.state::<android::Bridge>().show_keyboard().await;
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(unknown())
    }
}

/// Android: asks for the notification permission when the first tunnel or SSH session
/// starts, so the background notification (with Stop all) can show. True when it may show;
/// other platforms have nothing to ask.
#[tauri::command]
async fn background_permission(app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    return app.state::<android::Bridge>().notification_permission().await;
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(true)
    }
}

/// The local shells the person can choose between (Windows: PowerShell, cmd, WSL
/// distributions). Empty elsewhere, where the page hides the setting.
#[tauri::command]
async fn local_shells() -> Vec<winshell::ShellChoice> {
    tauri::async_runtime::spawn_blocking(winshell::choices)
        .await
        .unwrap_or_default()
}

#[tauri::command]
fn update_notice(shell: State<'_, Shell>) -> bool {
    shell.take_update_notice()
}

/// Reads an OpenSSH config (the default ~/.ssh/config when `reference` is None on desktop, or
/// a chosen document reference on all platforms), resolving desktop `Include` globs and recording
/// referenced `IdentityFile` paths in the session allowlist.
#[tauri::command]
async fn ssh_config_read(app: AppHandle, shell: State<'_, Shell>, reference: Option<String>) -> Result<ssh_config::SshConfigBundle, String> {
    if let Some(doc_ref) = reference {
        let id: u32 = doc_ref
            .split(':')
            .next()
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| "Choose an SSH config file first.".to_string())?;
        let entry = shell
            .documents
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or_else(|| "Choose an SSH config file first.".to_string())?;
        match entry.doc {
            Document::Path(path) => {
                let home = ssh_config::user_home();
                let (bundle, allowed) = tauri::async_runtime::spawn_blocking(move || {
                    let confine = path.parent().unwrap_or_else(|| Path::new("."));
                    ssh_config::load_bundle(&path, home.as_deref(), Some(confine))
                })
                .await
                .map_err(|_| "Could not read the SSH config file.".to_string())??;
                *shell.allowed_ssh_keys.lock().unwrap() = allowed;
                return Ok(bundle);
            }
            Document::Uri(uri) => {
                #[cfg(target_os = "android")]
                {
                    let mut file = app.state::<android::Bridge>().open_document(&uri, false).await?;
                    let mut bytes = Vec::new();
                    file.by_ref()
                        .take(256 * 1024 + 1)
                        .read_to_end(&mut bytes)
                        .map_err(|_| "Could not read the selected file.".to_string())?;
                    if bytes.len() > 256 * 1024 {
                        return Err("The selected SSH config file is too large to import.".into());
                    }
                    let text = String::from_utf8_lossy(&bytes).into_owned();
                    let label = doc_ref.split_once(':').map(|(_, n)| n).unwrap_or("config").to_string();
                    return Ok(ssh_config::SshConfigBundle {
                        found: true,
                        external: true,
                        root_path: label.clone(),
                        files: vec![ssh_config::SshConfigFile { path: label, text }],
                        includes: HashMap::new(),
                        key_files: HashMap::new(),
                    });
                }
                #[cfg(not(target_os = "android"))]
                {
                    let _ = (&app, uri);
                    return Err(unknown());
                }
            }
        }
    }
    let _ = &app;
    #[cfg(target_os = "android")]
    {
        Ok(ssh_config::SshConfigBundle {
            found: false,
            external: false,
            root_path: String::new(),
            files: Vec::new(),
            includes: HashMap::new(),
            key_files: HashMap::new(),
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        let home = ssh_config::user_home();
        let Some(default_path) = ssh_config::default_config_path() else {
            return Ok(ssh_config::SshConfigBundle {
                found: false,
                external: false,
                root_path: String::new(),
                files: Vec::new(),
                includes: HashMap::new(),
                key_files: HashMap::new(),
            });
        };
        let (bundle, allowed) = tauri::async_runtime::spawn_blocking(move || {
            ssh_config::load_bundle(&default_path, home.as_deref(), None)
        })
        .await
        .map_err(|_| "Could not read ~/.ssh/config.".to_string())??;
        *shell.allowed_ssh_keys.lock().unwrap() = allowed;
        Ok(bundle)
    }
}

/// Reads an `IdentityFile` referenced by the most recently loaded OpenSSH config (desktop only).
#[tauri::command]
fn ssh_config_read_key(shell: State<'_, Shell>, path: String) -> Result<ssh_config::ReadKeyFile, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (&shell, path);
        Err(unknown())
    }
    #[cfg(not(target_os = "android"))]
    {
        let allowed = shell.allowed_ssh_keys.lock().unwrap();
        ssh_config::read_allowed_key(&path, &allowed)
    }
}

/// Clears the SSH-config key allowlist when the import dialog closes.
#[tauri::command]
fn ssh_config_clear_keys(shell: State<'_, Shell>) {
    shell.allowed_ssh_keys.lock().unwrap().clear();
}

/// Validates that `raw` is strictly Hopline's own GitHub Releases page (no query, fragment,
/// userinfo, port, path traversal, or shell metacharacters).
pub fn validate_release_url(raw: &str) -> Result<String, String> {
    let err = || "Hopline only opens its own GitHub Releases page.".to_string();
    if raw.is_empty() || raw.len() > 512 || raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(err());
    }
    let parsed = tauri::Url::parse(raw).map_err(|_| err())?;
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("github.com")
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(err());
    }
    let path = parsed.path();
    let valid_path = path == "/SuperOlle/hopline/releases"
        || path == "/SuperOlle/hopline/releases/latest"
        || path
            .strip_prefix("/SuperOlle/hopline/releases/tag/")
            .is_some_and(|tag| {
                !tag.is_empty()
                    && tag.len() <= 128
                    && tag != "."
                    && tag != ".."
                    && tag.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'))
            });
    if !valid_path {
        return Err(err());
    }
    Ok(parsed.into())
}

/// Opens a validated Hopline release page URL in the system browser.
#[tauri::command]
async fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let validated = validate_release_url(&url)?;
    #[cfg(target_os = "android")]
    {
        return app.state::<android::Bridge>().open_url(&validated).await;
    }
    #[cfg(all(unix, not(target_os = "android")))]
    {
        let _ = &app;
        std::process::Command::new("xdg-open")
            .arg(&validated)
            .spawn()
            .map_err(|_| "Could not open the system browser.".to_string())?;
        Ok(())
    }
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let _ = &app;
        const SW_SHOWNORMAL: i32 = 1;
        let op: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let target: Vec<u16> = OsStr::new(&validated).encode_wide().chain(Some(0)).collect();
        // ShellExecuteW returns an HINSTANCE > 32 on success. Never invokes cmd.exe.
        let res = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        } as isize;
        if res <= 32 {
            return Err("Could not open the system browser.".into());
        }
        Ok(())
    }
}

/// The default name of this installation for Sync's conflict copies ("<name> (conflict from
/// <device>)"): the computer's host name, or the phone's maker and model. The page lets the
/// person change it.
#[tauri::command]
fn device_name() -> String {
    clean_device_name(&default_device_name())
}

fn clean_device_name(raw: &str) -> String {
    let text: String = raw.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(40).collect()
}

#[cfg(target_os = "android")]
fn default_device_name() -> String {
    fn property(name: &str) -> String {
        let Ok(key) = std::ffi::CString::new(name) else { return String::new() };
        // PROP_VALUE_MAX is 92 bytes, the terminating zero included.
        let mut value = [0 as libc::c_char; 92];
        // SAFETY: the key is a C string and the buffer has PROP_VALUE_MAX bytes.
        let length = unsafe { libc::__system_property_get(key.as_ptr(), value.as_mut_ptr()) };
        if length <= 0 {
            return String::new();
        }
        // SAFETY: the property call wrote a zero-terminated string into the buffer.
        unsafe { std::ffi::CStr::from_ptr(value.as_ptr()) }.to_string_lossy().trim().to_string()
    }
    let maker = property("ro.product.manufacturer");
    let model = property("ro.product.model");
    if maker.is_empty() || model.to_lowercase().starts_with(&maker.to_lowercase()) {
        return model;
    }
    let mut letters = maker.chars();
    let maker: String = letters.next().map(|first| first.to_uppercase().chain(letters).collect()).unwrap_or_default();
    format!("{maker} {model}")
}

#[cfg(all(unix, not(target_os = "android")))]
fn default_device_name() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .or_else(|_| std::fs::read_to_string("/etc/hostname"))
        .unwrap_or_default()
}

#[cfg(windows)]
fn default_device_name() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_default()
}

// Test-only commands. Without the e2e feature they always refuse.

/// Facts about the Android Keystore key for the emulator test: never the key itself.
#[tauri::command]
async fn e2e_keystore(app: AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(all(feature = "e2e", target_os = "android"))]
    return app.state::<android::Bridge>().keystore_info().await;
    #[cfg(not(all(feature = "e2e", target_os = "android")))]
    {
        let _ = app;
        Err(unknown())
    }
}

/// Linux and Windows: a line on standard output. Android: a line in <device files>/e2e/reports.jsonl,
/// which the emulator test reads with adb.
#[tauri::command]
fn e2e_report(shell: State<'_, Shell>, text: String) -> Result<(), String> {
    if !cfg!(feature = "e2e") {
        return Err(unknown());
    }
    #[cfg(target_os = "android")]
    {
        use std::io::Write;
        let path = shell.home.root.join("e2e").join("reports.jsonl");
        let mut file = OpenOptions::new().create(true).append(true).open(path).map_err(|e| e.to_string())?;
        writeln!(file, "{text}").map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = &shell;
        println!("{text}");
    }
    Ok(())
}

#[tauri::command]
fn e2e_document(shell: State<'_, Shell>, path: String) -> Result<(), String> {
    #[cfg(feature = "e2e")]
    {
        shell.e2e_documents.lock().unwrap().push(PathBuf::from(path));
        return Ok(());
    }
    #[cfg(not(feature = "e2e"))]
    {
        let _ = (shell, path);
        Err("Unknown Hopline operation.".into())
    }
}

#[tauri::command]
fn e2e_exit(app: AppHandle, code: i32) -> Result<(), String> {
    if cfg!(feature = "e2e") {
        app.exit(code);
        Ok(())
    } else {
        Err("Unknown Hopline operation.".into())
    }
}

/// Only Hopline's own bundled page may load in the window: tauri://localhost on Linux,
/// http://tauri.localhost on Android and Windows (where WebView and WebView2 serve the bundle
/// from that origin).
pub fn allowed_navigation(url: &tauri::Url) -> bool {
    let linux = url.scheme() == "tauri" && url.host_str() == Some("localhost");
    let localhost = url.scheme() == "http" && url.host_str() == Some("tauri.localhost") && url.port().is_none();
    if SERVED_FROM_HTTP {
        localhost
    } else {
        linux
    }
}

/// Android and Windows serve the page from http://tauri.localhost.
const SERVED_FROM_HTTP: bool = cfg!(any(target_os = "android", windows));

/// Data folder, folder the file browser starts at, local shell folder, and (Android) the
/// hand-built app's files folder.
type Folders = (PathBuf, PathBuf, PathBuf, Option<PathBuf>);

const MAX_VAULT_MIGRATION_BYTES: u64 = 4 * 1024 * 1024;
#[cfg(windows)]
const PREVIOUS_VERSION_RUNNING: &str = "Close the previous version of Hopline before upgrading.";

fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn read_regular_no_reparse(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(path).map_err(|e| format!("Hopline could not read {}: {e}", path.display()))?;
    let meta = file.metadata().map_err(|e| format!("Hopline could not inspect {}: {e}", path.display()))?;
    if is_reparse_or_symlink(&meta) || !meta.is_file() {
        return Err("Refused to migrate a link or non-regular file.".into());
    }
    if meta.len() > max_bytes {
        return Err("Refused to migrate an oversized vault file.".into());
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take(max_bytes + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Hopline could not read {}: {e}", path.display()))?;
    if buf.len() as u64 > max_bytes {
        return Err("Refused to migrate an oversized vault file.".into());
    }
    Ok(buf)
}

fn write_new_vault_file(dst: &Path, bytes: &[u8]) -> Result<bool, String> {
    use std::io::Write;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = match opts.open(dst) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
        Err(e) => return Err(format!("Hopline could not write {}: {e}", dst.display())),
    };
    file.write_all(bytes)
        .map_err(|e| format!("Hopline could not write {}: {e}", dst.display()))?;
    Ok(true)
}

#[cfg(windows)]
fn acquire_previous_version_lock(old_data: &Path) -> Result<Option<File>, String> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let lock_path = old_data.join("desktop.lock");
    let Ok(meta) = fs::symlink_metadata(&lock_path) else { return Ok(None) };
    if is_reparse_or_symlink(&meta) || !meta.is_file() {
        return Ok(None);
    }
    match OpenOptions::new()
        .write(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&lock_path)
    {
        Ok(file) => Ok(Some(file)),
        Err(error) if error.raw_os_error() == Some(32) => Err(PREVIOUS_VERSION_RUNNING.into()),
        Err(_) => Ok(None),
    }
}

/// Safe migration of encrypted vault UUID files from `%APPDATA%\dev.hopline.app\vault` into
/// `%LOCALAPPDATA%\dev.hopline.app\vault` (must be called AFTER acquiring the local data lock).
/// - Refuses while a previous 1.53 instance holds `%APPDATA%\dev.hopline.app\desktop.lock`.
/// - Rejects symlinks/junctions/reparse points on folders and files.
/// - Copies only valid `<uuid>.json` vault filenames (by reading and creating normal-attribute
///   files, never `CopyFileExW`, so READONLY flags and ADS are not copied).
/// - When both vault folders already exist (downgrade/re-upgrade), copies only missing UUID
///   files without overwriting existing ones.
/// - Writes `.migrated-from-roaming` once checked.
pub fn migrate_windows_roaming_data(old_data: &Path, new_data: &Path) -> Result<bool, String> {
    if old_data == new_data {
        return Ok(false);
    }
    let marker = new_data.join(".migrated-from-roaming");
    let old_data_meta = match fs::symlink_metadata(old_data) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let _ = File::create(&marker);
            return Ok(false);
        }
        Err(e) => return Err(format!("Hopline could not inspect roaming folder: {e}")),
    };
    if is_reparse_or_symlink(&old_data_meta) || !old_data_meta.is_dir() {
        let _ = File::create(&marker);
        return Ok(false);
    }
    #[cfg(windows)]
    let _old_lock = acquire_previous_version_lock(old_data)?;

    let old_vault = old_data.join("vault");
    let old_vault_meta = match fs::symlink_metadata(&old_vault) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let _ = File::create(&marker);
            return Ok(false);
        }
        Err(e) => return Err(format!("Hopline could not inspect roaming vault: {e}")),
    };
    if is_reparse_or_symlink(&old_vault_meta) || !old_vault_meta.is_dir() {
        let _ = File::create(&marker);
        return Ok(false);
    }

    let new_vault = new_data.join("vault");
    let merge_into_existing = match fs::symlink_metadata(&new_vault) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) || !meta.is_dir() {
                return Err("Invalid local vault directory.".into());
            }
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(format!("Hopline could not inspect local vault: {e}")),
    };
    let target_root = if merge_into_existing {
        new_vault.clone()
    } else {
        let staging = new_data.join("vault.migrating");
        if staging.exists() {
            let _ = fs::remove_dir_all(&staging);
        }
        fs::create_dir_all(&staging).map_err(|e| format!("Hopline could not prepare vault migration: {e}"))?;
        staging
    };

    let mut copied = 0usize;
    for folder in files::VAULT_FOLDERS {
        let src_dir = old_vault.join(folder);
        let Ok(src_meta) = fs::symlink_metadata(&src_dir) else { continue };
        if is_reparse_or_symlink(&src_meta) || !src_meta.is_dir() {
            continue;
        }
        let dst_dir = target_root.join(folder);
        if let Ok(dst_meta) = fs::symlink_metadata(&dst_dir) {
            if is_reparse_or_symlink(&dst_meta) || !dst_meta.is_dir() {
                return Err(format!("Refused to migrate into non-directory {folder}."));
            }
        } else {
            fs::create_dir_all(&dst_dir).map_err(|e| format!("Hopline could not migrate {folder}: {e}"))?;
        }
        let entries = fs::read_dir(&src_dir).map_err(|e| format!("Hopline could not read {folder}: {e}"))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("Hopline could not read {folder}: {e}"))?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else { continue };
            if !files::is_vault_file_name(&name) {
                continue;
            }
            let dst_file = dst_dir.join(&name);
            if merge_into_existing && dst_file.exists() {
                continue;
            }
            let src_file = entry.path();
            let Ok(meta) = fs::symlink_metadata(&src_file) else { continue };
            if is_reparse_or_symlink(&meta) || !meta.is_file() || meta.len() > MAX_VAULT_MIGRATION_BYTES {
                continue;
            }
            let Ok(bytes) = read_regular_no_reparse(&src_file, MAX_VAULT_MIGRATION_BYTES) else { continue };
            if write_new_vault_file(&dst_file, &bytes)? {
                copied += 1;
            }
        }
    }

    if !merge_into_existing {
        if copied == 0 {
            let _ = fs::remove_dir_all(&target_root);
            let _ = File::create(&marker);
            return Ok(false);
        }
        fs::rename(&target_root, &new_vault).map_err(|e| format!("Hopline could not finish vault migration: {e}"))?;
    }
    let _ = File::create(&marker);
    Ok(copied > 0)
}

#[cfg(windows)]
fn run_windows_roaming_migration(app: &tauri::App, data: &Path) -> Result<(), String> {
    let roaming = if cfg!(feature = "e2e") {
        if let Some(folder) = std::env::var_os("HOPLINE_E2E_ROAMING") {
            PathBuf::from(folder)
        } else if std::env::var_os("HOPLINE_E2E_DATA").is_some() {
            return Ok(());
        } else {
            let Ok(dir) = app.path().app_data_dir() else { return Ok(()) };
            dir
        }
    } else {
        let Ok(dir) = app.path().app_data_dir() else { return Ok(()) };
        dir
    };
    let marker = data.join(".migrated-from-roaming");
    // Unreachable or UNC/SMB redirected %APPDATA% must never block or abort startup.
    if winpath::normalize(&roaming.to_string_lossy()).is_err() {
        let _ = File::create(&marker);
        return Ok(());
    }
    match migrate_windows_roaming_data(&roaming, data) {
        Ok(_) => Ok(()),
        Err(error) if error == PREVIOUS_VERSION_RUNNING => Err(error),
        Err(error) => {
            eprintln!("Skipping roaming vault migration: {error}");
            let _ = File::create(&marker);
            Ok(())
        }
    }
}

/// Linux: ~/.local/share/dev.hopline.app. Windows: %LOCALAPPDATA%\dev.hopline.app (next to
/// WebView2 storage, avoiding roaming/UNC %APPDATA% redirection) and the user profile folder.
/// e2e builds may point both at throwaway folders.
#[cfg(not(target_os = "android"))]
fn folders(app: &tauri::App) -> Result<Folders, Box<dyn std::error::Error>> {
    #[cfg(windows)]
    let mut data = app.path().app_local_data_dir()?;
    #[cfg(not(windows))]
    let mut data = app.path().app_data_dir()?;
    let mut home = app.path().home_dir()?;
    if cfg!(feature = "e2e") {
        if let Some(folder) = std::env::var_os("HOPLINE_E2E_DATA") {
            data = PathBuf::from(folder);
        }
        if let Some(folder) = std::env::var_os("HOPLINE_E2E_HOME") {
            home = PathBuf::from(folder);
        }
    }
    #[cfg(windows)]
    {
        if winpath::normalize(&data.to_string_lossy()).is_err() {
            return Err(format!(
                "Hopline cannot store its vault on a network share ({}). Move %LOCALAPPDATA% to a local drive.",
                data.display()
            )
            .into());
        }
        if winpath::normalize(&home.to_string_lossy()).is_err() {
            // Redirected/UNC %USERPROFILE%: keep startup working by scoping the file browser to
            // the local device-files folder instead of crashing at startup.
            home = data.join("device-files");
        }
    }
    Ok((data.clone(), home, data.join("device-files"), None))
}

/// Android keeps this build's vault in files/tauri/, apart from the hand-built app's
/// files/vault/ (never read or removed), and device files where the hand-built app had them.
#[cfg(target_os = "android")]
fn folders(app: &tauri::App) -> Result<Folders, Box<dyn std::error::Error>> {
    let paths = app.state::<android::Bridge>().paths()?;
    let files = PathBuf::from(paths.files);
    let external = PathBuf::from(paths.external);
    Ok((files.join("tauri"), external.clone(), external, Some(files)))
}

/// The page's test driver (e2e builds only): HOPLINE_E2E_DRIVER on Linux and Windows,
/// <device files>/e2e/driver.js on Android (pushed there by the emulator test).
#[cfg(feature = "e2e")]
fn e2e_driver(app: &tauri::App, shell_directory: &std::path::Path) -> Result<String, Box<dyn std::error::Error>> {
    let driver = if cfg!(target_os = "android") {
        let path = shell_directory.join("e2e").join("driver.js");
        if !path.exists() {
            return Ok(String::new());
        }
        path
    } else {
        match std::env::var("HOPLINE_E2E_DRIVER") {
            Ok(driver) => PathBuf::from(driver),
            Err(_) => return Ok(String::new()),
        }
    };
    if let Ok(seconds) = std::env::var("HOPLINE_E2E_TIMEOUT").map(|s| s.parse::<u64>().unwrap_or(600)) {
        let handle = app.handle().clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(seconds));
            eprintln!("Timed out after {seconds} s");
            handle.exit(3);
        });
    }
    Ok(fs::read_to_string(driver)?)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn mobile_run() {
    if let Err(error) = run() {
        eprintln!("{error}");
    }
}

#[cfg(not(target_os = "android"))]
fn prepare_desktop_app(app: &tauri::App) -> Result<(String, Option<PathBuf>), String> {
    let (data, home, shell_directory, previous_app) = folders(app).map_err(|error| error.to_string())?;
    #[cfg(windows)]
    fs::create_dir_all(&data).map_err(|error| format!("Hopline could not create {}: {error}", data.display()))?;
    #[cfg(not(windows))]
    private_directory(&data)?;
    let lock = lock_data_folder(&data)?;
    app.manage(DataLock(lock));
    #[cfg(windows)]
    run_windows_roaming_migration(app, &data)?;
    #[cfg(feature = "e2e")]
    let script = e2e_driver(app, &shell_directory).map_err(|error| error.to_string())?;
    #[cfg(not(feature = "e2e"))]
    let script = String::new();
    // WebView2 keeps the page's storage in %LOCALAPPDATA%\dev.hopline.app\EBWebView;
    // an e2e run with a throwaway data folder keeps it there too, so each run starts fresh.
    #[cfg(all(windows, feature = "e2e"))]
    let webview_data = std::env::var_os("HOPLINE_E2E_DATA").map(|_| data.join("webview"));
    #[cfg(not(all(windows, feature = "e2e")))]
    let webview_data: Option<PathBuf> = None;
    app.manage(Shell::with_folders(data, home, shell_directory, previous_app)?);
    app.manage(Arc::new(ssh::SshCore::default()));
    Ok((script, webview_data))
}

fn build_main_window(app: &tauri::App, script: &str, webview_data: Option<PathBuf>) -> Result<(), String> {
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()));
    #[cfg(not(target_os = "android"))]
    let window = window.title("Hopline").inner_size(1160.0, 780.0).min_inner_size(360.0, 480.0);
    #[cfg(windows)]
    let window = match webview_data {
        Some(folder) => window.data_directory(folder),
        None => window,
    };
    #[cfg(not(windows))]
    let _ = webview_data;
    window
        .initialization_script(script)
        .on_navigation(allowed_navigation)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()
        .map_err(|error| format!("Hopline could not open its window: {error}"))?;
    Ok(())
}

pub fn run() -> Result<(), String> {
    // GTK names the Wayland app id (and X11 class) after this, so desktops match the window
    // to dev.hopline.app.desktop and its icon.
    #[cfg(target_os = "linux")]
    glib::set_prgname(Some(APP_ID));
    let context = tauri::generate_context!();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder.plugin(android::plugin());
    // Tauri 2.13 runs `.setup()` inside `app.run()` and panics (exit 101) if `.setup()` returns Err.
    // On desktop, run folder/lock/migration/vault setup before entering the event loop, and convert
    // any `.setup()` window-creation failure into a returned Err so main.rs shows an error dialog.
    #[cfg(not(target_os = "android"))]
    let setup_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    #[cfg(not(target_os = "android"))]
    let setup_error_slot = setup_error.clone();
    #[cfg(not(target_os = "android"))]
    let launch_config: Arc<std::sync::OnceLock<(String, Option<PathBuf>)>> = Arc::new(std::sync::OnceLock::new());
    #[cfg(not(target_os = "android"))]
    let launch_config_slot = launch_config.clone();
    let app = builder
        .invoke_handler(tauri::generate_handler![
            session_reset, stream_read, stream_write, stream_resize, stream_close, stream_ack,
            pty_open,
            ssh::commands::ssh_connect, ssh::commands::ssh_answer, ssh::commands::ssh_close, ssh::commands::ssh_open_shell, ssh::commands::ssh_write, ssh::commands::ssh_resize, ssh::commands::ssh_shell_ack, ssh::commands::ssh_exec,
            ssh::commands::sftp_open, ssh::commands::sftp_list, ssh::commands::sftp_read_text, ssh::commands::sftp_save_text, ssh::commands::sftp_download_open, ssh::commands::sftp_read, ssh::commands::sftp_upload_open, ssh::commands::sftp_write, ssh::commands::sftp_upload_finish, ssh::commands::sftp_file_close,
            ssh::commands::ssh_forward_start, ssh::commands::ssh_forward_stop, ssh::commands::ssh_forwards, ssh::commands::ssh_key_check, ssh::commands::ssh_key_generate, ssh::commands::ssh_key_decrypt,
            ssh_config_read, ssh_config_read_key, ssh_config_clear_keys, open_external,
            vault_open, vault_remove, vault_list,
            storage_root, file_canonical, file_list, file_info, file_open, file_create, file_move, file_delete,
            secure_available, secure_wrap, secure_unwrap,
            mcp_start, mcp_stop, mcp_listen, mcp_unlisten, mcp_complete,
            document_choose, document_open,
            app_leave, keyboard_show, update_notice, background_permission, device_name, local_shells,
            e2e_report, e2e_document, e2e_exit, e2e_keystore
        ])
        .setup(move |app| {
            let result: Result<(), String> = (|| {
                #[cfg(target_os = "android")]
                {
                    let (data, home, shell_directory, previous_app) = folders(app).map_err(|error| error.to_string())?;
                    private_directory(&data)?;
                    let lock = lock_data_folder(&data)?;
                    app.manage(DataLock(lock));
                    #[cfg(feature = "e2e")]
                    let script = e2e_driver(app, &shell_directory).map_err(|error| error.to_string())?;
                    #[cfg(not(feature = "e2e"))]
                    let script = String::new();
                    app.manage(Shell::with_folders(data, home, shell_directory, previous_app)?);
                    let core = Arc::new(ssh::SshCore::default());
                    android::watch(app.handle(), &core);
                    app.manage(core);
                    build_main_window(app, &script, None)
                }
                #[cfg(not(target_os = "android"))]
                {
                    let (script, webview_data) = launch_config_slot
                        .get()
                        .cloned()
                        .ok_or_else(|| "Hopline did not finish preparing its data folder.".to_string())?;
                    build_main_window(app, &script, webview_data)
                }
            })();
            if let Err(error) = result {
                eprintln!("Hopline startup failed: {error}");
                #[cfg(not(target_os = "android"))]
                if let Ok(mut slot) = setup_error_slot.lock() {
                    *slot = Some(error);
                }
                app.handle().exit(1);
            }
            Ok(())
        })
        .build(context)
        .map_err(|error| error.to_string())?;
    #[cfg(not(target_os = "android"))]
    {
        let config = prepare_desktop_app(&app)?;
        let _ = launch_config.set(config);
        let exit_code = app.run_return(|_, _| {});
        if let Some(error) = setup_error.lock().ok().and_then(|mut slot| slot.take()) {
            return Err(error);
        }
        if exit_code != 0 {
            std::process::exit(exit_code);
        }
        Ok(())
    }
    #[cfg(target_os = "android")]
    {
        app.run(|_, _| {});
        Ok(())
    }
}

struct DataLock(#[allow(dead_code)] File);

/// One Hopline window per data folder, like desktop.lock in the Python app.
#[cfg(windows)]
fn lock_data_folder(data: &PathBuf) -> Result<File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    let lock_path = data.join("desktop.lock");
    // No sharing: a second Hopline can't open the file while the first holds it.
    // Retry briefly on ERROR_SHARING_VIOLATION (32) in case a previous process is finishing exit.
    for attempt in 0..5 {
        match OpenOptions::new().create(true).truncate(false).write(true).share_mode(0).open(&lock_path) {
            Ok(file) => return Ok(file),
            Err(error) if error.raw_os_error() == Some(32) => {
                if attempt < 4 {
                    std::thread::sleep(Duration::from_millis(50));
                    continue;
                }
                return Err("Hopline is already open.".into());
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("Hopline is already open.".into())
}

#[cfg(unix)]
fn lock_data_folder(data: &PathBuf) -> Result<File, String> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(data.join("desktop.lock"))
        .map_err(|e| e.to_string())?;
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("Hopline is already open.".into());
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_accept_raw_bytes_and_the_android_number_list() {
        assert_eq!(&*body_bytes(&InvokeBody::Raw(vec![0, 7, 255])).unwrap(), &[0, 7, 255]);
        assert_eq!(&*body_bytes(&InvokeBody::Json(serde_json::json!([0, 7, 255]))).unwrap(), &[0, 7, 255]);
        assert_eq!(&*body_bytes(&InvokeBody::Json(serde_json::json!([]))).unwrap(), &[] as &[u8]);
        for wrong in [serde_json::json!([256]), serde_json::json!([-1]), serde_json::json!(["a"]), serde_json::json!({"0": 1})] {
            assert!(body_bytes(&InvokeBody::Json(wrong)).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_vault_works_when_the_data_folder_is_reached_through_a_link() {
        // Android: /data/user/0 is a link to /data/data.
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("data-data");
        fs::create_dir(&real).unwrap();
        let user0 = dir.path().join("user-0");
        std::os::unix::fs::symlink(&real, &user0).unwrap();
        let shell = Shell::with_folders(user0.join("tauri"), dir.path().into(), user0.join("external"), None).unwrap();
        let path = "connections/0f8fad5b-d9cb-469f-a165-70867728950e.json";
        std::io::Write::write_all(&mut shell.vault.open(path, true).unwrap(), b"{}").unwrap();
        assert_eq!(shell.vault.list().unwrap(), vec![path.to_string()]);
        assert!(real.join("tauri/vault").join(path).is_file());
        assert_eq!(shell.shell_directory, fs::canonicalize(real.join("external")).unwrap());
    }

    #[test]
    fn the_update_note_shows_once_and_only_after_the_hand_built_app() {
        let dir = tempfile::tempdir().unwrap();
        let files = dir.path().join("files");
        let shell = |previous: Option<PathBuf>| {
            Shell::with_folders(files.join("tauri"), dir.path().into(), dir.path().join("external"), previous).unwrap()
        };
        assert_eq!(super::clean_device_name("  my-laptop\n"), "my-laptop");
        assert_eq!(super::clean_device_name("a\tb\u{7}c"), "a b c");
        assert_eq!(super::clean_device_name(&"x".repeat(80)).len(), 40);
        assert!(!super::clean_device_name(&super::default_device_name()).is_empty(), "this computer has a name");
        assert!(!shell(None).take_update_notice());
        assert!(!shell(Some(files.clone())).take_update_notice(), "a fresh install has no old vault");
        private_directory(&files.join("vault")).unwrap();
        let updated = shell(Some(files.clone()));
        assert!(updated.take_update_notice());
        assert!(!updated.take_update_notice());
        assert!(!shell(Some(files.clone())).take_update_notice(), "shown once, also after a restart");
        assert!(files.join("vault").is_dir(), "the old vault is never touched");
    }

    #[test]
    fn only_the_bundled_page_can_load() {
        let android = SERVED_FROM_HTTP;
        for (url, allowed) in [
            ("http://tauri.localhost/index.html", android),
            ("http://tauri.localhost:8080/", false),
            ("https://tauri.localhost/", false),
            ("http://tauri.localhost.evil.example/", false),
        ] {
            assert_eq!(allowed_navigation(&tauri::Url::parse(url).unwrap()), allowed, "{url}");
        }
        for (url, allowed) in [
            ("tauri://localhost/index.html", !android),
            ("tauri://localhost/", !android),
            ("https://example.com/", false),
            ("http://localhost:8080/", false),
            ("file:///etc/passwd", false),
            ("tauri://evil.example/", false),
            ("data:text/html,hi", false),
        ] {
            assert_eq!(allowed_navigation(&tauri::Url::parse(url).unwrap()), allowed, "{url}");
        }
    }

    #[test]
    fn the_data_folder_is_locked_and_private() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("dev.hopline.app");
        private_directory(&data).unwrap();
        #[cfg(unix)]
        assert_eq!(fs::metadata(&data).unwrap().permissions().mode() & 0o777, 0o700);
        let first = lock_data_folder(&data).unwrap();
        assert_eq!(lock_data_folder(&data).unwrap_err(), "Hopline is already open.");
        drop(first);
        // Other tests start processes (sshd): a fork between open and exec briefly holds a
        // copy of the lock file, so allow a moment for it to go.
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while lock_data_folder(&data).is_err() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(lock_data_folder(&data).is_ok());
    }

    #[test]
    fn every_command_is_declared_for_the_permission_list() {
        let source = include_str!("lib.rs");
        let handler = source.split("generate_handler![").nth(1).unwrap().split(']').next().unwrap();
        let mut registered: Vec<&str> = handler
            .split(',')
            .map(|name| name.trim().rsplit("::").next().unwrap())
            .filter(|s| !s.is_empty())
            .collect();
        let mut declared = COMMANDS.to_vec();
        registered.sort();
        declared.sort();
        assert_eq!(registered, declared);
        let build = include_str!("../build.rs");
        for command in COMMANDS {
            assert!(build.contains(&format!("\"{command}\"")), "{command} missing from build.rs");
        }
        let capability = include_str!("../capabilities/hopline.json");
        for command in COMMANDS {
            let permission = format!("\"allow-{}\"", command.replace('_', "-"));
            assert!(capability.contains(&permission), "{permission} missing from the capability");
        }
    }

    #[test]
    fn security_settings_stay_strict() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["identifier"], APP_ID);
        let csp = config["app"]["security"]["csp"].as_str().unwrap();
        let connect = csp.split(';').map(str::trim).find(|rule| rule.starts_with("connect-src")).unwrap();
        assert_eq!(connect, "connect-src https://api.github.com ipc: http://ipc.localhost");
        assert!(csp.starts_with("default-src 'none';"), "{csp}");
        for loose in ["*", "unsafe-eval", "https:;", "data: ", "blob:"] {
            assert!(!csp.contains(loose), "{loose} in {csp}");
        }
        let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/hopline.json")).unwrap();
        let permissions = capability["permissions"].as_array().unwrap();
        assert!(permissions.iter().all(|p| p.as_str().is_some_and(|p| p.starts_with("allow-"))), "{permissions:?}");
        assert!(capability.get("remote").is_none(), "no remote origin may use Hopline's commands");
        let manifest = include_str!("../Cargo.toml");
        assert!(!manifest.contains("devtools"), "devtools must stay off in release builds");
    }

    #[test]
    fn release_url_validation_is_strict() {
        for ok in [
            "https://github.com/SuperOlle/hopline/releases",
            "https://github.com/SuperOlle/hopline/releases/latest",
            "https://github.com/SuperOlle/hopline/releases/tag/v1.54.0",
            "https://github.com/SuperOlle/hopline/releases/tag/v1.54.0+build.1",
        ] {
            assert!(validate_release_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "https://github.com/SuperOlle/hopline/releases/latest&calc.exe",
            "https://github.com/SuperOlle/hopline/releases?x=1&calc",
            "https://github.com/SuperOlle/hopline/releases#frag",
            "https://github.com/SuperOlle/hopline/releases/../../attacker/repo",
            "https://github.com/SuperOlle/hopline/releases/download/v1.0/x.exe",
            "https://github.com:8443/SuperOlle/hopline/releases/latest",
            "https://user@github.com/SuperOlle/hopline/releases/latest",
            "http://github.com/SuperOlle/hopline/releases/latest",
            "https://evil.example/SuperOlle/hopline/releases/latest",
            "https://github.com/SuperOlle/hopline/releases/tag/v1%20&calc",
        ] {
            assert!(validate_release_url(bad).is_err(), "should reject {bad}");
        }
    }

    #[test]
    fn roaming_to_local_migration_copies_once_and_preserves_old() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("roaming");
        let new = dir.path().join("local");
        fs::create_dir_all(old.join("vault/connections")).unwrap();
        fs::create_dir_all(&new).unwrap();
        let file1 = "0f8fad5b-d9cb-469f-a165-70867728950e.json";
        let file2 = "1f8fad5b-d9cb-469f-a165-70867728950e.json";
        fs::write(old.join("vault/connections").join(file1), "{\"v\":1}").unwrap();
        // Non-UUID json file must be ignored.
        fs::write(old.join("vault/connections/not-a-uuid.json"), "{\"bad\":true}").unwrap();
        assert!(migrate_windows_roaming_data(&old, &new).unwrap());
        assert_eq!(fs::read_to_string(new.join("vault/connections").join(file1)).unwrap(), "{\"v\":1}");
        assert!(!new.join("vault/connections/not-a-uuid.json").exists());
        assert!(old.join("vault/connections").join(file1).is_file(), "old vault kept as fallback");
        assert!(new.join(".migrated-from-roaming").is_file());
        // Second call with no new files is a no-op.
        assert!(!migrate_windows_roaming_data(&old, &new).unwrap());
        // Both vault folders exist (e.g. downgrade/re-upgrade): copies missing UUIDs without overwriting.
        fs::write(new.join("vault/connections").join(file1), "{\"v\":2}").unwrap();
        fs::write(old.join("vault/connections").join(file2), "{\"v\":3}").unwrap();
        assert!(migrate_windows_roaming_data(&old, &new).unwrap());
        assert_eq!(fs::read_to_string(new.join("vault/connections").join(file1)).unwrap(), "{\"v\":2}", "must not overwrite existing UUID");
        assert_eq!(fs::read_to_string(new.join("vault/connections").join(file2)).unwrap(), "{\"v\":3}", "missing UUID copied from roaming");
    }

    #[test]
    fn second_launch_with_existing_vault_marker_and_webview_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        let roaming = dir.path().join("roaming");
        let data = dir.path().join("local/dev.hopline.app");
        let home = dir.path().join("home");
        fs::create_dir_all(roaming.join("vault/connections")).unwrap();
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&home).unwrap();
        let first_uuid = "0f8fad5b-d9cb-469f-a165-70867728950e.json";
        let second_uuid = "1f8fad5b-d9cb-469f-a165-70867728950e.json";
        fs::write(roaming.join("vault/connections").join(first_uuid), "{\"first\":true}").unwrap();
        // Multi-byte UTF-8 filename of exactly 41 bytes ending in .json must never panic.
        assert!(!files::is_vault_file_name("éééééééééééééééééé.json"));

        // First launch: lock, migrate, initialize Shell, simulate EBWebView existing, drop lock.
        {
            let _lock = lock_data_folder(&data).unwrap();
            assert!(migrate_windows_roaming_data(&roaming, &data).unwrap());
            let _shell = Shell::with_folders(data.clone(), home.clone(), data.join("device-files"), None).unwrap();
            fs::create_dir_all(data.join("EBWebView/Default")).unwrap();
            fs::write(data.join("EBWebView/Default/Preferences"), "{}").unwrap();
        }
        // Second launch with existing vault/, device-files/, marker, EBWebView/, and a new UUID in roaming.
        fs::write(roaming.join("vault/connections").join(second_uuid), "{\"second\":true}").unwrap();
        {
            // Parallel sshd tests can fork between open and exec, briefly inheriting the flock fd.
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            let _lock = loop {
                match lock_data_folder(&data) {
                    Ok(lock) => break lock,
                    Err(_) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
                    Err(error) => panic!("second launch lock failed: {error}"),
                }
            };
            assert!(migrate_windows_roaming_data(&roaming, &data).unwrap());
            let shell = Shell::with_folders(data.clone(), home.clone(), data.join("device-files"), None).unwrap();
            let listed = shell.vault.list().unwrap();
            assert_eq!(listed, vec![format!("connections/{first_uuid}"), format!("connections/{second_uuid}")]);
        }
        assert!(data.join("EBWebView/Default/Preferences").is_file());
    }

    #[test]
    fn sftp_valid_name_allows_unix_names_with_colons_and_windows_reserved_stems() {
        // Verified via crate::ssh::sftp::tests below; ensure winpath::check_name still rejects Windows-invalid names.
        assert!(winpath::check_name("2026-12-13T12:00:00.log").is_err());
        assert!(winpath::check_name("aux.h").is_err());
        assert!(winpath::check_name("..\\escape.txt").is_err());
    }
}
