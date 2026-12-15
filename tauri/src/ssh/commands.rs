//! The sshNative capability (PLATFORM.md): Tauri commands over `SshCore`. Bytes travel raw
//! (terminal output on a Channel, file data in raw responses and raw write bodies).
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody, Request, Response};
use tauri::State;

use super::{forward::ForwardStatus, sftp::Listing, AnswerFields, Ask, Hop, HopInfo, SshCore};

pub type Core<'a> = State<'a, Arc<SshCore>>;

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Event {
    Ask { id: u32, ask: Ask },
    Closed { reason: String },
}

#[derive(Serialize)]
pub struct Connected {
    pub id: u32,
    pub hops: Vec<HopInfo>,
}

/// The handle a raw write names in its `x-hopline-handle` header.
fn handle(request: &Request<'_>) -> Result<u32, String> {
    request
        .headers()
        .get("x-hopline-handle")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .ok_or_else(|| "The stream is closed.".into())
}

fn bytes(request: &Request<'_>) -> Result<Vec<u8>, String> {
    crate::body_bytes(request.body()).map(|bytes| bytes.into_owned())
}

/// Connects through `hops` (jump hosts first). Questions for the page (host key, sign-in,
/// passphrase, prompts) arrive on `events`, answered with ssh_answer; `events` later says
/// when the connection closes.
#[tauri::command]
pub async fn ssh_connect(core: Core<'_>, hops: Vec<Hop>, events: Channel<Event>) -> Result<Connected, String> {
    let core = core.inner().clone();
    let attempt = core.next_id();
    let questions = events.clone();
    let send = Arc::new(move |id: u32, ask: &Ask| questions.send(Event::Ask { id, ask: ask.clone() }).is_ok());
    let closed = Arc::new(move |reason: String| {
        let _ = events.send(Event::Closed { reason });
    });
    let asker = core.asker(attempt, send);
    let result = core.connect(hops, asker, closed).await;
    core.cancel_asks(attempt);
    result.map(|(id, hops)| Connected { id, hops })
}

/// The page's answer to a question; null cancels the connect.
#[tauri::command]
pub fn ssh_answer(core: Core<'_>, id: u32, answer: Option<AnswerFields>) {
    core.answer(id, answer.map(Into::into));
}

#[tauri::command]
pub async fn ssh_close(core: Core<'_>, id: u32) -> Result<(), String> {
    core.close(id).await;
    Ok(())
}

#[tauri::command]
pub async fn ssh_open_shell(core: Core<'_>, connection: u32, columns: u32, rows: u32, channel: Channel<InvokeResponseBody>) -> Result<u32, String> {
    let sink = Arc::new(move |data: Option<&[u8]>| match data {
        Some(data) => channel.send(InvokeResponseBody::Raw(data.to_vec())).is_ok(),
        None => channel.send(InvokeResponseBody::Json("null".into())).is_ok(),
    });
    core.open_shell_with_budget(connection, columns, rows, sink, Some(super::channels::SHELL_OUTPUT_BUDGET)).await
}

#[tauri::command]
pub fn ssh_shell_ack(core: Core<'_>, id: u32, bytes: u32) {
    core.shell_ack(id, bytes as usize);
}

#[tauri::command]
pub async fn ssh_write(core: Core<'_>, request: Request<'_>) -> Result<(), String> {
    core.shell_write(handle(&request)?, bytes(&request)?).await
}

#[tauri::command]
pub async fn ssh_resize(core: Core<'_>, id: u32, columns: u32, rows: u32) -> Result<(), String> {
    core.shell_resize(id, columns, rows).await
}

/// Runs a command without a terminal; returns its output (raw bytes).
#[tauri::command]
pub async fn ssh_exec(core: Core<'_>, connection: u32, command: String, timeout_ms: u64) -> Result<Response, String> {
    let timeout = Duration::from_millis(timeout_ms.clamp(100, 120_000));
    core.exec(connection, &command, timeout).await.map(|(output, _)| Response::new(output))
}

#[tauri::command]
pub async fn sftp_open(core: Core<'_>, connection: u32) -> Result<u32, String> {
    core.sftp_open(connection).await
}

#[tauri::command]
pub async fn sftp_list(core: Core<'_>, id: u32, path: String) -> Result<Listing, String> {
    core.sftp_list(id, &path).await
}

#[tauri::command]
pub async fn sftp_read_text(core: Core<'_>, id: u32, path: String) -> Result<Response, String> {
    core.sftp_read_text(id, &path).await.map(Response::new)
}

/// `original` and `updated` are base64 (each at most 1 MiB decoded).
#[tauri::command]
pub async fn sftp_save_text(core: Core<'_>, id: u32, path: String, original: String, updated: String) -> Result<(), String> {
    let decode = |text: &str| {
        if text.len() > 2 * 1024 * 1024 {
            return Err("The text editor supports files up to 1 MiB.".to_string());
        }
        base64::engine::general_purpose::STANDARD.decode(text).map_err(|_| "The file content is invalid.".to_string())
    };
    core.sftp_save_text(id, &path, &decode(&original)?, &decode(&updated)?).await
}

#[tauri::command]
pub async fn sftp_download_open(core: Core<'_>, id: u32, path: String) -> Result<u32, String> {
    core.sftp_download_open(id, &path).await
}

/// The next part of a download; empty at the end.
#[tauri::command]
pub async fn sftp_read(core: Core<'_>, file: u32) -> Result<Response, String> {
    core.sftp_read(file).await.map(Response::new)
}

#[tauri::command]
pub async fn sftp_upload_open(core: Core<'_>, id: u32, temporary: String) -> Result<u32, String> {
    core.sftp_upload_open(id, &temporary).await
}

#[tauri::command]
pub async fn sftp_write(core: Core<'_>, request: Request<'_>) -> Result<(), String> {
    core.sftp_write(handle(&request)?, bytes(&request)?).await
}

#[tauri::command]
pub async fn sftp_upload_finish(core: Core<'_>, file: u32, path: String) -> Result<(), String> {
    core.sftp_upload_finish(file, &path).await
}

#[tauri::command]
pub async fn sftp_file_close(core: Core<'_>, file: u32) -> Result<(), String> {
    core.sftp_file_close(file).await;
    Ok(())
}

#[tauri::command]
pub async fn ssh_forward_start(core: Core<'_>, connection: u32, local_port: u16, remote_host: String, remote_port: u16) -> Result<u32, String> {
    core.forward_start(connection, local_port, &remote_host, remote_port).await
}

#[tauri::command]
pub async fn ssh_forward_stop(core: Core<'_>, id: u32) -> Result<(), String> {
    core.forward_stop(id).await;
    Ok(())
}

#[tauri::command]
pub fn ssh_forwards(core: Core<'_>) -> Vec<ForwardStatus> {
    core.forward_list()
}

/// Checks a private key pasted into an identity before it is saved (no passphrase needed).
#[tauri::command]
pub fn ssh_key_check(key: String) -> Result<super::KeyCheck, String> {
    super::check_private_key(&key)
}

/// Generates a new Ed25519 key pair in OpenSSH format.
#[tauri::command]
pub fn ssh_key_generate(comment: Option<String>) -> Result<super::GeneratedKey, String> {
    super::generate_ed25519_key(comment.as_deref().unwrap_or("hopline"))
}

/// Decrypts an encrypted OpenSSH private key once (e.g. during OpenSSH config import).
/// Offloads bcrypt-pbkdf onto a blocking thread so the Tokio / UI thread never stalls.
#[tauri::command]
pub async fn ssh_key_decrypt(key: String, passphrase: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || super::decrypt_private_key(&key, &passphrase))
        .await
        .map_err(|_| "Could not decrypt the private key.".to_string())?
}
