//! The vault and file browser on Windows. The data folder's access list allows only the
//! current user (protected, so nothing is inherited from above, and inherited by everything
//! inside); vault files are created exclusively; links, junctions and other reparse points
//! are never followed. The file browser stays in the user profile folder (%USERPROFILE%)
//! with the path rules of winpath.rs.
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};

use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SetNamedSecurityInfoW, SDDL_REVISION_1,
    SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    GetSecurityDescriptorDacl, GetTokenInformation, TokenUser, ACL, DACL_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    FileAttributeTagInfo, FindClose, FindFirstFileW, GetFileInformationByHandleEx, MoveFileExW,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_FLAG_OPEN_REPARSE_POINT, WIN32_FIND_DATAW,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use super::{io_error, is_vault_file_name, vault_path, Entry, Listing, OUTSIDE_HOME, VAULT_FOLDERS};
use crate::winpath;

const LINKED: &str = "Hopline doesn't follow links or junctions. Choose the file itself.";
/// OneDrive / Windows Cloud Files API reparse tags (`IO_REPARSE_TAG_CLOUD` through `CLOUD_F`):
/// `0x9000_001A` .. `0x9000_F01A`. Never matches symlinks (`0xA000_000C`) or mount points (`0xA000_0003`).
const IO_REPARSE_TAG_CLOUD_BASE: u32 = 0x9000_001A;
const IO_REPARSE_TAG_CLOUD_MASK: u32 = 0x0000_F000;

fn is_reparse(meta: &fs::Metadata) -> bool {
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

fn is_cloud_reparse_tag(tag: u32) -> bool {
    (tag & !IO_REPARSE_TAG_CLOUD_MASK) == IO_REPARSE_TAG_CLOUD_BASE
}

/// Reads the NTFS reparse tag for `path` without following links.
fn reparse_tag_for_path(path: &Path) -> Option<u32> {
    let query = wide(path);
    unsafe {
        let mut data: WIN32_FIND_DATAW = std::mem::zeroed();
        let handle = FindFirstFileW(query.as_ptr(), &mut data);
        if handle == INVALID_HANDLE_VALUE {
            return None;
        }
        FindClose(handle);
        if data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            Some(data.dwReserved0)
        } else {
            None
        }
    }
}

/// Reads the NTFS reparse tag from an open file handle (opened with `FILE_FLAG_OPEN_REPARSE_POINT`).
fn reparse_tag_for_file(file: &File) -> Option<u32> {
    unsafe {
        let mut info: FILE_ATTRIBUTE_TAG_INFO = std::mem::zeroed();
        let ok = GetFileInformationByHandleEx(
            file.as_raw_handle() as HANDLE,
            FileAttributeTagInfo,
            (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        );
        if ok != 0 && (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            Some(info.ReparseTag)
        } else {
            None
        }
    }
}

/// True when a reparse point is a blocked link/junction/unknown reparse point (everything except
/// Windows OneDrive Cloud Files placeholders).
fn is_blocked_home_reparse(path: &Path, meta: &fs::Metadata) -> bool {
    if !is_reparse(meta) {
        return false;
    }
    !reparse_tag_for_path(path).map(is_cloud_reparse_tag).unwrap_or(false)
}

fn wide(path: &Path) -> Vec<u16> {
    OsStr::new(path).encode_wide().chain(Some(0)).collect()
}

/// The real path without the `\\?\` prefix `canonicalize` adds.
pub fn real_path(path: &Path) -> std::io::Result<PathBuf> {
    let real = fs::canonicalize(path)?;
    Ok(PathBuf::from(winpath::strip_verbatim(&real.to_string_lossy()).to_string()))
}

/// Converts a Win32 SID pointer to its canonical text form (`S-1-...`), never an SDDL alias.
unsafe fn sid_to_string(sid: PSID) -> Result<String, String> {
    let mut text: *mut u16 = std::ptr::null_mut();
    if ConvertSidToStringSidW(sid, &mut text) == 0 {
        return Err("Hopline could not read the current Windows user.".to_string());
    }
    let length = (0..).take_while(|&i| *text.add(i) != 0).count();
    let value = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
    LocalFree(text.cast());
    Ok(value)
}

/// The current user's security identifier as text (`S-1-5-21-...`).
fn current_user_sid() -> Result<String, String> {
    let failed = || "Hopline could not read the current Windows user.".to_string();
    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(failed());
        }
        let mut size = 0u32;
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut size);
        // u64 storage keeps TOKEN_USER aligned.
        let mut buffer = vec![0u64; (size as usize).div_ceil(8).max(1)];
        let ok = GetTokenInformation(token, TokenUser, buffer.as_mut_ptr().cast(), size, &mut size);
        CloseHandle(token);
        if ok == 0 {
            return Err(failed());
        }
        let user = &*(buffer.as_ptr() as *const TOKEN_USER);
        sid_to_string(user.User.Sid)
    }
}

/// The access list Hopline gives its data folder: full control for the current user and
/// NT AUTHORITY\SYSTEM (required by Windows services, Defender, backup/restore, and profile
/// management), passed on to every folder and file inside, nothing inherited from above.
pub fn private_access_list() -> Result<String, String> {
    Ok(format!("D:P(A;OICI;FA;;;{})(A;OICI;FA;;;SY)", current_user_sid()?))
}

/// Replaces `path`'s access list with [`private_access_list`]; files inside get it too.
pub fn restrict_to_user(path: &Path) -> Result<(), String> {
    let failed = |what: &str| format!("Hopline could not make {} private ({what}).", path.display());
    let sddl: Vec<u16> = private_access_list()?.encode_utf16().chain(Some(0)).collect();
    unsafe {
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut descriptor, std::ptr::null_mut()) == 0 {
            return Err(failed("access list"));
        }
        let (mut present, mut defaulted) = (0, 0);
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let ok = GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted);
        let result = if ok == 0 || present == 0 {
            Err(failed("access list"))
        } else {
            let name = wide(path);
            let status = SetNamedSecurityInfoW(
                name.as_ptr() as _,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                dacl,
                std::ptr::null(),
            );
            if status == 0 {
                Ok(())
            } else if matches!(status, 1 | 5 | 50 | 87) {
                Err(format!(
                    "Hopline could not secure {} (Windows error {status}). Make sure your local application data folder (%LOCALAPPDATA%) is on a local NTFS drive, not a network share.",
                    path.display()
                ))
            } else {
                Err(failed(&format!("error {status}")))
            }
        };
        LocalFree(descriptor);
        result
    }
}

/// Creates `path` (and missing parents) unless it exists; it must be a real folder, not a
/// link or junction.
pub fn real_directory(path: &Path) -> Result<(), String> {
    match fs::create_dir_all(path) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        Err(error) => return Err(io_error(error)),
    }
    let meta = fs::symlink_metadata(path).map_err(io_error)?;
    if !meta.is_dir() || is_reparse(&meta) {
        return Err("Invalid vault directory.".into());
    }
    Ok(())
}

pub struct Vault {
    root: PathBuf,
}

impl Vault {
    /// `root` is the folder holding connections/, identities/ and snippets/, inside the data
    /// folder whose access list `restrict_to_user` set.
    pub fn new(root: PathBuf) -> Self {
        Vault { root }
    }

    fn folder(&self, folder: &str) -> Result<PathBuf, String> {
        real_directory(&self.root)?;
        let directory = self.root.join(folder);
        real_directory(&directory)?;
        Ok(directory)
    }

    pub fn open(&self, path: &str, create: bool) -> Result<File, String> {
        let (folder, name) = vault_path(path)?;
        let target = self.folder(folder)?.join(name);
        let mut options = OpenOptions::new();
        if create {
            options.write(true).create_new(true);
        } else {
            options.read(true);
        }
        // Opens a link itself rather than what it points to; refused below.
        let file = options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(target).map_err(io_error)?;
        let meta = file.metadata().map_err(io_error)?;
        if is_reparse(&meta) || !meta.is_file() {
            return Err("Invalid vault file path.".into());
        }
        Ok(file)
    }

    pub fn remove(&self, path: &str) -> Result<bool, String> {
        let (folder, name) = vault_path(path)?;
        match fs::remove_file(self.folder(folder)?.join(name)) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(true),
            Err(error) => Err(io_error(error)),
        }
    }

    /// Every vault file present, as `folder/name.json`, sorted. Links and other names are left out.
    pub fn list(&self) -> Result<Vec<String>, String> {
        let mut paths = Vec::new();
        for folder in VAULT_FOLDERS {
            let directory = self.root.join(folder);
            match fs::symlink_metadata(&directory) {
                Ok(meta) if meta.is_dir() && !is_reparse(&meta) => {}
                _ => continue,
            }
            for entry in fs::read_dir(&directory).map_err(io_error)? {
                let entry = entry.map_err(io_error)?;
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else { continue };
                // DirEntry metadata on Windows describes the entry itself, never a link's target.
                let plain = entry.metadata().map(|meta| meta.is_file() && !is_reparse(&meta)).unwrap_or(false);
                if is_vault_file_name(&name) && plain {
                    paths.push(format!("{folder}/{name}"));
                }
            }
        }
        paths.sort();
        Ok(paths)
    }
}

/// The file browser's scope: everything stays inside `root` (the user profile folder).
pub struct Home {
    pub root: PathBuf,
    root_text: String,
}

impl Home {
    pub fn new(root: &Path) -> Result<Self, String> {
        let real = real_path(root).map_err(|_| {
            format!(
                "Hopline could not open the local folder {}. Make sure your profile folder is on a local drive.",
                root.display()
            )
        })?;
        let text = winpath::normalize(&real.to_string_lossy()).map_err(|_| {
            format!(
                "Hopline cannot browse a network share or redirected profile folder ({}). Use a local drive folder.",
                root.display()
            )
        })?;
        Ok(Home { root: PathBuf::from(&text), root_text: text })
    }

    /// The path checked by winpath.rs and kept inside the profile folder. No part below the
    /// profile folder may be a link or junction; with `follow` false the last part may be
    /// one (removed or moved, never followed).
    pub fn file(&self, name: &str, follow: bool) -> Result<PathBuf, String> {
        let text = winpath::normalize(name).map_err(|error| if error == winpath::NOT_A_DRIVE_PATH { OUTSIDE_HOME.into() } else { error })?;
        if !winpath::inside(&text, &self.root_text) {
            return Err(OUTSIDE_HOME.into());
        }
        let skip = self.root_text.trim_end_matches('\\').split('\\').count();
        let parts: Vec<&str> = text.split('\\').skip(skip).filter(|part| !part.is_empty()).collect();
        let mut location = self.root.clone();
        let mut resolved = self.root.clone();
        let mut missing_from = parts.len();
        for (index, part) in parts.iter().enumerate() {
            location.push(part);
            match fs::symlink_metadata(&location) {
                Ok(meta) if is_blocked_home_reparse(&location, &meta) => {
                    if follow || index + 1 < parts.len() {
                        return Err(LINKED.into());
                    }
                    // Final component is a link/junction with `follow == false`: never follow it.
                    missing_from = index;
                    break;
                }
                Ok(_) => resolved = location.clone(),
                Err(_) => {
                    missing_from = index;
                    break;
                }
            }
        }
        // Resolve existing non-reparse components to their real on-disk case (and keep them inside root).
        let mut final_path = if resolved != self.root {
            let real = real_path(&resolved).map_err(io_error)?;
            let normalized = winpath::normalize(&real.to_string_lossy())?;
            if !winpath::inside(&normalized, &self.root_text) {
                return Err(OUTSIDE_HOME.into());
            }
            PathBuf::from(normalized)
        } else {
            self.root.clone()
        };
        for part in &parts[missing_from..] {
            final_path.push(part);
        }
        Ok(final_path)
    }

    pub fn canonical(&self, name: &str) -> Result<String, String> {
        Ok(self.file(name, true)?.to_string_lossy().into_owned())
    }

    pub fn info(&self, name: &str) -> Result<&'static str, String> {
        let path = self.file(name, true)?;
        Ok(match fs::symlink_metadata(path) {
            Ok(meta) if meta.is_dir() => "directory",
            Ok(meta) if meta.is_file() => "file",
            _ => "",
        })
    }

    pub fn list(&self, name: &str) -> Result<Listing, String> {
        let directory = self.file(name, true)?;
        let mut entries = Vec::new();
        let mut count = 0;
        let mut truncated = false;
        for entry in fs::read_dir(&directory).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            count += 1;
            if count > 10000 {
                truncated = true;
                break;
            }
            let Some(text) = entry.file_name().to_str().map(str::to_owned) else { continue };
            if winpath::check_name(&text).is_err() {
                continue;
            }
            let entry_path = entry.path();
            match entry.metadata() {
                Ok(meta) if !is_blocked_home_reparse(&entry_path, &meta) && (meta.is_dir() || meta.is_file()) => {
                    entries.push(Entry { name: text, directory: meta.is_dir() })
                }
                _ => {}
            }
        }
        Ok(Listing { entries, truncated })
    }

    pub fn open(&self, name: &str) -> Result<File, String> {
        let path = self.file(name, true)?;
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path)
            .map_err(io_error)?;
        let meta = file.metadata().map_err(io_error)?;
        if is_reparse(&meta) {
            if reparse_tag_for_file(&file).map(is_cloud_reparse_tag).unwrap_or(false) {
                drop(file);
                // OneDrive cloud placeholder: reopen normally so Windows hydrates it on read.
                let hydrated = OpenOptions::new().read(true).open(&path).map_err(io_error)?;
                let hydrated_meta = hydrated.metadata().map_err(io_error)?;
                if !hydrated_meta.is_file() {
                    return Err("Choose a regular file.".into());
                }
                return Ok(hydrated);
            }
            return Err(LINKED.into());
        }
        if !meta.is_file() {
            return Err("Choose a regular file.".into());
        }
        Ok(file)
    }

    pub fn create(&self, name: &str) -> Result<File, String> {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.file(name, false)?)
            .map_err(io_error)
    }

    /// Moves without replacing: MoveFileExW without MOVEFILE_REPLACE_EXISTING fails if the
    /// target exists, and moves a link itself.
    pub fn rename(&self, source: &str, target: &str) -> Result<bool, String> {
        let (source, target) = (self.file(source, false)?, self.file(target, false)?);
        let (from, to) = (wide(&source), wide(&target));
        if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
            return Err(io_error(std::io::Error::last_os_error()));
        }
        Ok(true)
    }

    pub fn delete(&self, name: &str) -> Result<bool, String> {
        match fs::remove_file(self.file(name, false)?) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(true),
            Err(error) => Err(io_error(error)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::process::Command;

    use windows_sys::Win32::Security::Authorization::GetNamedSecurityInfoW;
    use windows_sys::Win32::Security::{
        AclSizeInformation, GetAce, GetAclInformation, GetSecurityDescriptorControl, ACCESS_ALLOWED_ACE,
        ACE_HEADER, ACL_SIZE_INFORMATION, CONTAINER_INHERIT_ACE, INHERITED_ACE, OBJECT_INHERIT_ACE,
        SE_DACL_PROTECTED,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;

    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
    const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e.json";

    #[derive(Debug)]
    struct AceEntry {
        ace_type: u8,
        flags: u8,
        mask: u32,
        sid: String,
    }

    /// Reads the object's DACL directly: whether inheritance is blocked (protected) and every
    /// ACE's type, flags, access mask and resolved SID string (`S-1-...`, never SDDL aliases).
    fn dacl_entries(path: &Path) -> (bool, Vec<AceEntry>) {
        unsafe {
            let name = wide(path);
            let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
            let mut dacl: *mut ACL = std::ptr::null_mut();
            let status = GetNamedSecurityInfoW(
                name.as_ptr() as _,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut dacl,
                std::ptr::null_mut(),
                &mut descriptor,
            );
            assert_eq!(status, 0);
            assert!(!dacl.is_null(), "DACL must be present");
            let (mut control, mut revision) = (0u16, 0u32);
            assert_ne!(GetSecurityDescriptorControl(descriptor, &mut control, &mut revision), 0);
            let protected = (control & SE_DACL_PROTECTED) != 0;
            let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
            assert_ne!(
                GetAclInformation(
                    dacl,
                    (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
                    std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                    AclSizeInformation,
                ),
                0
            );
            let mut entries = Vec::with_capacity(info.AceCount as usize);
            for index in 0..info.AceCount {
                let mut ace_ptr: *mut std::ffi::c_void = std::ptr::null_mut();
                assert_ne!(GetAce(dacl, index, &mut ace_ptr), 0);
                let header = *(ace_ptr as *const ACE_HEADER);
                assert_eq!(header.AceType, ACCESS_ALLOWED_ACE_TYPE, "unexpected ACE type {}", header.AceType);
                let ace = &*(ace_ptr as *const ACCESS_ALLOWED_ACE);
                let sid = sid_to_string(std::ptr::addr_of!(ace.SidStart) as PSID).unwrap();
                entries.push(AceEntry {
                    ace_type: header.AceType,
                    flags: header.AceFlags,
                    mask: ace.Mask,
                    sid,
                });
            }
            LocalFree(descriptor);
            (protected, entries)
        }
    }

    /// A directory junction (no administrator rights needed, unlike symbolic links).
    fn junction(link: &Path, target: &Path) {
        let status = Command::new("cmd").arg("/C").arg("mklink").arg("/J").arg(link).arg(target).output().unwrap();
        assert!(status.status.success(), "mklink /J: {}", String::from_utf8_lossy(&status.stderr));
    }

    fn vault() -> (tempfile::TempDir, Vault, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let data = real_path(dir.path()).unwrap().join("data");
        real_directory(&data).unwrap();
        restrict_to_user(&data).unwrap();
        (dir, Vault::new(data.join("vault")), data)
    }

    #[test]
    fn the_data_folder_allows_only_the_current_user_and_files_inherit_it() {
        const SYSTEM_SID: &str = "S-1-5-18";
        let (_dir, vault, data) = vault();
        let sid = current_user_sid().unwrap();
        assert!(sid.starts_with("S-1-"), "{sid}");
        let (protected, folder) = dacl_entries(&data);
        assert!(protected, "data folder DACL must be protected from parent inheritance");
        assert_eq!(folder.len(), 2, "current user and SYSTEM entries: {folder:?}");
        let inherit = (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) as u8;
        let folder_sids: Vec<&str> = folder.iter().map(|e| e.sid.as_str()).collect();
        assert!(folder_sids.contains(&sid.as_str()), "{folder:?}");
        assert!(folder_sids.contains(&SYSTEM_SID), "{folder:?}");
        for ace in &folder {
            assert_eq!(ace.ace_type, ACCESS_ALLOWED_ACE_TYPE, "{folder:?}");
            assert_eq!(ace.flags & inherit, inherit, "folder ACE must inherit to files and subfolders: {folder:?}");
            assert_eq!(ace.mask, FILE_ALL_ACCESS, "{folder:?}");
        }
        let path = format!("identities/{ID}");
        vault.open(&path, true).unwrap().write_all(b"{}").unwrap();
        // Inherited: current user and SYSTEM only, nothing for Users, Administrators or Everyone.
        let (_file_protected, file) = dacl_entries(&vault.root.join(&path));
        assert_eq!(file.len(), 2, "two inherited allow entries: {file:?}");
        let file_sids: Vec<&str> = file.iter().map(|e| e.sid.as_str()).collect();
        assert!(file_sids.contains(&sid.as_str()), "{file:?}");
        assert!(file_sids.contains(&SYSTEM_SID), "{file:?}");
        for ace in &file {
            assert_eq!(ace.ace_type, ACCESS_ALLOWED_ACE_TYPE, "{file:?}");
            assert_ne!(ace.flags & (INHERITED_ACE as u8), 0, "file ACE must be inherited: {file:?}");
            assert_eq!(ace.mask, FILE_ALL_ACCESS, "{file:?}");
        }
        // Re-applying restrict_to_user on a second launch (with an additional file inside) must
        // succeed and preserve the exact same protected current-user + SYSTEM DACL.
        let second = "connections/1f8fad5b-d9cb-469f-a165-70867728950e.json";
        vault.open(second, true).unwrap().write_all(b"{}").unwrap();
        restrict_to_user(&data).unwrap();
        let (protected_again, folder_again) = dacl_entries(&data);
        assert!(protected_again);
        assert_eq!(folder_again.len(), 2, "{folder_again:?}");
        let again_sids: Vec<&str> = folder_again.iter().map(|e| e.sid.as_str()).collect();
        assert!(again_sids.contains(&sid.as_str()), "{folder_again:?}");
        assert!(again_sids.contains(&SYSTEM_SID), "{folder_again:?}");
    }

    #[test]
    fn vault_files_are_exclusive_and_listed() {
        let (_dir, vault, _data) = vault();
        let path = format!("connections/{ID}");
        vault.open(&path, true).unwrap().write_all(b"{}").unwrap();
        assert!(vault.open(&path, true).is_err(), "create must not replace a file");
        let mut text = String::new();
        vault.open(&path, false).unwrap().read_to_string(&mut text).unwrap();
        assert_eq!(text, "{}");
        fs::write(vault.root.join("connections/notes.txt"), "keep").unwrap();
        assert_eq!(vault.list().unwrap(), vec![path.clone()]);
        assert!(vault.remove(&path).unwrap());
        assert!(vault.remove(&path).unwrap(), "removing a missing file is not an error");
        assert!(vault.list().unwrap().is_empty());
        assert!(vault.open(&format!("connections\\{ID}"), true).is_err(), "only / separates");
    }

    #[test]
    fn vault_refuses_junctions() {
        let (dir, vault, _data) = vault();
        let elsewhere = real_path(dir.path()).unwrap().join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        fs::create_dir_all(&vault.root).unwrap();
        junction(&vault.root.join("snippets"), &elsewhere);
        assert!(vault.open(&format!("snippets/{ID}"), true).is_err());
        assert!(fs::read_dir(&elsewhere).unwrap().next().is_none());
        assert!(vault.list().unwrap().is_empty());
    }

    fn home() -> (tempfile::TempDir, Home, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path()).unwrap();
        let home = root.join("Profile");
        fs::create_dir(&home).unwrap();
        (dir, Home::new(&home).unwrap(), root)
    }

    fn text(path: &Path) -> String {
        path.to_str().unwrap().to_string()
    }

    #[test]
    fn device_files_stay_in_the_profile_with_any_case_and_slash() {
        let (_dir, home, root) = home();
        let inside = home.root.join("notes.txt");
        fs::write(&inside, "hello").unwrap();
        fs::write(root.join("secret.txt"), "no").unwrap();
        assert_eq!(home.canonical(&text(&inside)).unwrap(), text(&inside));
        assert_eq!(home.canonical(&text(&inside).to_uppercase()).unwrap(), text(&inside), "case-insensitive");
        assert_eq!(home.canonical(&text(&inside).replace('\\', "/")).unwrap(), text(&inside));
        assert!(home.canonical(&text(&home.root)).is_ok());
        let drive = &text(&home.root)[..2];
        for bad in [
            text(&root.join("secret.txt")),
            text(&home.root.join("..\\secret.txt")),
            format!("{drive}\\Windows\\win.ini"),
            "relative.txt".into(),
            format!("\\\\localhost\\{}$\\x", &drive[..1]),
            format!("\\\\?\\{}", text(&inside)),
            "\\\\.\\PhysicalDrive0".into(),
            format!("{}:stream", text(&inside)),
            text(&home.root.join("CON")),
            text(&home.root.join("nul.txt")),
            text(&home.root.join("trailing.")),
        ] {
            assert!(home.file(&bad, true).is_err(), "{bad}");
            assert!(home.open(&bad).is_err(), "{bad}");
        }
        assert!(home.create(&text(&root.join("new.txt"))).is_err());
        assert!(!root.join("new.txt").exists());
        assert_eq!(home.info(&text(&inside)).unwrap(), "file");
        assert_eq!(home.info(&text(&home.root)).unwrap(), "directory");
        assert_eq!(home.info(&text(&home.root.join("missing"))).unwrap(), "");
    }

    #[test]
    fn junctions_in_the_profile_are_not_followed_but_can_be_removed() {
        let (_dir, home, root) = home();
        fs::create_dir(root.join("outside")).unwrap();
        fs::write(root.join("outside\\secret.txt"), "no").unwrap();
        junction(&home.root.join("out"), &root.join("outside"));
        fs::write(home.root.join("plain.txt"), "ok").unwrap();
        assert!(home.list(&text(&home.root.join("out"))).is_err());
        assert!(home.open(&text(&home.root.join("out\\secret.txt"))).is_err());
        assert!(home.create(&text(&home.root.join("out\\new.txt"))).is_err());
        let listing = home.list(&text(&home.root)).unwrap();
        assert_eq!(listing.entries, vec![Entry { name: "plain.txt".into(), directory: false }]);
        // Removing the junction itself (a folder link): the target stays.
        fs::remove_dir(home.root.join("out")).unwrap();
        assert!(root.join("outside\\secret.txt").exists());
    }

    #[test]
    fn create_move_and_delete_never_replace() {
        let (_dir, home, _root) = home();
        let (a, b) = (home.root.join("a.txt"), home.root.join("b.txt"));
        home.create(&text(&a)).unwrap().write_all(b"a").unwrap();
        assert!(home.create(&text(&a)).is_err());
        fs::write(&b, "b").unwrap();
        assert!(home.rename(&text(&a), &text(&b)).is_err());
        assert_eq!(fs::read_to_string(&b).unwrap(), "b");
        fs::remove_file(&b).unwrap();
        assert!(home.rename(&text(&a), &text(&b)).unwrap());
        assert!(!a.exists());
        assert_eq!(fs::read_to_string(&b).unwrap(), "a");
        assert!(home.delete(&text(&b)).unwrap());
        assert!(!b.exists());
        assert!(home.delete(&text(&home.root)).is_err(), "never the profile folder");
    }
}
