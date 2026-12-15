//! SFTP (version 3) on an open connection, with the same rules as the JavaScript core: folder
//! listings skip names that are not valid UTF-8 or contain "/", uploads go to a temporary file
//! created exclusively and renamed into place without overwriting, and the text editor saves
//! only when the server file still matches what was opened.
use std::sync::Arc;

use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::RawSftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags, SftpHandle, StatusCode};
use serde::Serialize;
use tokio::task::JoinSet;

use super::{lookup, timed, SshCore, REQUEST_TIMEOUT};

pub const TEXT_LIMIT: usize = 1024 * 1024;
const BLOCK: usize = 32 * 1024;
/// Reads in flight per sftp_read call (8 x 32 KiB = 256 KiB).
const READ_AHEAD: usize = 8;
const MAX_ENTRIES: usize = 10_000;
const MAX_BATCHES: usize = 500;
const TYPE_MASK: u32 = 0o170000;
const REGULAR: u32 = 0o100000;
const DIRECTORY: u32 = 0o040000;
const LINK: u32 = 0o120000;

pub struct Sftp {
    pub connection: u32,
    session: RawSftpSession,
}

impl Sftp {
    pub fn close(&self) {
        let _ = self.session.close_session();
    }
}

enum Kind {
    Download,
    Upload { temporary: Vec<u8> },
}

pub struct RemoteFile {
    pub connection: u32,
    sftp: Arc<Sftp>,
    handle: SftpHandle,
    kind: Kind,
    /// The next offset, or None once the file is finished or failed.
    offset: tokio::sync::Mutex<Option<u64>>,
}

#[derive(Debug, Serialize)]
pub struct Entry {
    pub name: String,
    pub directory: bool,
    pub link: bool,
}

#[derive(Debug, Serialize)]
pub struct Listing {
    pub path: String,
    pub entries: Vec<Entry>,
    pub truncated: bool,
}

fn status_text(error: &SftpError) -> String {
    match error {
        SftpError::Status(status) => match status.status_code {
            StatusCode::NoSuchFile => "File or folder not found.".into(),
            StatusCode::PermissionDenied => "The server denied access.".into(),
            StatusCode::OpUnsupported => "The server does not support this file operation.".into(),
            _ => "The server could not complete the file operation.".into(),
        },
        SftpError::Timeout => "The server stopped responding to file requests.".into(),
        _ => "The file session failed.".into(),
    }
}

fn is_eof(error: &SftpError) -> bool {
    matches!(error, SftpError::Status(status) if status.status_code == StatusCode::Eof)
}

fn file_type(attrs: &FileAttributes) -> u32 {
    attrs.permissions.unwrap_or(0) & TYPE_MASK
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.bytes().any(|b| b == b'/' || b == 0 || b < 0x20 || b == 0x7f)
}

fn valid_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.len() > 4096 || path.contains('\0') {
        return Err("The file path is invalid.".into());
    }
    Ok(())
}

impl SshCore {
    pub async fn sftp_open(self: &Arc<Self>, connection: u32) -> Result<u32, String> {
        let conn = self.connection(connection)?;
        let mut channel = timed(REQUEST_TIMEOUT, conn.target().channel_open_session(), "The server did not open a session.").await?;
        let started = async {
            timed(REQUEST_TIMEOUT, channel.request_subsystem(true, "sftp"), "The server did not start SFTP.").await?;
            super::channels::await_reply(
                &mut channel,
                REQUEST_TIMEOUT,
                "The server refused to start SFTP.",
                "The server did not start SFTP.",
                None,
                0,
            )
            .await
        }
        .await;
        if let Err(error) = started {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), channel.close()).await;
            return Err(error);
        }
        let session = RawSftpSession::new(channel.into_stream());
        session.set_timeout(30);
        let version = match session.init().await {
            Ok(version) => version,
            Err(error) => {
                let _ = session.close_session();
                return Err(status_text(&error));
            }
        };
        if version.version != 3 {
            let _ = session.close_session();
            return Err("The server does not support SFTP version 3.".into());
        }
        let id = self.next_id();
        let mut sftp_map = self.sftp.lock().unwrap();
        if conn.is_closed() || !self.connections.lock().unwrap().contains_key(&connection) {
            drop(sftp_map);
            let _ = session.close_session();
            return Err("The SSH connection is closed.".into());
        }
        sftp_map.insert(id, Arc::new(Sftp { connection, session }));
        Ok(id)
    }

    fn sftp_session(&self, id: u32) -> Result<Arc<Sftp>, String> {
        let sftp = lookup(&self.sftp, id, "file session")?;
        self.connection(sftp.connection)?;
        Ok(sftp)
    }

    pub fn sftp_close(&self, id: u32) {
        let sftp = self.sftp.lock().unwrap().remove(&id);
        if let Some(sftp) = sftp {
            self.files.lock().unwrap().retain(|_, file| !Arc::ptr_eq(&file.sftp, &sftp));
            sftp.close();
        }
    }

    pub async fn sftp_list(&self, id: u32, path: &str) -> Result<Listing, String> {
        valid_path(path)?;
        let sftp = self.sftp_session(id)?;
        let session = &sftp.session;
        let resolved = session.realpath(path).await.map_err(|error| status_text(&error))?;
        let path = match resolved.files.as_slice() {
            [file] => std::str::from_utf8(file.filename.as_bytes()).map(str::to_string).ok(),
            _ => None,
        }
        .filter(|path| path.starts_with('/') && !path.contains('\0'))
        .ok_or("The server returned an invalid folder path.")?;
        let handle = session.opendir(path.as_str()).await.map_err(|error| status_text(&error))?.handle;
        let mut entries = Vec::new();
        let mut truncated = true;
        let result = async {
            for _ in 0..MAX_BATCHES {
                let batch = match session.readdir(handle.clone()).await {
                    Ok(batch) => batch,
                    Err(error) if is_eof(&error) => {
                        truncated = false;
                        break;
                    }
                    Err(error) => return Err(status_text(&error)),
                };
                for file in batch.files {
                    let Ok(name) = String::from_utf8(file.filename.into_bytes()) else { continue };
                    if !valid_name(&name) {
                        continue;
                    }
                    if entries.len() == MAX_ENTRIES {
                        return Ok(());
                    }
                    let kind = file_type(&file.attrs);
                    entries.push(Entry { name, directory: kind == DIRECTORY, link: kind == LINK });
                }
            }
            Ok(())
        }
        .await;
        let _ = session.close(handle).await;
        result?;
        Ok(Listing { path, entries, truncated })
    }

    async fn read_all(sftp: &Sftp, handle: &SftpHandle, limit: usize) -> Result<Vec<u8>, String> {
        let mut content = Vec::new();
        loop {
            match sftp.session.read(handle.clone(), content.len() as u64, BLOCK as u32).await {
                Ok(data) if data.data.is_empty() || data.data.len() > BLOCK => {
                    return Err("The server sent an invalid file block.".into())
                }
                Ok(data) => {
                    if content.len() + data.data.len() > limit {
                        return Err("The text editor supports files up to 1 MiB.".into());
                    }
                    content.extend_from_slice(&data.data);
                }
                Err(error) if is_eof(&error) => return Ok(content),
                Err(error) => return Err(status_text(&error)),
            }
        }
    }

    /// Opens a regular file (checked before and after opening), runs `work`, and closes it.
    async fn with_text_file<T, F>(&self, id: u32, path: &str, flags: OpenFlags, work: F) -> Result<T, String>
    where
        F: AsyncFnOnce(&Sftp, &SftpHandle) -> Result<T, String>,
    {
        valid_path(path)?;
        let sftp = self.sftp_session(id)?;
        let regular = |attrs: &FileAttributes| file_type(attrs) == REGULAR;
        let attrs = sftp.session.lstat(path).await.map_err(|error| status_text(&error))?;
        if !regular(&attrs.attrs) {
            return Err("Choose a regular file to edit.".into());
        }
        let handle = sftp.session.open(path, flags, FileAttributes::empty()).await.map_err(|error| status_text(&error))?.handle;
        let result = async {
            let attrs = sftp.session.fstat(handle.clone()).await.map_err(|error| status_text(&error))?;
            if !regular(&attrs.attrs) {
                return Err("Choose a regular file to edit.".to_string());
            }
            work(&sftp, &handle).await
        }
        .await;
        match result {
            Ok(value) => {
                sftp.session.close(handle).await.map_err(|error| status_text(&error))?;
                Ok(value)
            }
            Err(error) => {
                let _ = sftp.session.close(handle).await;
                Err(error)
            }
        }
    }

    pub async fn sftp_read_text(&self, id: u32, path: &str) -> Result<Vec<u8>, String> {
        self.with_text_file(id, path, OpenFlags::READ, async |sftp, handle| Self::read_all(sftp, handle, TEXT_LIMIT).await).await
    }

    /// Saves the editor's text when the server file still equals `original`. Writes through the
    /// open handle (keeping the file's permissions and owner), only the 32 KiB blocks that changed.
    pub async fn sftp_save_text(&self, id: u32, path: &str, original: &[u8], updated: &[u8]) -> Result<(), String> {
        if updated.len() > TEXT_LIMIT {
            return Err("The text editor supports files up to 1 MiB.".into());
        }
        self.with_text_file(id, path, OpenFlags::READ | OpenFlags::WRITE, async |sftp, handle| {
            let current = Self::read_all(sftp, handle, TEXT_LIMIT).await?;
            if current != original {
                return Err("This file changed on the server. Copy your edits before reopening the file.".into());
            }
            let write = async {
                for (index, block) in updated.chunks(BLOCK).enumerate() {
                    let offset = index * BLOCK;
                    if current.get(offset..offset + block.len()) == Some(block) {
                        continue;
                    }
                    sftp.session.write(handle.clone(), offset as u64, block.to_vec()).await.map_err(|error| status_text(&error))?;
                }
                if updated.len() < current.len() {
                    let attrs = FileAttributes { size: Some(updated.len() as u64), ..FileAttributes::empty() };
                    sftp.session.fsetstat(handle.clone(), attrs).await.map_err(|error| status_text(&error))?;
                }
                Ok::<(), String>(())
            };
            write.await.map_err(|error| {
                format!("{error} Check the server file before trying again. Your edits are still in the editor.")
            })
        })
        .await
    }

    fn try_add_file(&self, sftp_id: u32, sftp: Arc<Sftp>, handle: SftpHandle, kind: Kind) -> Result<u32, SftpHandle> {
        let mut files = self.files.lock().unwrap();
        let still_open = self.sftp.lock().unwrap().contains_key(&sftp_id) && self.connection(sftp.connection).is_ok();
        if !still_open {
            return Err(handle);
        }
        let id = self.next_id();
        let file = RemoteFile { connection: sftp.connection, sftp, handle, kind, offset: tokio::sync::Mutex::new(Some(0)) };
        files.insert(id, Arc::new(file));
        Ok(id)
    }

    /// Opens a regular file for sftp_read.
    pub async fn sftp_download_open(&self, id: u32, path: &str) -> Result<u32, String> {
        valid_path(path)?;
        let sftp = self.sftp_session(id)?;
        let attrs = sftp.session.stat(path).await.map_err(|error| status_text(&error))?;
        let kind = file_type(&attrs.attrs);
        if kind != 0 && kind != REGULAR {
            return Err("Select a regular file to download.".into());
        }
        let handle = sftp.session.open(path, OpenFlags::READ, FileAttributes::empty()).await.map_err(|error| status_text(&error))?.handle;
        match self.try_add_file(id, sftp.clone(), handle, Kind::Download) {
            Ok(file_id) => Ok(file_id),
            Err(handle) => {
                let _ = sftp.session.close(handle).await;
                Err("The file session is closed.".into())
            }
        }
    }

    /// The next part of a download (up to 256 KiB, several reads in flight); empty at the end.
    pub async fn sftp_read(&self, file: u32) -> Result<Vec<u8>, String> {
        let remote = lookup(&self.files, file, "file")?;
        if !matches!(remote.kind, Kind::Download) {
            return Err("This file is not being downloaded.".into());
        }
        let mut offset = remote.offset.lock().await;
        let Some(start) = *offset else { return Ok(Vec::new()) };
        let mut reads = JoinSet::new();
        for index in 0..READ_AHEAD {
            let sftp = remote.sftp.clone();
            let handle = remote.handle.clone();
            let at = start + (index * BLOCK) as u64;
            reads.spawn(async move { (index, sftp.session.read(handle, at, BLOCK as u32).await) });
        }
        let mut parts: Vec<Option<Result<Vec<u8>, SftpError>>> = (0..READ_AHEAD).map(|_| None).collect();
        while let Some(done) = reads.join_next().await {
            let (index, result) = done.map_err(|_| "The file session failed.".to_string())?;
            parts[index] = Some(result.map(|data| data.data));
        }
        let mut output = Vec::new();
        let mut ended = false;
        for part in parts.into_iter().flatten() {
            match part {
                Ok(data) if data.is_empty() || data.len() > BLOCK => {
                    *offset = None;
                    return Err("The server sent an invalid file block.".into());
                }
                Ok(data) => {
                    let short = data.len() < BLOCK;
                    output.extend_from_slice(&data);
                    // A short read may not be the end: continue right after it next time.
                    if short {
                        break;
                    }
                }
                Err(error) if is_eof(&error) => {
                    ended = true;
                    break;
                }
                Err(error) => {
                    *offset = None;
                    return Err(status_text(&error));
                }
            }
        }
        *offset = if ended && output.is_empty() { None } else { Some(start + output.len() as u64) };
        Ok(output)
    }

    /// Creates `temporary` (it must not exist yet) for sftp_write.
    pub async fn sftp_upload_open(&self, id: u32, temporary: &str) -> Result<u32, String> {
        valid_path(temporary)?;
        let sftp = self.sftp_session(id)?;
        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
        let handle = sftp.session.open(temporary, flags, FileAttributes::empty()).await.map_err(|error| status_text(&error))?.handle;
        match self.try_add_file(id, sftp.clone(), handle, Kind::Upload { temporary: temporary.as_bytes().to_vec() }) {
            Ok(file_id) => Ok(file_id),
            Err(handle) => {
                let _ = sftp.session.close(handle).await;
                let _ = sftp.session.remove(temporary).await;
                Err("The file session is closed.".into())
            }
        }
    }

    /// Appends `data` (at most 1 MiB, written as 32 KiB requests in flight together).
    pub async fn sftp_write(&self, file: u32, data: Vec<u8>) -> Result<(), String> {
        if data.len() > super::channels::MAX_WRITE {
            return Err("Too much file data at once.".into());
        }
        let remote = lookup(&self.files, file, "file")?;
        if !matches!(remote.kind, Kind::Upload { .. }) {
            return Err("This file is not being uploaded.".into());
        }
        let mut offset = remote.offset.lock().await;
        let start = offset.ok_or("The upload failed.")?;
        let mut writes = JoinSet::new();
        for (index, block) in data.chunks(BLOCK).enumerate() {
            let sftp = remote.sftp.clone();
            let handle = remote.handle.clone();
            let block = block.to_vec();
            let at = start + (index * BLOCK) as u64;
            writes.spawn(async move { sftp.session.write(handle, at, block).await });
        }
        while let Some(done) = writes.join_next().await {
            if let Err(error) = done.map_err(|_| SftpError::UnexpectedBehavior("task".into())).and_then(|result| result) {
                *offset = None;
                return Err(status_text(&error));
            }
        }
        *offset = Some(start + data.len() as u64);
        Ok(())
    }

    /// Closes the uploaded temporary file and renames it to `path`. SFTP version 3 renames never
    /// overwrite, so an existing file at `path` is kept and reported. On failure the temporary
    /// file is removed.
    pub async fn sftp_upload_finish(&self, file: u32, path: &str) -> Result<(), String> {
        valid_path(path)?;
        let remote = self.files.lock().unwrap().remove(&file).ok_or("The file is closed.")?;
        let Kind::Upload { temporary } = &remote.kind else { return Err("This file is not being uploaded.".into()) };
        let written = remote.offset.lock().await.is_some();
        let session = &remote.sftp.session;
        let temporary = russh_sftp::protocol::SftpString::from(temporary.clone());
        let result = async {
            session.close(remote.handle.clone()).await.map_err(|error| status_text(&error))?;
            if !written {
                return Err("The upload failed.".to_string());
            }
            session.rename(temporary.clone(), path).await.map_err(|error| status_text(&error))?;
            Ok(())
        }
        .await;
        if result.is_err() {
            let _ = session.remove(temporary).await;
        }
        result
    }

    /// Stops a download, or abandons an upload (removing its temporary file).
    pub async fn sftp_file_close(&self, file: u32) {
        let remote = self.files.lock().unwrap().remove(&file);
        let Some(remote) = remote else { return };
        let session = &remote.sftp.session;
        let _ = session.close(remote.handle.clone()).await;
        if let Kind::Upload { temporary } = &remote.kind {
            let _ = session.remove(russh_sftp::protocol::SftpString::from(temporary.clone())).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::valid_name;

    #[test]
    fn valid_name_allows_unix_names_and_rejects_separators_and_controls() {
        for ok in ["2026-12-13T12:00:00.log", "aux.h", "con.txt", "maildir:2,S", "file*.txt", "foo."] {
            assert!(valid_name(ok), "expected valid remote Unix name: {ok}");
        }
        for bad in ["", ".", "..", "a/b", "a\0b", "a\nb", "a\tb", "a\x7fb"] {
            assert!(!valid_name(bad), "expected rejected remote name: {bad:?}");
        }
    }
}
