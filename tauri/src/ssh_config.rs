//! Read-only OpenSSH config reader for desktop (Linux and Windows).
//! Reads ~/.ssh/config (or a chosen file), resolves `Include` globs recursively with cycle and
//! size limits, and collects referenced `IdentityFile` paths into an allowlist so the page can
//! import keys without ever copying key files elsewhere on disk.
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

const MAX_CONFIG_FILES: usize = 32;
const MAX_CONFIG_BYTES: u64 = 256 * 1024;
const MAX_KEY_BYTES: u64 = 64 * 1024;
const MAX_INCLUDE_DEPTH: usize = 10;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigFile {
    pub path: String,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyFileInfo {
    pub path: String,
    pub name: String,
    pub exists: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigBundle {
    pub found: bool,
    pub external: bool,
    pub root_path: String,
    pub files: Vec<SshConfigFile>,
    pub includes: HashMap<String, Vec<String>>,
    pub key_files: HashMap<String, KeyFileInfo>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadKeyFile {
    pub pem: String,
    pub name: String,
    pub algorithm: String,
    pub encrypted: bool,
    pub public_key: String,
    pub fingerprint: String,
}

/// Home folder for resolving `~/.ssh/config` and `~` in `Include` / `IdentityFile`.
/// Under e2e builds with `HOPLINE_E2E_HOME` set, stays inside the sandbox.
pub fn user_home() -> Option<PathBuf> {
    #[cfg(feature = "e2e")]
    if let Some(dir) = std::env::var_os("HOPLINE_E2E_HOME") {
        if !dir.is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

pub fn default_config_path() -> Option<PathBuf> {
    user_home().map(|home| home.join(".ssh").join("config"))
}

fn read_limited_text(path: &Path, limit: u64) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|_| format!("Could not read {}.", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a regular file.", path.display()));
    }
    if meta.len() > limit {
        return Err(format!("{} is too large to import.", path.display()));
    }
    let mut file = File::open(path).map_err(|_| format!("Could not open {}.", path.display()))?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.by_ref()
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| format!("Could not read {}.", path.display()))?;
    if bytes.len() as u64 > limit {
        return Err(format!("{} is too large to import.", path.display()));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn expand_tilde(raw: &str, home: Option<&Path>) -> PathBuf {
    if raw == "~" {
        if let Some(h) = home {
            return h.to_path_buf();
        }
    } else if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        if let Some(h) = home {
            return h.join(rest);
        }
    }
    PathBuf::from(raw)
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0, 0);
    let (mut star, mut backtrack) = (None, 0);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            pi += 1;
            backtrack = ti;
        } else if let Some(s) = star {
            pi = s + 1;
            backtrack += 1;
            ti = backtrack;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Expands an OpenSSH `Include` pattern relative to `base_dir` (normally `~/.ssh`), returning
/// sorted regular files matching `*`/`?` segments.
pub fn expand_glob(base_dir: &Path, raw: &str, home: Option<&Path>) -> Vec<PathBuf> {
    let expanded = expand_tilde(raw, home);
    let full = if expanded.is_absolute() {
        expanded
    } else {
        base_dir.join(expanded)
    };
    let mut current = vec![PathBuf::new()];
    for comp in full.components() {
        match comp {
            Component::Prefix(p) => {
                for item in &mut current {
                    item.push(p.as_os_str());
                }
            }
            Component::RootDir => {
                for item in &mut current {
                    item.push(comp.as_os_str());
                }
            }
            Component::CurDir => {}
            Component::ParentDir => {
                for item in &mut current {
                    item.push("..");
                }
            }
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                let mut next = Vec::new();
                if s.contains('*') || s.contains('?') {
                    for dir in &current {
                        let Ok(entries) = fs::read_dir(dir) else { continue };
                        let mut names: Vec<String> = entries
                            .filter_map(|e| e.ok())
                            .filter_map(|e| e.file_name().into_string().ok())
                            .filter(|name| !name.starts_with('.') || s.starts_with('.'))
                            .filter(|name| glob_match(&s, name))
                            .collect();
                        names.sort();
                        for name in names {
                            next.push(dir.join(name));
                            if next.len() >= MAX_CONFIG_FILES * 2 {
                                break;
                            }
                        }
                    }
                } else {
                    for dir in &current {
                        let candidate = dir.join(seg);
                        if candidate.exists() {
                            next.push(candidate);
                        }
                    }
                }
                current = next;
                if current.is_empty() {
                    break;
                }
            }
        }
    }
    let mut out: Vec<PathBuf> = current
        .into_iter()
        .filter(|p| fs::metadata(p).map(|m| m.is_file()).unwrap_or(false))
        .collect();
    out.sort();
    out.dedup();
    out
}

/// Lightweight token scan for `Include` and `IdentityFile` directives so Rust can resolve files
/// and build the key-file allowlist while the JS parser handles full OpenSSH semantics.
fn scan_directives(text: &str) -> (Vec<String>, Vec<String>) {
    let mut includes = Vec::new();
    let mut keys = Vec::new();
    for raw_line in text.lines() {
        let tokens = tokenize_line(raw_line);
        if tokens.len() < 2 {
            continue;
        }
        let keyword = tokens[0].to_ascii_lowercase();
        if keyword == "include" {
            for pat in &tokens[1..] {
                includes.push(pat.clone());
            }
        } else if keyword == "identityfile" {
            keys.push(tokens[1].clone());
        }
    }
    (includes, keys)
}

fn tokenize_line(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    let mut seen_key = false;
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                in_quotes = false;
            } else {
                cur.push(c);
            }
            continue;
        }
        if c == '#' && cur.is_empty() {
            break;
        }
        if c == '"' {
            in_quotes = true;
            continue;
        }
        if c.is_whitespace() || (c == '=' && (!seen_key || (out.len() == 1 && cur.is_empty()))) {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
                seen_key = true;
            }
            continue;
        }
        cur.push(c);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn is_lexically_confined_relative(raw: &str, block_dot_dirs: bool) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        return false;
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return false;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    for comp in Path::new(trimmed).components() {
        match comp {
            std::path::Component::Prefix(_)
            | std::path::Component::RootDir
            | std::path::Component::ParentDir => return false,
            _ => {}
        }
    }
    let segments: Vec<&str> = trimmed.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return false;
    }
    for (idx, seg) in segments.iter().enumerate() {
        if *seg == ".." {
            return false;
        }
        // Block .ssh everywhere when confined, and block any dot-directory under $HOME.
        if seg.eq_ignore_ascii_case(".ssh") {
            return false;
        }
        if block_dot_dirs && seg.starts_with('.') && *seg != "." && idx < segments.len().saturating_sub(1) {
            return false;
        }
        if block_dot_dirs && seg.starts_with('.') && *seg != "." {
            return false;
        }
    }
    true
}

fn is_canonical_confined(
    canon: &Path,
    confined: &Path,
    canon_home: Option<&Path>,
    canon_dot_ssh: Option<&Path>,
) -> bool {
    if !canon.starts_with(confined) {
        return false;
    }
    if let Some(dot_ssh) = canon_dot_ssh {
        if canon.starts_with(dot_ssh) {
            return false;
        }
    }
    if canon_home.map(|h| h == confined).unwrap_or(false) {
        if let Ok(rel) = canon.strip_prefix(confined) {
            for comp in rel.components() {
                if let std::path::Component::Normal(part) = comp {
                    let s = part.to_string_lossy();
                    if s.starts_with('.') {
                        return false;
                    }
                }
            }
        }
    }
    true
}

/// Reads an OpenSSH config file plus its recursive `Include`s, returning the bundle and the set
/// of canonicalized `IdentityFile` paths allowed for `ssh_config_read_key`.
/// When `confine_to` is `Some(dir)` (importing an external chosen config file), `Include` and
/// `IdentityFile` paths are checked lexically before any filesystem call, resolved paths outside
/// `dir` (or inside `~/.ssh` / dot-directories under `$HOME`) are omitted, and canonicalize
/// failure on `dir` fails closed.
pub fn load_bundle(
    root: &Path,
    home: Option<&Path>,
    confine_to: Option<&Path>,
) -> Result<(SshConfigBundle, HashSet<PathBuf>), String> {
    let external = confine_to.is_some();
    let root_str = root.to_string_lossy().into_owned();
    if !root.exists() {
        return Ok((
            SshConfigBundle {
                found: false,
                external,
                root_path: root_str,
                files: Vec::new(),
                includes: HashMap::new(),
                key_files: HashMap::new(),
            },
            HashSet::new(),
        ));
    }
    let confine_root = match confine_to {
        Some(dir) => Some(
            fs::canonicalize(dir)
                .map_err(|_| "Could not resolve the chosen SSH config folder.".to_string())?,
        ),
        None => None,
    };
    let canon_home = home.and_then(|h| fs::canonicalize(h).ok());
    let canon_dot_ssh = canon_home.as_ref().map(|h| h.join(".ssh"));
    let ssh_base = if let Some(ref confined) = confine_root {
        confined.clone()
    } else {
        home.map(|h| h.join(".ssh"))
            .or_else(|| root.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("."))
    };
    let mut files = Vec::new();
    let mut includes_map: HashMap<String, Vec<String>> = HashMap::new();
    let mut key_files: HashMap<String, KeyFileInfo> = HashMap::new();
    let mut allowed_keys = HashSet::new();
    let mut visited = HashSet::new();

    #[allow(clippy::too_many_arguments)]
    fn visit(
        path: &Path,
        depth: usize,
        ssh_base: &Path,
        home: Option<&Path>,
        confine_root: Option<&Path>,
        canon_home: Option<&Path>,
        canon_dot_ssh: Option<&Path>,
        visited: &mut HashSet<PathBuf>,
        files: &mut Vec<SshConfigFile>,
        includes_map: &mut HashMap<String, Vec<String>>,
        key_files: &mut HashMap<String, KeyFileInfo>,
        allowed_keys: &mut HashSet<PathBuf>,
    ) -> Result<(), String> {
        if depth > MAX_INCLUDE_DEPTH || files.len() >= MAX_CONFIG_FILES {
            return Ok(());
        }
        let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if let Some(confined) = confine_root {
            if !is_canonical_confined(&canon, confined, canon_home, canon_dot_ssh) {
                return Ok(());
            }
        }
        if !visited.insert(canon.clone()) {
            return Ok(());
        }
        let text = read_limited_text(path, MAX_CONFIG_BYTES)?;
        let path_key = path.to_string_lossy().into_owned();
        let (inc_patterns, id_paths) = scan_directives(&text);
        files.push(SshConfigFile {
            path: path_key.clone(),
            text,
        });

        let parent_dir = path.parent().unwrap_or(ssh_base);
        let is_home_root = confine_root
            .zip(canon_home)
            .map(|(c, h)| c == h)
            .unwrap_or(false);
        for raw_key in id_paths {
            if key_files.contains_key(&raw_key) {
                continue;
            }
            if let Some(confined) = confine_root {
                if !is_lexically_confined_relative(&raw_key, is_home_root) {
                    continue;
                }
                let resolved = parent_dir.join(&raw_key);
                let exists = fs::metadata(&resolved).map(|m| m.is_file()).unwrap_or(false);
                if !exists {
                    continue;
                }
                let Ok(canonical) = fs::canonicalize(&resolved) else {
                    continue;
                };
                if !is_canonical_confined(&canonical, confined, canon_home, canon_dot_ssh) {
                    continue;
                }
                let name = canonical
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| raw_key.clone());
                allowed_keys.insert(canonical.clone());
                key_files.insert(
                    raw_key,
                    KeyFileInfo {
                        path: canonical.to_string_lossy().into_owned(),
                        name,
                        exists: true,
                    },
                );
                continue;
            }
            let expanded = expand_tilde(&raw_key, home);
            let resolved = if expanded.is_absolute() {
                expanded
            } else {
                let in_ssh = ssh_base.join(&expanded);
                if in_ssh.exists() { in_ssh } else { parent_dir.join(&expanded) }
            };
            let exists = fs::metadata(&resolved).map(|m| m.is_file()).unwrap_or(false);
            let canonical = if exists {
                fs::canonicalize(&resolved).unwrap_or(resolved.clone())
            } else {
                resolved
            };
            let name = canonical
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| raw_key.clone());
            if exists {
                allowed_keys.insert(canonical.clone());
            }
            key_files.insert(
                raw_key,
                KeyFileInfo {
                    path: canonical.to_string_lossy().into_owned(),
                    name,
                    exists,
                },
            );
        }

        for pat in inc_patterns {
            if let Some(confined) = confine_root {
                if !is_lexically_confined_relative(&pat, is_home_root) {
                    includes_map.insert(format!("{path_key}::{pat}"), Vec::new());
                    continue;
                }
                let mut matched = expand_glob(parent_dir, &pat, None);
                matched.retain(|p| {
                    fs::canonicalize(p)
                        .map(|c| is_canonical_confined(&c, confined, canon_home, canon_dot_ssh))
                        .unwrap_or(false)
                });
                let list: Vec<String> = matched.iter().map(|p| p.to_string_lossy().into_owned()).collect();
                includes_map.insert(format!("{path_key}::{pat}"), list);
                for child in matched {
                    let _ = visit(
                        &child,
                        depth + 1,
                        ssh_base,
                        home,
                        confine_root,
                        canon_home,
                        canon_dot_ssh,
                        visited,
                        files,
                        includes_map,
                        key_files,
                        allowed_keys,
                    );
                }
                continue;
            }
            // OpenSSH resolves relative Include paths against ~/.ssh.
            let mut matched = expand_glob(parent_dir, &pat, home);
            if matched.is_empty() && parent_dir != ssh_base {
                matched = expand_glob(ssh_base, &pat, home);
            }
            let list: Vec<String> = matched.iter().map(|p| p.to_string_lossy().into_owned()).collect();
            includes_map.insert(format!("{path_key}::{pat}"), list);
            for child in matched {
                let _ = visit(
                    &child,
                    depth + 1,
                    ssh_base,
                    home,
                    confine_root,
                    canon_home,
                    canon_dot_ssh,
                    visited,
                    files,
                    includes_map,
                    key_files,
                    allowed_keys,
                );
            }
        }
        Ok(())
    }

    visit(
        root,
        0,
        &ssh_base,
        home,
        confine_root.as_deref(),
        canon_home.as_deref(),
        canon_dot_ssh.as_deref(),
        &mut visited,
        &mut files,
        &mut includes_map,
        &mut key_files,
        &mut allowed_keys,
    )?;

    Ok((
        SshConfigBundle {
            found: true,
            external,
            root_path: root_str,
            files,
            includes: includes_map,
            key_files,
        },
        allowed_keys,
    ))
}

/// Reads an allowlisted `IdentityFile` and validates it through `ssh::check_private_key`.
pub fn read_allowed_key(path: &str, allowed: &HashSet<PathBuf>) -> Result<ReadKeyFile, String> {
    let target = fs::canonicalize(path).map_err(|_| "That SSH key file could not be opened.".to_string())?;
    if !allowed.contains(&target) {
        return Err("Only key files referenced by the imported SSH config can be read.".into());
    }
    let pem = read_limited_text(&target, MAX_KEY_BYTES)?;
    let check = crate::ssh::check_private_key(&pem)?;
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "SSH key".into());
    Ok(ReadKeyFile {
        pem,
        name,
        algorithm: check.algorithm,
        encrypted: check.encrypted,
        public_key: check.public_key,
        fingerprint: check.fingerprint,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_config_with_include_glob_and_key_allowlist() {
        let dir = tempfile::tempdir().unwrap();
        let ssh = dir.path().join(".ssh");
        let conf_d = ssh.join("conf.d");
        fs::create_dir_all(&conf_d).unwrap();
        let key_path = ssh.join("id_homelab");
        let generated = crate::ssh::generate_ed25519_key("test").unwrap();
        fs::write(&key_path, &generated.private_key).unwrap();
        fs::write(conf_d.join("01-lab.conf"), "Host proxmox\n  HostName 10.0.0.2\n  IdentityFile ~/.ssh/id_homelab\n").unwrap();
        let root = ssh.join("config");
        fs::write(&root, "Include conf.d/*.conf\nHost *\n  User ops\n").unwrap();

        let (bundle, allowed) = load_bundle(&root, Some(dir.path()), None).unwrap();
        assert!(bundle.found);
        assert!(!bundle.external);
        assert_eq!(bundle.files.len(), 2);
        assert!(bundle.key_files.get("~/.ssh/id_homelab").unwrap().exists);
        let info = bundle.key_files.get("~/.ssh/id_homelab").unwrap();
        let loaded = read_allowed_key(&info.path, &allowed).unwrap();
        assert_eq!(loaded.name, "id_homelab");
        assert_eq!(loaded.fingerprint, generated.fingerprint);
        // Any non-referenced file is refused.
        assert!(read_allowed_key(&root.to_string_lossy(), &allowed).is_err());
    }

    #[test]
    fn external_config_confines_include_and_identity_file() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let ssh = home.join(".ssh");
        let dotdir = home.join(".gnupg");
        let downloads = dir.path().join("downloads");
        fs::create_dir_all(&ssh).unwrap();
        fs::create_dir_all(&dotdir).unwrap();
        fs::create_dir_all(&downloads).unwrap();

        let generated = crate::ssh::generate_ed25519_key("test").unwrap();
        let home_key = ssh.join("id_ed25519");
        fs::write(&home_key, &generated.private_key).unwrap();
        fs::write(ssh.join("secret.conf"), "Host secret\n  HostName 192.0.2.9\n").unwrap();
        fs::write(dotdir.join("leak.conf"), "Host leak\n  HostName 192.0.2.8\n").unwrap();

        let local_key = downloads.join("local_key");
        fs::write(&local_key, &generated.private_key).unwrap();
        fs::write(downloads.join("sub.conf"), "Host inside\n  HostName 10.0.0.5\n").unwrap();

        let ext = downloads.join("shared.conf");
        fs::write(
            &ext,
            "Include sub.conf\nInclude ~/.ssh/secret.conf\nInclude ../home/.ssh/secret.conf\nInclude \\\\attacker.example\\share\\*.conf\nHost victim\n  HostName 10.0.0.1\n  IdentityFile ~/.ssh/id_ed25519\n  IdentityFile \\\\attacker.example\\share\\key\n  IdentityFile /etc/passwd\nHost local\n  HostName 10.0.0.2\n  IdentityFile local_key\n",
        )
        .unwrap();

        let (bundle, allowed) = load_bundle(&ext, Some(&home), Some(&downloads)).unwrap();
        assert!(bundle.found);
        assert!(bundle.external);
        // Only shared.conf and sub.conf (both inside downloads) are loaded; secret.conf is blocked.
        assert_eq!(bundle.files.len(), 2);
        assert!(!bundle.files.iter().any(|f| f.path.contains("secret.conf")));
        // Out-of-scope IdentityFile paths are omitted from preview and NOT in allowed_keys.
        assert!(!bundle.key_files.contains_key("~/.ssh/id_ed25519"));
        assert!(!bundle.key_files.contains_key("\\\\attacker.example\\share\\key"));
        assert!(!bundle.key_files.contains_key("/etc/passwd"));
        assert!(read_allowed_key(&home_key.to_string_lossy(), &allowed).is_err());
        // Local key inside downloads IS allowed.
        let local_info = bundle.key_files.get("local_key").unwrap();
        assert!(local_info.exists);
        assert!(read_allowed_key(&local_info.path, &allowed).is_ok());

        // Choosing a config file directly in $HOME must still block .ssh and dot-directories.
        let home_conf = home.join("team.conf");
        fs::write(
            &home_conf,
            "Include .ssh/secret.conf\nInclude .gnupg/leak.conf\nHost home_victim\n  HostName 10.0.0.3\n  IdentityFile .ssh/id_ed25519\n",
        )
        .unwrap();
        let (home_bundle, home_allowed) = load_bundle(&home_conf, Some(&home), Some(&home)).unwrap();
        assert_eq!(home_bundle.files.len(), 1);
        assert!(home_bundle.key_files.is_empty());
        assert!(home_allowed.is_empty());

        // Fail closed when canonicalize(confine_to) errors.
        let missing_dir = dir.path().join("does-not-exist");
        assert!(load_bundle(&ext, Some(&home), Some(&missing_dir)).is_err());
    }
}
