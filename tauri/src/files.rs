//! Path rules for the private vault folder and the home-folder file browser:
//! vault files are only `connections|identities|snippets/<uuid>.json`, created
//! exclusively, readable only by this user and never through a link; device files stay
//! inside the user's home folder. files_unix.rs (Linux, Android) and files_windows.rs hold
//! each system's half; the rules shared by both are here.
use std::io::ErrorKind;

use serde::Serialize;

#[cfg(unix)]
#[path = "files_unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "files_windows.rs"]
mod platform;
pub use platform::*;

pub const VAULT_FOLDERS: [&str; 3] = ["connections", "identities", "snippets"];
pub(crate) const OUTSIDE_HOME: &str = "Choose a file inside your home folder.";

pub(crate) fn io_error(error: std::io::Error) -> String {
    match error.kind() {
        ErrorKind::NotFound => "The file or folder does not exist.".into(),
        ErrorKind::AlreadyExists => "A file with that name already exists.".into(),
        ErrorKind::PermissionDenied => "Permission denied.".into(),
        _ => format!("Hopline could not use the file: {error}"),
    }
}

/// `<36 characters of a-f, 0-9 or ->.json`, the names Hopline gives vault files.
pub fn is_vault_file_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 41
        && name.ends_with(".json")
        && bytes[..36].iter().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b) || *b == b'-')
}

/// Splits `folder/name.json` into its parts, refusing anything else.
pub fn vault_path(path: &str) -> Result<(&'static str, &str), String> {
    let invalid = || "Invalid vault file path.".to_string();
    let (folder, name) = path.split_once('/').ok_or_else(invalid)?;
    let folder = VAULT_FOLDERS.into_iter().find(|known| *known == folder).ok_or_else(invalid)?;
    if !is_vault_file_name(name) {
        return Err(invalid());
    }
    Ok((folder, name))
}


#[derive(Serialize, Debug, PartialEq)]
pub struct Entry {
    pub name: String,
    pub directory: bool,
}

#[derive(Serialize, Debug)]
pub struct Listing {
    pub entries: Vec<Entry>,
    pub truncated: bool,
}
