//! The vault and file browser on Linux and Android: mode 0700 folders, 0600 files,
//! O_NOFOLLOW, and links resolved like Python's `Path.resolve()`.
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::ErrorKind;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};

use super::{io_error, is_vault_file_name, vault_path, Entry, Listing, OUTSIDE_HOME, VAULT_FOLDERS};

/// The real path, links resolved.
pub fn real_path(path: &Path) -> std::io::Result<PathBuf> {
    fs::canonicalize(path)
}

fn private_directory(path: &Path) -> Result<(), String> {
    match DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        Err(error) => return Err(io_error(error)),
    }
    let meta = fs::symlink_metadata(path).map_err(io_error)?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err("Invalid vault directory.".into());
    }
    Ok(())
}

pub struct Vault {
    root: PathBuf,
}

impl Vault {
    /// `root` is the folder holding connections/, identities/ and snippets/.
    pub fn new(root: PathBuf) -> Self {
        Vault { root }
    }

    fn folder(&self, folder: &str) -> Result<PathBuf, String> {
        private_directory(&self.root)?;
        let directory = self.root.join(folder);
        private_directory(&directory)?;
        if fs::canonicalize(&directory).map_err(io_error)? != directory {
            return Err("Invalid vault directory.".into());
        }
        Ok(directory)
    }

    pub fn open(&self, path: &str, create: bool) -> Result<File, String> {
        let (folder, name) = vault_path(path)?;
        let target = self.folder(folder)?.join(name);
        let mut options = OpenOptions::new();
        if create {
            options.write(true).create_new(true).mode(0o600).custom_flags(libc::O_NOFOLLOW);
        } else {
            options.read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        options.open(target).map_err(io_error)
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
                Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
                _ => continue,
            }
            if fs::canonicalize(&directory).ok().as_deref() != Some(directory.as_path()) {
                continue;
            }
            for entry in fs::read_dir(&directory).map_err(io_error)? {
                let entry = entry.map_err(io_error)?;
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else { continue };
                if is_vault_file_name(&name) && entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
                    paths.push(format!("{folder}/{name}"));
                }
            }
        }
        paths.sort();
        Ok(paths)
    }
}

/// Resolves symbolic links like Python's `Path.resolve()`: parts that don't exist yet are
/// kept as written, `..` is applied after links are followed.
pub fn resolve(path: &Path) -> Result<PathBuf, String> {
    fn walk(path: &Path, depth: u32) -> Result<PathBuf, String> {
        if depth > 40 {
            return Err("Too many symbolic links.".into());
        }
        let mut current = PathBuf::from("/");
        for component in path.components() {
            match component {
                Component::RootDir | Component::Prefix(_) => current = PathBuf::from("/"),
                Component::CurDir => {}
                Component::ParentDir => {
                    current.pop();
                }
                Component::Normal(part) => {
                    let next = current.join(part);
                    match fs::symlink_metadata(&next) {
                        Ok(meta) if meta.file_type().is_symlink() => {
                            let target = fs::read_link(&next).map_err(io_error)?;
                            current = walk(&current.join(target), depth + 1)?;
                        }
                        _ => current = next,
                    }
                }
            }
        }
        Ok(current)
    }
    if !path.is_absolute() {
        return Err(OUTSIDE_HOME.into());
    }
    walk(path, 0)
}


/// The file browser's scope: everything stays inside `root` (the user's home folder).
pub struct Home {
    pub root: PathBuf,
}

impl Home {
    pub fn new(root: &Path) -> Result<Self, String> {
        Ok(Home { root: fs::canonicalize(root).map_err(io_error)? })
    }

    /// `follow` resolves the whole path; otherwise only its folder, so the last part may
    /// be a link (removed or moved, never followed).
    pub fn file(&self, name: &str, follow: bool) -> Result<PathBuf, String> {
        let path = Path::new(name);
        let location = if follow {
            resolve(path)?
        } else {
            let file = match path.components().next_back() {
                Some(Component::Normal(file)) => file.to_owned(),
                _ => return Err(OUTSIDE_HOME.into()),
            };
            resolve(path.parent().ok_or(OUTSIDE_HOME)?)?.join(file)
        };
        // The home folder itself is fine to browse, but nothing outside it.
        if !location.starts_with(&self.root) {
            return Err(OUTSIDE_HOME.into());
        }
        Ok(location)
    }

    pub fn canonical(&self, name: &str) -> Result<String, String> {
        Ok(self.file(name, true)?.to_string_lossy().into_owned())
    }

    pub fn info(&self, name: &str) -> Result<&'static str, String> {
        let path = self.file(name, true)?;
        Ok(match fs::metadata(path) {
            Ok(meta) if meta.is_dir() => "directory",
            Ok(meta) if meta.is_file() => "file",
            _ => "",
        })
    }

    pub fn list(&self, name: &str) -> Result<Listing, String> {
        let directory = self.file(name, true)?;
        let mut names = Vec::new();
        for entry in fs::read_dir(&directory).map_err(io_error)?.take(10001) {
            names.push(entry.map_err(io_error)?.file_name());
        }
        let truncated = names.len() > 10000;
        let mut entries = Vec::new();
        for name in names.into_iter().take(10000) {
            let Some(text) = name.to_str() else { continue };
            let Ok(entry) = self.file(&directory.join(text).to_string_lossy(), true) else { continue };
            match fs::metadata(entry) {
                Ok(meta) if meta.is_dir() || meta.is_file() => {
                    entries.push(Entry { name: text.to_owned(), directory: meta.is_dir() })
                }
                _ => {}
            }
        }
        Ok(Listing { entries, truncated })
    }

    pub fn open(&self, name: &str) -> Result<File, String> {
        let path = self.file(name, true)?;
        if !fs::metadata(&path).map(|meta| meta.is_file()).unwrap_or(false) {
            return Err("Choose a regular file.".into());
        }
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .map_err(io_error)
    }

    pub fn create(&self, name: &str) -> Result<File, String> {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(self.file(name, false)?)
            .map_err(io_error)
    }

    /// Moves without replacing: a hard link fails if the target exists.
    pub fn rename(&self, source: &str, target: &str) -> Result<bool, String> {
        let (source, target) = (self.file(source, false)?, self.file(target, false)?);
        match fs::hard_link(&source, &target) {
            Ok(()) => {
                fs::remove_file(&source).map_err(io_error)?;
                Ok(true)
            }
            // Android refuses hard links (SELinux, and its shared storage has none).
            Err(error) if matches!(error.raw_os_error(), Some(libc::EPERM | libc::EACCES | libc::EXDEV | libc::ENOTSUP)) => {
                rename_no_replace(&source, &target).map_err(io_error)?;
                Ok(true)
            }
            Err(error) => Err(io_error(error)),
        }
    }

    pub fn delete(&self, name: &str) -> Result<bool, String> {
        match fs::remove_file(self.file(name, false)?) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(true),
            Err(error) => Err(io_error(error)),
        }
    }
}

/// Moves `source` to `target` unless `target` exists. The raw system call keeps Android 8-10
/// working, whose C library has no renameat2 wrapper.
fn rename_no_replace(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let path = |path: &Path| CString::new(path.as_os_str().as_bytes()).map_err(|_| std::io::Error::from(ErrorKind::InvalidInput));
    let (from, to) = (path(source)?, path(target)?);
    let result = unsafe {
        libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, from.as_ptr(), libc::AT_FDCWD, to.as_ptr(), libc::RENAME_NOREPLACE)
    };
    if result == 0 {
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    if !matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS)) {
        return Err(error);
    }
    // The file system can't refuse to replace by itself: check first, then move.
    match fs::symlink_metadata(target) {
        Ok(_) => Err(ErrorKind::AlreadyExists.into()),
        Err(missing) if missing.kind() == ErrorKind::NotFound => fs::rename(source, target),
        Err(other) => Err(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::vault_path;
    use std::io::{Read, Write};
    use std::os::unix::fs::{symlink, PermissionsExt};

    const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e.json";

    fn vault() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap().join("vault");
        (dir, Vault::new(root))
    }

    #[test]
    fn vault_paths_follow_the_desktop_rules() {
        assert!(vault_path(&format!("connections/{ID}")).is_ok());
        assert!(vault_path(&format!("snippets/{ID}")).is_ok());
        for bad in [
            format!("other/{ID}"),
            format!("connections/../{ID}"),
            format!("connections/x/{ID}"),
            "connections/0F8FAD5B-D9CB-469F-A165-70867728950E.json".into(),
            "connections/notes.txt".into(),
            format!("/connections/{ID}"),
            format!("connections/{ID}.bak"),
            "connections/".into(),
        ] {
            assert!(vault_path(&bad).is_err(), "{bad} should be refused");
        }
    }

    #[test]
    fn vault_files_are_private_exclusive_and_listed() {
        let (_dir, vault) = vault();
        let path = format!("identities/{ID}");
        vault.open(&path, true).unwrap().write_all(b"{}").unwrap();
        let mode = fs::metadata(vault.root.join(&path)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        assert_eq!(fs::metadata(vault.root.join("identities")).unwrap().permissions().mode() & 0o777, 0o700);
        assert!(vault.open(&path, true).is_err(), "create must not replace a file");
        let mut text = String::new();
        vault.open(&path, false).unwrap().read_to_string(&mut text).unwrap();
        assert_eq!(text, "{}");
        fs::write(vault.root.join("identities/notes.txt"), "keep").unwrap();
        assert_eq!(vault.list().unwrap(), vec![path.clone()]);
        assert!(vault.remove(&path).unwrap());
        assert!(vault.remove(&path).unwrap(), "removing a missing file is not an error");
        assert!(vault.list().unwrap().is_empty());
    }

    #[test]
    fn vault_refuses_symbolic_links() {
        let (dir, vault) = vault();
        let outside = dir.path().join("outside.json");
        fs::write(&outside, "secret").unwrap();
        vault.open(&format!("connections/{ID}"), true).unwrap();
        let link = format!("connections/{}", "16fd2706-8baf-433b-82eb-8c7fada847da.json");
        symlink(&outside, vault.root.join(&link)).unwrap();
        assert!(vault.open(&link, false).is_err(), "reading through a link");
        assert_eq!(vault.list().unwrap(), vec![format!("connections/{ID}")]);
        // A linked folder is refused too.
        let elsewhere = dir.path().join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        symlink(&elsewhere, vault.root.join("snippets")).unwrap();
        assert!(vault.open(&format!("snippets/{ID}"), true).is_err());
        assert!(fs::read_dir(&elsewhere).unwrap().next().is_none());
    }

    fn home() -> (tempfile::TempDir, Home, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let home = root.join("home");
        fs::create_dir(&home).unwrap();
        (dir, Home::new(&home).unwrap(), root)
    }

    #[test]
    fn device_files_stay_inside_home() {
        let (_dir, home, root) = home();
        let inside = home.root.join("notes.txt");
        fs::write(&inside, "hello").unwrap();
        fs::write(root.join("secret.txt"), "no").unwrap();
        assert_eq!(home.canonical(inside.to_str().unwrap()).unwrap(), inside.to_str().unwrap());
        assert!(home.canonical(home.root.to_str().unwrap()).is_ok());
        for bad in [
            root.join("secret.txt"),
            home.root.join("../secret.txt"),
            PathBuf::from("/etc/passwd"),
            PathBuf::from("relative.txt"),
        ] {
            assert!(home.file(bad.to_str().unwrap(), true).is_err(), "{bad:?}");
            assert!(home.open(bad.to_str().unwrap()).is_err(), "{bad:?}");
        }
        assert!(home.create(root.join("new.txt").to_str().unwrap()).is_err());
        assert!(!root.join("new.txt").exists());
        assert_eq!(home.info(inside.to_str().unwrap()).unwrap(), "file");
        assert_eq!(home.info(home.root.to_str().unwrap()).unwrap(), "directory");
        assert_eq!(home.info(home.root.join("missing").to_str().unwrap()).unwrap(), "");
    }

    #[test]
    fn links_out_of_home_are_refused_but_can_be_removed() {
        let (_dir, home, root) = home();
        fs::write(root.join("secret.txt"), "no").unwrap();
        fs::create_dir(root.join("outside")).unwrap();
        let link = home.root.join("link.txt");
        symlink(root.join("secret.txt"), &link).unwrap();
        symlink(root.join("outside"), home.root.join("out")).unwrap();
        fs::write(home.root.join("plain.txt"), "ok").unwrap();
        assert!(home.open(link.to_str().unwrap()).is_err());
        assert!(home.list(home.root.join("out").to_str().unwrap()).is_err());
        assert!(home.create(home.root.join("out/new.txt").to_str().unwrap()).is_err());
        let listing = home.list(home.root.to_str().unwrap()).unwrap();
        assert_eq!(listing.entries, vec![Entry { name: "plain.txt".into(), directory: false }]);
        assert!(!listing.truncated);
        // Deleting the link removes the link only.
        assert!(home.delete(link.to_str().unwrap()).unwrap());
        assert!(root.join("secret.txt").exists());
    }

    #[test]
    fn create_move_and_delete_never_replace() {
        let (_dir, home, _root) = home();
        let a = home.root.join("a.txt");
        let b = home.root.join("b.txt");
        home.create(a.to_str().unwrap()).unwrap().write_all(b"a").unwrap();
        assert_eq!(fs::metadata(&a).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(home.create(a.to_str().unwrap()).is_err());
        fs::write(&b, "b").unwrap();
        assert!(home.rename(a.to_str().unwrap(), b.to_str().unwrap()).is_err());
        assert_eq!(fs::read_to_string(&b).unwrap(), "b");
        fs::remove_file(&b).unwrap();
        assert!(home.rename(a.to_str().unwrap(), b.to_str().unwrap()).unwrap());
        assert!(!a.exists());
        assert_eq!(fs::read_to_string(&b).unwrap(), "a");
        assert!(home.delete(b.to_str().unwrap()).unwrap());
        assert!(!b.exists());
        assert!(home.delete(home.root.to_str().unwrap()).is_err(), "never the home folder");
    }

    #[test]
    fn the_android_move_never_replaces_either() {
        let (_dir, home, _root) = home();
        let (a, b) = (home.root.join("a.txt"), home.root.join("b.txt"));
        fs::write(&a, "a").unwrap();
        fs::write(&b, "b").unwrap();
        assert!(rename_no_replace(&a, &b).is_err());
        assert_eq!(fs::read_to_string(&b).unwrap(), "b");
        fs::remove_file(&b).unwrap();
        rename_no_replace(&a, &b).unwrap();
        assert!(!a.exists());
        assert_eq!(fs::read_to_string(&b).unwrap(), "a");
    }

    #[test]
    fn resolve_matches_python_for_missing_parts() {
        assert_eq!(resolve(Path::new("/tmp/../tmp/./x/y/..")).unwrap(), fs::canonicalize("/tmp").unwrap().join("x"));
    }
}
