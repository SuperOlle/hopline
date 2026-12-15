//! The SSH core against real OpenSSH servers: throwaway sshd instances on loopback addresses,
//! with keys made by ssh-keygen in temporary folders. Each test skips when sshd is missing or
//! loopback sockets are blocked.
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::*;

/// Linux OpenSSH. Windows runs these tests' SSH paths in its end-to-end test instead (the
/// Win32 OpenSSH server needs a service and an administrator), so they skip there.
fn sshd_binary() -> Option<PathBuf> {
    let found = if cfg!(unix) { ["/usr/sbin/sshd", "/usr/bin/sshd"].iter().map(PathBuf::from).find(|path| path.exists()) } else { None };
    if found.is_none() {
        eprintln!("skipped: OpenSSH sshd is not installed");
    }
    found.filter(|_| std::net::TcpListener::bind("127.0.0.1:0").is_ok())
}

/// The key exchange Hopline should get from the test server: the hybrid post-quantum
/// mlkem768x25519-sha256 from OpenSSH 9.9 on (Hopline's first choice), else curve25519-sha256
/// (Ubuntu 24.04 CI runners ship OpenSSH 9.6).
fn expected_kex() -> &'static str {
    let output = Command::new("ssh").arg("-V").output().map(|o| String::from_utf8_lossy(&o.stderr).to_string()).unwrap_or_default();
    kex_for_openssh(&output)
}

fn kex_for_openssh(version: &str) -> &'static str {
    let numbers: Vec<u32> = version
        .split("OpenSSH_")
        .nth(1)
        .unwrap_or("")
        .split(|c: char| !c.is_ascii_digit())
        .take(2)
        .filter_map(|part| part.parse().ok())
        .collect();
    match numbers.as_slice() {
        [major, minor] if (*major, *minor) >= (9, 9) => "mlkem768x25519-sha256",
        [_, _] => "curve25519-sha256",
        // Unknown version: expect Hopline's first choice, so a surprise shows up as a failure.
        _ => "mlkem768x25519-sha256",
    }
}

#[test]
fn expected_kex_follows_the_openssh_version() {
    assert_eq!(kex_for_openssh("OpenSSH_9.6p1 Ubuntu-3ubuntu13.5, OpenSSL 3.0.13"), "curve25519-sha256");
    assert_eq!(kex_for_openssh("OpenSSH_9.9p1, OpenSSL 3.4.0"), "mlkem768x25519-sha256");
    assert_eq!(kex_for_openssh("OpenSSH_10.2p1, OpenSSL 3.6.0"), "mlkem768x25519-sha256");
    assert_eq!(kex_for_openssh(""), "mlkem768x25519-sha256");
}

fn user() -> String {
    std::env::var("USER").ok().filter(|user| !user.is_empty()).unwrap_or_else(|| {
        String::from_utf8(Command::new("id").arg("-un").output().unwrap().stdout).unwrap().trim().to_string()
    })
}

fn keygen(directory: &Path, name: &str, kind: &str, bits: Option<&str>, passphrase: &str) -> PathBuf {
    let file = directory.join(name);
    let mut command = Command::new("ssh-keygen");
    command.args(["-q", "-t", kind]);
    if let Some(bits) = bits {
        command.args(["-b", bits]);
    }
    let status = command.args(["-N", passphrase, "-C", "", "-f"]).arg(&file).status().unwrap();
    assert!(status.success(), "ssh-keygen {kind}");
    file
}

fn fingerprint(public_key: &Path) -> String {
    let output = Command::new("ssh-keygen").arg("-lf").arg(public_key).output().unwrap();
    String::from_utf8(output.stdout).unwrap().split_whitespace().nth(1).unwrap().to_string()
}

fn free_port(host: &str) -> u16 {
    std::net::TcpListener::bind((host, 0)).unwrap().local_addr().unwrap().port()
}

struct Sshd {
    child: Child,
    host: String,
    port: u16,
    fingerprint: String,
    log: PathBuf,
    _directory: tempfile::TempDir,
}

impl Drop for Sshd {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Sshd {
    fn start(binary: &Path, host: &str, keys: &[&Path], extra: &[String]) -> Sshd {
        let directory = tempfile::tempdir().unwrap();
        let host_key = keygen(directory.path(), "host", "ed25519", None, "");
        let authorized = directory.path().join("authorized_keys");
        let mut lines = String::new();
        for key in keys {
            lines.push_str(&std::fs::read_to_string(key.with_extension("pub")).unwrap_or_else(|_| {
                std::fs::read_to_string(format!("{}.pub", key.display())).unwrap()
            }));
        }
        std::fs::write(&authorized, lines).unwrap();
        let port = free_port(host);
        let log = directory.path().join("sshd.log");
        let mut config = vec![
            format!("ListenAddress {host}"),
            format!("Port {port}"),
            format!("HostKey {}", host_key.display()),
            format!("AuthorizedKeysFile {}", authorized.display()),
            format!("PidFile {}", directory.path().join("sshd.pid").display()),
            "StrictModes no".into(),
            "PasswordAuthentication no".into(),
            "KbdInteractiveAuthentication no".into(),
            "PermitRootLogin prohibit-password".into(),
            "Subsystem sftp internal-sftp".into(),
            "RekeyLimit 32K".into(),
        ];
        if !extra.iter().any(|line| line.starts_with("LogLevel")) {
            config.push("LogLevel ERROR".into());
        }
        config.extend(extra.iter().cloned());
        let config_file = directory.path().join("sshd_config");
        std::fs::write(&config_file, config.join("\n") + "\n").unwrap();
        let child = Command::new(binary)
            .args(["-D", "-f"])
            .arg(&config_file)
            .arg("-E")
            .arg(&log)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut sshd = Sshd {
            child,
            host: host.into(),
            port,
            fingerprint: fingerprint(&PathBuf::from(format!("{}.pub", host_key.display()))),
            log,
            _directory: directory,
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if std::net::TcpStream::connect((host, port)).is_ok() {
                return sshd;
            }
            if let Ok(Some(status)) = sshd.child.try_wait() {
                panic!("sshd exited ({status}): {}", std::fs::read_to_string(&sshd.log).unwrap_or_default());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = sshd.child.kill();
        panic!("the test sshd did not start: {}", std::fs::read_to_string(&sshd.log).unwrap_or_default());
    }

    fn hop(&self, name: &str) -> Hop {
        Hop { name: name.into(), host: self.host.clone(), port: self.port, user: user(), trusted: None }
    }

    fn trusted_hop(&self, name: &str) -> Hop {
        let mut hop = self.hop(name);
        hop.trusted = Some(Trusted { fingerprint: self.fingerprint.clone(), algorithm: Some("ssh-ed25519".into()) });
        hop
    }
}

/// Answers the core's questions like a person would, and records them.
#[derive(Clone, Default)]
struct Script {
    /// Private key per hop name (the same key for every hop when only "*" is given).
    keys: Vec<(String, String)>,
    passphrase: Option<String>,
    refuse_host_keys: bool,
    asked: Arc<Mutex<Vec<Ask>>>,
}

impl Script {
    fn key(path: &Path) -> Script {
        Script { keys: vec![("*".into(), std::fs::read_to_string(path).unwrap())], ..Default::default() }
    }

    fn with(mut self, hop: &str, path: &Path) -> Script {
        self.keys.push((hop.into(), std::fs::read_to_string(path).unwrap()));
        self
    }

    fn asker(&self) -> Asker {
        let script = self.clone();
        Arc::new(move |ask: Ask| {
            let script = script.clone();
            Box::pin(async move {
                script.asked.lock().unwrap().push(ask.clone());
                match ask {
                    Ask::HostKey { .. } if script.refuse_host_keys => None,
                    Ask::HostKey { .. } => Some(Answer::default()),
                    Ask::Auth { name, methods, .. } => {
                        assert!(methods.contains(&"publickey".to_string()), "{methods:?}");
                        let key = script
                            .keys
                            .iter()
                            .rev()
                            .find(|(hop, _)| *hop == name || hop == "*")
                            .map(|(_, key)| Zeroizing::new(key.clone()));
                        Some(Answer { method: Some("publickey".into()), key, ..Default::default() })
                    }
                    Ask::Passphrase { .. } => {
                        Some(Answer { value: script.passphrase.clone().map(Zeroizing::new), ..Default::default() })
                    }
                    Ask::Prompt { .. } => None,
                }
            }) as AskFuture
        })
    }

    fn asked(&self) -> Vec<Ask> {
        self.asked.lock().unwrap().clone()
    }
}

fn ignore_close() -> Closed {
    Arc::new(|_| {})
}

fn core() -> Arc<SshCore> {
    Arc::new(SshCore::default())
}

/// Collects terminal output until `needle` shows up.
#[derive(Clone, Default)]
struct Screen(Arc<Mutex<(Vec<u8>, bool)>>);

impl Screen {
    fn sink(&self) -> channels::Sink {
        let screen = self.0.clone();
        Arc::new(move |data: Option<&[u8]>| {
            let mut screen = screen.lock().unwrap();
            match data {
                Some(data) => screen.0.extend_from_slice(data),
                None => screen.1 = true,
            }
            true
        })
    }

    async fn wait_for(&self, needle: &str) -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if String::from_utf8_lossy(&self.0.lock().unwrap().0).contains(needle) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        false
    }

    fn ended(&self) -> bool {
        self.0.lock().unwrap().1
    }
}

/// Established TCP connections to or from `port` on this machine (Linux /proc/net/tcp).
fn established(port: u16) -> usize {
    let port = format!(":{port:04X}");
    std::fs::read_to_string("/proc/net/tcp")
        .unwrap_or_default()
        .lines()
        .skip(1)
        .filter(|line| {
            let fields: Vec<_> = line.split_whitespace().collect();
            fields.len() > 3 && fields[3] == "01" && (fields[1].ends_with(&port) || fields[2].ends_with(&port))
        })
        .count()
}

/// Waits until `check` holds (closing is asynchronous on the server side).
async fn eventually(what: &str, check: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !check() {
        assert!(Instant::now() < deadline, "{what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn keys_of_every_type_authenticate_and_the_kex_is_post_quantum() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let ed25519 = keygen(keys.path(), "ed25519", "ed25519", None, "");
    let ecdsa = keygen(keys.path(), "ecdsa", "ecdsa", Some("256"), "");
    let rsa = keygen(keys.path(), "rsa", "rsa", Some("2048"), "");
    let rsa_passphrase = keygen(keys.path(), "rsa-pass", "rsa", Some("3072"), "rsa secret");
    let protected = keygen(keys.path(), "protected", "ed25519", None, "correct horse");
    let short = keygen(keys.path(), "short", "rsa", Some("1024"), "");
    let ecdsa384 = keygen(keys.path(), "ecdsa384", "ecdsa", Some("384"), "");
    let sshd = Sshd::start(
        &binary,
        "127.0.0.1",
        &[&ed25519, &ecdsa, &rsa, &rsa_passphrase, &protected, &short, &ecdsa384],
        &["LogLevel DEBUG3".into()],
    );
    let core = core();
    for (key, passphrase) in [(&ed25519, None), (&ecdsa, None), (&rsa, None), (&rsa_passphrase, Some("rsa secret")), (&protected, Some("correct horse"))] {
        let mut script = Script::key(key);
        script.passphrase = passphrase.map(str::to_string);
        let (id, hops) = core.connect(vec![sshd.hop("server")], script.asker(), ignore_close()).await.expect("connects");
        assert_eq!(hops.len(), 1);
        assert_eq!(hops[0].kex, expected_kex());
        assert_eq!(hops[0].host_key_algorithm, "ssh-ed25519");
        assert_eq!(hops[0].fingerprint, sshd.fingerprint);
        assert!(["aes256-gcm@openssh.com", "aes128-gcm@openssh.com", "chacha20-poly1305@openssh.com"].contains(&hops[0].cipher.as_str()));
        let asked = script.asked();
        assert!(matches!(&asked[0], Ask::HostKey { fingerprint, algorithm, hop: 1, hops: 1, .. } if *fingerprint == sshd.fingerprint && algorithm == "ssh-ed25519"));
        assert_eq!(asked.iter().filter(|ask| matches!(ask, Ask::Passphrase { .. })).count(), passphrase.is_some() as usize);
        core.close(id).await;
    }

    // A trusted key is not asked about again.
    let script = Script::key(&ed25519);
    let (id, _) = core.connect(vec![sshd.trusted_hop("server")], script.asker(), ignore_close()).await.unwrap();
    assert!(!script.asked().iter().any(|ask| matches!(ask, Ask::HostKey { .. })));
    core.close(id).await;

    let mut wrong = Script::key(&protected);
    wrong.passphrase = Some("wrong".into());
    let error = core.connect(vec![sshd.hop("server")], wrong.asker(), ignore_close()).await.unwrap_err();
    assert_eq!(error, "The private key passphrase is incorrect or the key is damaged.");
    let error = core.connect(vec![sshd.hop("server")], Script::key(&short).asker(), ignore_close()).await.unwrap_err();
    assert_eq!(error, "Use an RSA key of at least 2048 bits.");
    let error = core.connect(vec![sshd.hop("server")], Script::key(&ecdsa384).asker(), ignore_close()).await.unwrap_err();
    assert_eq!(error, "Use an Ed25519, ECDSA P-256 or RSA OpenSSH key.");
    let mut cancel = Script::key(&ed25519);
    cancel.refuse_host_keys = true;
    let error = core.connect(vec![sshd.hop("server")], cancel.asker(), ignore_close()).await.unwrap_err();
    assert_eq!(error, "SSH connection canceled.");
    assert_eq!(core.connection_count(), 0);

    // OpenSSH's own record of what was negotiated (LogLevel DEBUG3).
    let log = std::fs::read_to_string(&sshd.log).unwrap();
    let kex: Vec<&str> = log.lines().filter(|line| line.contains("kex: algorithm:") || line.contains("kex: host key algorithm:") || line.contains("cipher:")).take(4).collect();
    println!("sshd -ddd negotiation:\n{}", kex.join("\n"));
    assert!(log.contains(&format!("kex: algorithm: {}", expected_kex())), "{}", kex.join("\n"));
    assert!(log.contains("kex_choose_conf: will use strict KEX ordering") || log.contains("strict KEX"), "strict KEX in the sshd log");
    if let Ok(proof) = std::env::var("HOPLINE_KEX_PROOF") {
        let version = Command::new(&binary).arg("-V").output().map(|o| String::from_utf8_lossy(&o.stderr).trim().to_string()).unwrap_or_default();
        let strict: Vec<&str> = log.lines().filter(|line| line.contains("strict KEX")).take(1).collect();
        let mut file = std::fs::File::create(proof).unwrap();
        writeln!(file, "{version}\n{}\n{}", kex.join("\n"), strict.join("\n")).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_host_key_is_refused_before_authentication() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let sshd = Sshd::start(&binary, "127.0.0.1", &[&key], &[]);
    let mut hop = sshd.hop("server");
    hop.trusted = Some(Trusted { fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(), algorithm: Some("ssh-ed25519".into()) });
    let script = Script::key(&key);
    let error = core().connect(vec![hop], script.asker(), ignore_close()).await.unwrap_err();
    assert_eq!(error, "The host key has changed for 127.0.0.1. Confirm the change with your server administrator before reconnecting.");
    assert!(script.asked().is_empty(), "nothing asked, so no credential was offered");
}

#[tokio::test(flavor = "multi_thread")]
async fn terminal_exec_and_server_rekey_with_a_megabyte_of_output() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let sshd = Sshd::start(&binary, "127.0.0.1", &[&key], &[]);
    let core = core();
    let (id, _) = core.connect(vec![sshd.trusted_hop("server")], Script::key(&key).asker(), ignore_close()).await.unwrap();
    let (output, status) = core.exec(id, "head -c 1048576 /dev/zero | tr '\\000' x", Duration::from_secs(20)).await.unwrap();
    assert_eq!(output.len(), 1 << 20);
    assert!(output.iter().all(|byte| *byte == b'x'));
    assert_eq!(status, Some(0));
    let exchanges = core.connection(id).unwrap().key_exchanges();
    assert!(exchanges[0] > 3, "RekeyLimit 32K made the server rekey ({exchanges:?})");

    let screen = Screen::default();
    let shell = core.open_shell(id, 80, 24, screen.sink()).await.unwrap();
    core.shell_resize(shell, 120, 40).await.unwrap();
    core.shell_write(shell, b"stty size; printf '%s%s\\n' 'hopline-' 'shell'\n".to_vec()).await.unwrap();
    assert!(screen.wait_for("hopline-shell").await);
    assert!(screen.wait_for("40 120").await, "window-change reached the pty");
    core.shell_write(shell, b"head -c 300000 /dev/zero | tr '\\000' y; echo; echo done-$((6*7))\n".to_vec()).await.unwrap();
    assert!(screen.wait_for("done-42").await);
    core.shell_write(shell, b"exit\n".to_vec()).await.unwrap();
    eventually("the shell ended", || screen.ended()).await;
    assert!(core.shell_write(shell, b"x".to_vec()).await.is_err());
    let error = core.exec(id, "sleep 5", Duration::from_millis(200)).await.unwrap_err();
    assert_eq!(error, "The command did not finish in time.");
    core.close(id).await;
    assert!(core.connection(id).is_err());
}

// Uses Unix links, file modes and non-UTF-8 names; Windows runs SFTP in its end-to-end test.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn sftp_lists_uploads_without_overwriting_downloads_and_saves_text() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let sshd = Sshd::start(&binary, "127.0.0.1", &[&key], &[]);
    let files = tempfile::tempdir().unwrap();
    let folder = files.path().to_str().unwrap().to_string();
    let core = core();
    let (id, _) = core.connect(vec![sshd.trusted_hop("server")], Script::key(&key).asker(), ignore_close()).await.unwrap();
    let sftp = core.sftp_open(id).await.unwrap();
    let remote = format!("{folder}/remote.txt");
    let temporary = format!("{remote}.upload");

    // Upload 1.5 MiB in parts, then refuse to replace it.
    let content: Vec<u8> = (0..(3 << 19)).map(|index: u32| (index * 7 % 251) as u8).collect();
    let upload = core.sftp_upload_open(sftp, &temporary).await.unwrap();
    for part in content.chunks(1 << 20) {
        core.sftp_write(upload, part.to_vec()).await.unwrap();
    }
    core.sftp_upload_finish(upload, &remote).await.unwrap();
    assert_eq!(std::fs::read(&remote).unwrap(), content);
    let again = core.sftp_upload_open(sftp, &temporary).await.unwrap();
    core.sftp_write(again, b"other".to_vec()).await.unwrap();
    assert!(core.sftp_upload_finish(again, &remote).await.is_err());
    assert!(!Path::new(&temporary).exists(), "the temporary file was removed");
    assert_eq!(std::fs::read(&remote).unwrap(), content);
    let abandoned = core.sftp_upload_open(sftp, &temporary).await.unwrap();
    core.sftp_file_close(abandoned).await;
    assert!(!Path::new(&temporary).exists());

    std::fs::create_dir(files.path().join("folder")).unwrap();
    std::os::unix::fs::symlink(&remote, files.path().join("link")).unwrap();
    let invalid = files.path().join(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(b"bad\xffname"));
    std::fs::write(&invalid, b"").unwrap();
    let listing = core.sftp_list(sftp, &folder).await.unwrap();
    assert_eq!(listing.path, std::fs::canonicalize(&folder).unwrap().to_str().unwrap());
    assert!(!listing.truncated);
    let names: Vec<_> = listing.entries.iter().map(|entry| (entry.name.as_str(), entry.directory, entry.link)).collect();
    assert!(names.contains(&("remote.txt", false, false)));
    assert!(names.contains(&("folder", true, false)));
    assert!(names.contains(&("link", false, true)));
    assert!(names.iter().all(|(name, ..)| *name != "." && *name != ".." && !name.starts_with("bad")), "{names:?}");
    assert_eq!(core.sftp_list(sftp, &format!("{folder}/missing")).await.unwrap_err(), "File or folder not found.");

    let download = core.sftp_download_open(sftp, &remote).await.unwrap();
    let mut received = Vec::new();
    loop {
        let part = core.sftp_read(download).await.unwrap();
        if part.is_empty() {
            break;
        }
        assert!(part.len() <= 256 * 1024);
        received.extend_from_slice(&part);
    }
    core.sftp_file_close(download).await;
    assert_eq!(received, content);
    assert_eq!(core.sftp_download_open(sftp, &folder).await.unwrap_err(), "Select a regular file to download.");

    let text = format!("{folder}/notes.txt");
    let original = "line\n".repeat(20_000).into_bytes();
    std::fs::write(&text, &original).unwrap();
    std::fs::set_permissions(&text, std::os::unix::fs::PermissionsExt::from_mode(0o640)).unwrap();
    let snapshot = core.sftp_read_text(sftp, &text).await.unwrap();
    assert_eq!(snapshot, original);
    let mut updated = original.clone();
    updated[50_000..50_004].copy_from_slice(b"LINE");
    updated.truncate(70_000);
    core.sftp_save_text(sftp, &text, &snapshot, &updated).await.unwrap();
    assert_eq!(std::fs::read(&text).unwrap(), updated);
    let mode = std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&text).unwrap().permissions());
    assert_eq!(mode & 0o777, 0o640, "saving kept the permissions");
    let error = core.sftp_save_text(sftp, &text, &snapshot, b"stale").await.unwrap_err();
    assert_eq!(error, "This file changed on the server. Copy your edits before reopening the file.");
    std::fs::write(&text, vec![b'z'; (1 << 20) + 1]).unwrap();
    assert_eq!(core.sftp_read_text(sftp, &text).await.unwrap_err(), "The text editor supports files up to 1 MiB.");
    assert_eq!(core.sftp_read_text(sftp, &folder).await.unwrap_err(), "Choose a regular file to edit.");
    core.close(id).await;
    assert!(core.sftp_list(sftp, &folder).await.is_err());
}

/// Three jump hosts and a target on separate loopback addresses. Each server may only open
/// tunnels to the next one, so the target is reachable only from the last jump host.
fn chain(binary: &Path, key: &Path) -> Vec<Sshd> {
    let target = Sshd::start(binary, "127.0.0.5", &[key], &[]);
    let third = Sshd::start(binary, "127.0.0.4", &[key], &[
        "AllowTcpForwarding local".into(),
        format!("PermitOpen {}:{}", target.host, target.port),
    ]);
    let second = Sshd::start(binary, "127.0.0.3", &[key], &[
        "AllowTcpForwarding local".into(),
        format!("PermitOpen {}:{}", third.host, third.port),
    ]);
    let first = Sshd::start(binary, "127.0.0.2", &[key], &[
        "AllowTcpForwarding local".into(),
        format!("PermitOpen {}:{}", second.host, second.port),
    ]);
    vec![first, second, third, target]
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jump_chain_of_three_verifies_and_authenticates_every_hop() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let other = keygen(keys.path(), "other", "ecdsa", Some("256"), "");
    let servers = chain(&binary, &key);
    let names = ["bastion", "proxmox", "inner", "target"];
    let hops: Vec<Hop> = servers.iter().zip(names).map(|(sshd, name)| sshd.hop(name)).collect();
    let script = Script::key(&key);
    let core = core();
    let (id, infos) = core.connect(hops.clone(), script.asker(), ignore_close()).await.unwrap();
    assert_eq!(infos.iter().map(|info| info.fingerprint.as_str()).collect::<Vec<_>>(), servers.iter().map(|s| s.fingerprint.as_str()).collect::<Vec<_>>());
    assert!(infos.iter().all(|info| info.kex == expected_kex()));
    let asked = script.asked();
    let order: Vec<String> = asked
        .iter()
        .map(|ask| match ask {
            Ask::HostKey { hop, hops, .. } => format!("key {hop}/{hops}"),
            Ask::Auth { hop, hops, .. } => format!("auth {hop}/{hops}"),
            _ => "other".into(),
        })
        .collect();
    assert_eq!(order, ["key 1/4", "auth 1/4", "key 2/4", "auth 2/4", "key 3/4", "auth 3/4", "key 4/4", "auth 4/4"]);
    let (output, _) = core.exec(id, "printf through-the-chain", Duration::from_secs(10)).await.unwrap();
    assert_eq!(output, b"through-the-chain");
    core.close(id).await;

    // Skipping the third jump host: the second may not reach the target.
    let skipping = vec![hops[0].clone(), hops[1].clone(), hops[3].clone()];
    let error = core.connect(skipping, Script::key(&key).asker(), ignore_close()).await.unwrap_err();
    assert!(error.starts_with(&format!("Hop 2 of 3: proxmox could not reach 127.0.0.5:{}. ", servers[3].port)), "{error}");
    // A wrong key on the third hop names that hop.
    let script = Script::key(&key).with("inner", &other);
    let error = core.connect(hops.clone(), script.asker(), ignore_close()).await.unwrap_err();
    assert!(error.starts_with("Hop 3 of 4: inner: "), "{error}");
    // A changed key on hop 2 stops there, before authenticating to it.
    let mut changed = hops.clone();
    changed[1].trusted = Some(Trusted { fingerprint: servers[0].fingerprint.clone(), algorithm: None });
    let script = Script::key(&key);
    let error = core.connect(changed, script.asker(), ignore_close()).await.unwrap_err();
    assert!(error.starts_with("Hop 2 of 4: proxmox: The host key has changed for 127.0.0.3."), "{error}");
    assert!(!script.asked().iter().any(|ask| matches!(ask, Ask::Auth { hop: 2, .. })));
    let too_long = vec![hops[0].clone(); 6];
    assert!(core.connect(too_long, Script::key(&key).asker(), ignore_close()).await.is_err());
    assert_eq!(core.connection_count(), 0);
    for sshd in &servers {
        eventually("no connection left open to a hop", || established(sshd.port) == 0).await;
    }
}

/// Answers every HTTP request with a fixed page.
async fn http_server(host: &str) -> u16 {
    let listener = tokio::net::TcpListener::bind((host, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                while !request.ends_with(b"\r\n\r\n") {
                    match socket.read(&mut buffer).await {
                        Ok(0) | Err(_) => return,
                        Ok(read) => request.extend_from_slice(&buffer[..read]),
                    }
                }
                let body = "x".repeat(100_000);
                let reply = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = socket.write_all(reply.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    port
}

async fn http_get(port: u16) -> Result<String, std::io::Error> {
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
    socket.write_all(b"GET / HTTP/1.1\r\nHost: hidden\r\n\r\n").await?;
    let mut reply = Vec::new();
    socket.read_to_end(&mut reply).await?;
    Ok(String::from_utf8_lossy(&reply).into_owned())
}

#[tokio::test(flavor = "multi_thread")]
async fn local_forwarding_reaches_a_server_only_the_target_can_reach() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let web = http_server("127.0.0.6").await;
    let target = Sshd::start(&binary, "127.0.0.5", &[&key], &["AllowTcpForwarding local".into(), format!("PermitOpen 127.0.0.6:{web}")]);
    let jump = Sshd::start(&binary, "127.0.0.2", &[&key], &["AllowTcpForwarding local".into(), format!("PermitOpen {}:{}", target.host, target.port)]);
    let core = core();
    let (id, _) = core.connect(vec![jump.hop("jump"), target.hop("target")], Script::key(&key).asker(), ignore_close()).await.unwrap();
    let local = free_port("127.0.0.1");
    let forward = core.forward_start(id, local, "127.0.0.6", web).await.unwrap();
    for _ in 0..3 {
        let reply = http_get(local).await.unwrap();
        assert!(reply.starts_with("HTTP/1.1 200 OK"), "{reply:.60}");
        assert!(reply.ends_with(&"x".repeat(100_000)));
    }
    let status = core.forward_list();
    assert_eq!(status.len(), 1);
    assert_eq!(status[0].local_address, format!("127.0.0.1:{local}"));
    assert_eq!(status[0].connections, 3);
    assert!(status[0].bytes_in > 300_000 && status[0].bytes_out > 0, "{} {}", status[0].bytes_in, status[0].bytes_out);
    assert!(status[0].last_error.is_none());

    let error = core.forward_start(id, local, "127.0.0.6", web).await.unwrap_err();
    assert!(error.starts_with(&format!("Port {local} on this device is already in use.")), "{error}");
    // The target may not open other destinations: the error is recorded for the tunnel list.
    let refused = free_port("127.0.0.1");
    let blocked = core.forward_start(id, refused, "127.0.0.6", web + 1).await.unwrap();
    let reply = http_get(refused).await.unwrap_or_default();
    assert!(reply.is_empty());
    eventually("the refused tunnel reports its error", || {
        core.forward_list().iter().any(|status| status.id == blocked && status.last_error.as_deref().is_some_and(|e| e.contains("could not reach 127.0.0.6")))
    })
    .await;
    // Only loopback: the forward is not reachable on other addresses.
    assert!(tokio::net::TcpStream::connect(("127.0.0.2", local)).await.is_err());

    core.forward_stop(forward).await;
    assert!(std::net::TcpListener::bind(("127.0.0.1", local)).is_ok(), "forward_stop must free the port before returning");
    core.close(id).await;
    eventually("closing the connection stopped its tunnels", || std::net::TcpListener::bind(("127.0.0.1", refused)).is_ok()).await;
    assert!(core.forward_list().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn many_channels_share_one_connection_and_closing_leaks_nothing() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let web = http_server("127.0.0.6").await;
    let sshd = Sshd::start(&binary, "127.0.0.1", &[&key], &["AllowTcpForwarding local".into(), "MaxSessions 64".into()]);
    let files = tempfile::tempdir().unwrap();
    std::fs::write(files.path().join("data"), vec![7u8; 2 << 20]).unwrap();
    let data = files.path().join("data").to_str().unwrap().to_string();
    let core = core();
    let closed: Arc<Mutex<Vec<String>>> = Arc::default();
    let report = closed.clone();
    let (id, _) = core
        .connect(vec![sshd.trusted_hop("server")], Script::key(&key).asker(), Arc::new(move |reason| report.lock().unwrap().push(reason)))
        .await
        .unwrap();
    assert_eq!(established(sshd.port), 2, "one TCP connection (both ends)");

    let screen = Screen::default();
    let shell = core.open_shell(id, 80, 24, screen.sink()).await.unwrap();
    let local = free_port("127.0.0.1");
    core.forward_start(id, local, "127.0.0.6", web).await.unwrap();
    let sftp = core.sftp_open(id).await.unwrap();
    let mut work = tokio::task::JoinSet::new();
    for index in 0..24 {
        let core = core.clone();
        work.spawn(async move {
            let (output, _) = core.exec(id, &format!("head -c 200000 /dev/zero; echo {index}"), Duration::from_secs(30)).await.unwrap();
            assert_eq!(output.len(), 200_000 + index.to_string().len() + 1);
        });
    }
    for _ in 0..8 {
        work.spawn(async move {
            assert!(http_get(local).await.unwrap().starts_with("HTTP/1.1 200 OK"));
        });
    }
    for _ in 0..2 {
        let core = core.clone();
        let data = data.clone();
        work.spawn(async move {
            let file = core.sftp_download_open(sftp, &data).await.unwrap();
            let mut total = 0;
            loop {
                let part = core.sftp_read(file).await.unwrap();
                if part.is_empty() {
                    break;
                }
                total += part.len();
            }
            core.sftp_file_close(file).await;
            assert_eq!(total, 2 << 20);
        });
    }
    core.shell_write(shell, b"for i in 1 2 3 4 5; do echo tick-$i; sleep 0.1; done\n".to_vec()).await.unwrap();
    while let Some(done) = work.join_next().await {
        done.unwrap();
    }
    assert!(screen.wait_for("tick-5").await);
    assert_eq!(established(sshd.port), 2, "everything ran on the one connection");
    assert!(core.live_tasks.load(Ordering::SeqCst) >= 2, "the shell reader and the tunnel listener run");

    // A tunnel socket left open must not survive closing.
    let mut idle = tokio::net::TcpStream::connect(("127.0.0.1", local)).await.unwrap();
    idle.write_all(b"GET").await.unwrap();
    core.close(id).await;
    core.close(id).await;
    eventually("all tasks ended", || core.live_tasks.load(Ordering::SeqCst) == 0).await;
    eventually("no SSH connection left", || established(sshd.port) == 0).await;
    assert!(screen.ended(), "the terminal was told it ended");
    let mut rest = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(5), idle.read_to_end(&mut rest)).await.expect("the tunnel socket was closed");
    assert!(std::net::TcpListener::bind(("127.0.0.1", local)).is_ok(), "the listener is gone");
    assert!(closed.lock().unwrap().len() <= 1);

    // A connect that close_all overtakes is closed rather than kept.
    let (id, _) = core.connect(vec![sshd.trusted_hop("server")], Script::key(&key).asker(), ignore_close()).await.unwrap();
    core.open_shell(id, 80, 24, Screen::default().sink()).await.unwrap();
    core.close_all().await;
    assert_eq!(core.connection_count(), 0);
    eventually("close_all ended every task", || core.live_tasks.load(Ordering::SeqCst) == 0).await;
    eventually("close_all closed the socket", || established(sshd.port) == 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_server_closing_the_connection_is_reported() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let sshd = Sshd::start(&binary, "127.0.0.1", &[&key], &[]);
    let core = core();
    let closed: Arc<Mutex<Vec<String>>> = Arc::default();
    let report = closed.clone();
    let (id, _) = core
        .connect(vec![sshd.trusted_hop("server")], Script::key(&key).asker(), Arc::new(move |reason| report.lock().unwrap().push(reason)))
        .await
        .unwrap();
    let screen = Screen::default();
    core.open_shell(id, 80, 24, screen.sink()).await.unwrap();
    // The command's parent is this connection's own sshd-session process: ending it drops
    // the connection from the server side.
    let _ = core.exec(id, "kill -TERM $PPID", Duration::from_secs(2)).await;
    eventually("the terminal ended", || screen.ended()).await;
    eventually("the core saw the connection close", || core.connection(id).is_err()).await;
    eventually("the page was told why", || !closed.lock().unwrap().is_empty()).await;
    core.close(id).await;
    eventually("all tasks ended", || core.live_tasks.load(Ordering::SeqCst) == 0).await;
}

/// A TCP relay that can go silent without closing, like Wi-Fi dropping or a NAT forgetting
/// the connection: both sockets stay open and nothing more gets through.
async fn silent_relay(target: (String, u16)) -> (u16, Arc<std::sync::atomic::AtomicBool>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let silent = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = silent.clone();
    tokio::spawn(async move {
        while let Ok((client, _)) = listener.accept().await {
            let server = tokio::net::TcpStream::connect((target.0.as_str(), target.1)).await.unwrap();
            let (client_read, client_write) = client.into_split();
            let (server_read, server_write) = server.into_split();
            for (mut from, mut to) in [(client_read, server_write), (server_read, client_write)] {
                let flag = flag.clone();
                tokio::spawn(async move {
                    let mut buffer = vec![0u8; 32 * 1024];
                    loop {
                        let Ok(read) = from.read(&mut buffer).await else { return };
                        if read == 0 {
                            return;
                        }
                        if !flag.load(Ordering::SeqCst) && to.write_all(&buffer[..read]).await.is_err() {
                            return;
                        }
                    }
                });
            }
        }
    });
    (port, silent)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_silently_dropped_connection_is_found_by_keepalives_and_its_tunnels_stop() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let web = http_server("127.0.0.6").await;
    let sshd = Sshd::start(&binary, "127.0.0.1", &[&key], &["AllowTcpForwarding local".into()]);
    let (relay, silent) = silent_relay((sshd.host.clone(), sshd.port)).await;
    let core = core();
    *core.keepalive.lock().unwrap() = Some(Duration::from_millis(500));
    let counts: Arc<Mutex<Vec<Activity>>> = Arc::default();
    let seen = counts.clone();
    core.set_listener(Arc::new(move |activity| seen.lock().unwrap().push(activity)));
    let closed: Arc<Mutex<Vec<String>>> = Arc::default();
    let report = closed.clone();
    let mut hop = sshd.hop("server");
    hop.port = relay;
    let (id, _) = core.connect(vec![hop], Script::key(&key).asker(), Arc::new(move |reason| report.lock().unwrap().push(reason))).await.unwrap();
    assert_eq!(core.activity(), Activity { tunnels: 0, sessions: 1 });
    let local = free_port("127.0.0.1");
    core.forward_start(id, local, "127.0.0.6", web).await.unwrap();
    assert_eq!(core.activity(), Activity { tunnels: 1, sessions: 0 });
    assert!(http_get(local).await.unwrap().starts_with("HTTP/1.1 200 OK"));

    silent.store(true, Ordering::SeqCst);
    let started = Instant::now();
    eventually("the page was told the server stopped responding", || {
        closed.lock().unwrap().iter().any(|reason| reason == "The server stopped responding.")
    })
    .await;
    assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
    eventually("the dropped connection was closed in the core", || core.connection_count() == 0).await;
    eventually("its tunnel stopped listening", || std::net::TcpListener::bind(("127.0.0.1", local)).is_ok()).await;
    assert!(core.forward_list().is_empty());
    eventually("the listener heard nothing is open", || counts.lock().unwrap().last() == Some(&Activity::default())).await;
    assert_eq!(closed.lock().unwrap().len(), 1, "told once");
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_all_tells_the_page_and_closes_every_connection_and_tunnel() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let web = http_server("127.0.0.6").await;
    let sshd = Sshd::start(&binary, "127.0.0.1", &[&key], &["AllowTcpForwarding local".into()]);
    let core = core();
    let closed: Arc<Mutex<Vec<String>>> = Arc::default();
    let mut ids = Vec::new();
    for _ in 0..2 {
        let report = closed.clone();
        let (id, _) = core.connect(vec![sshd.hop("server")], Script::key(&key).asker(), Arc::new(move |reason| report.lock().unwrap().push(reason))).await.unwrap();
        ids.push(id);
    }
    let local = free_port("127.0.0.1");
    core.forward_start(ids[0], local, "127.0.0.6", web).await.unwrap();
    assert_eq!(core.activity(), Activity { tunnels: 1, sessions: 1 });
    core.stop_all("Stopped from the notification.").await;
    assert_eq!(*closed.lock().unwrap(), vec!["Stopped from the notification.".to_string(); 2]);
    assert_eq!(core.activity(), Activity::default());
    eventually("the tunnel's port is free", || std::net::TcpListener::bind(("127.0.0.1", local)).is_ok()).await;
    eventually("every socket closed", || established(sshd.port) == 0).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(closed.lock().unwrap().len(), 2, "told once each");
}

#[test]
fn the_identity_key_check_accepts_what_the_core_signs_with() {
    let keys = tempfile::tempdir().unwrap();
    let read = |path: &Path| std::fs::read_to_string(path).unwrap();
    let check = |path: &Path| {
        let info = check_private_key(&read(path))?;
        assert!(info.fingerprint.starts_with("SHA256:"), "bad fingerprint: {}", info.fingerprint);
        assert!(info.public_key.starts_with(&info.algorithm), "bad public key: {}", info.public_key);
        Ok::<_, String>((info.algorithm, info.encrypted))
    };
    let ok = |algorithm: &str, encrypted| Ok((algorithm.to_string(), encrypted));
    assert_eq!(check(&keygen(keys.path(), "ed", "ed25519", None, "")), ok("ssh-ed25519", false));
    assert_eq!(check(&keygen(keys.path(), "ed-pass", "ed25519", None, "secret")), ok("ssh-ed25519", true));
    assert_eq!(check(&keygen(keys.path(), "ec", "ecdsa", Some("256"), "")), ok("ecdsa-sha2-nistp256", false));
    assert_eq!(check(&keygen(keys.path(), "rsa", "rsa", Some("2048"), "")), ok("ssh-rsa", false));
    assert_eq!(check(&keygen(keys.path(), "rsa-pass", "rsa", Some("3072"), "secret")), ok("ssh-rsa", true));
    // Pasted with extra blank lines around it, as from a chat or a file.
    let padded = format!("\n  {}\n\n", read(&keys.path().join("ed")));
    let padded_info = check_private_key(&padded).unwrap();
    assert_eq!((padded_info.algorithm.as_str(), padded_info.encrypted), ("ssh-ed25519", false));

    let refused = |pem: &str, message: &str| assert_eq!(check_private_key(pem).unwrap_err(), message);
    refused(&read(&keygen(keys.path(), "short", "rsa", Some("1024"), "")), "Use an RSA key of at least 2048 bits.");
    refused(&read(&keygen(keys.path(), "short-pass", "rsa", Some("1024"), "secret")), "Use an RSA key of at least 2048 bits.");
    refused(&read(&keygen(keys.path(), "p384", "ecdsa", Some("384"), "")), "Use an Ed25519, ECDSA P-256 or RSA OpenSSH key.");
    refused(&read(&keys.path().join("ed.pub")), "Paste an OpenSSH private key.");
    refused("not a key", "Paste an OpenSSH private key.");
    let ed = read(&keys.path().join("ed"));
    let damaged = ed.replacen("AAAA", "AAAB", 3);
    refused(&damaged, "This OpenSSH key is invalid.");
    // The older PEM format: ssh-keygen -m PEM.
    let pem = keygen(keys.path(), "pem", "rsa", Some("2048"), "");
    assert!(Command::new("ssh-keygen").args(["-q", "-p", "-m", "PEM", "-N", "", "-P", "", "-f"]).arg(&pem).status().unwrap().success());
    refused(&read(&pem), "Paste an OpenSSH private key.");
}

#[test]
fn ed25519_key_generation_and_fingerprint_format() {
    let generated = generate_ed25519_key("homelab").expect("generate ed25519");
    assert_eq!(generated.algorithm, "ssh-ed25519");
    assert!(generated.private_key.starts_with("-----BEGIN OPENSSH PRIVATE KEY-----"));
    assert!(generated.private_key.trim_end().ends_with("-----END OPENSSH PRIVATE KEY-----"));
    assert!(generated.public_key.starts_with("ssh-ed25519 "));
    assert!(generated.public_key.ends_with(" homelab"));
    assert!(generated.fingerprint.starts_with("SHA256:"));
    // SHA-256 base64 without padding is 43 characters after "SHA256:".
    assert_eq!(generated.fingerprint.len(), "SHA256:".len() + 43);

    // Must round-trip through check_private_key and match ssh-keygen -lf if ssh-keygen is installed.
    let checked = check_private_key(&generated.private_key).expect("check generated key");
    assert_eq!(checked.algorithm, "ssh-ed25519");
    assert!(!checked.encrypted);
    assert_eq!(checked.public_key, generated.public_key);
    assert_eq!(checked.fingerprint, generated.fingerprint);

    if Command::new("ssh-keygen").arg("-?").output().is_ok() {
        let dir = tempfile::tempdir().unwrap();
        let pub_path = dir.path().join("gen.pub");
        std::fs::write(&pub_path, format!("{}\n", generated.public_key)).unwrap();
        assert_eq!(fingerprint(&pub_path), generated.fingerprint);

        // Also verify decrypt_private_key on an encrypted key.
        let enc = keygen(dir.path(), "enc", "ed25519", None, "pass123");
        let enc_pem = std::fs::read_to_string(&enc).unwrap();
        assert!(decrypt_private_key(&enc_pem, "wrong").is_err());
        let plain = decrypt_private_key(&enc_pem, "pass123").expect("decrypt key");
        let plain_check = check_private_key(&plain).expect("check decrypted");
        assert!(!plain_check.encrypted);
        assert_eq!(plain_check.fingerprint, fingerprint(&enc.with_extension("pub")));
    }
}

#[test]
fn hosts_and_ports_are_checked() {
    assert_eq!(check_host("example.com", 22), Ok(22));
    assert_eq!(check_host("::1", 2222), Ok(2222));
    for (host, port) in [("", 22), ("a b", 22), ("x;rm", 22), ("host/1", 22), ("example.com", 0), ("example.com", 65536)] {
        assert!(check_host(host, port).is_err(), "{host}:{port}");
    }
    assert!(check_host(&"a".repeat(254), 22).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn output_budget_applies_backpressure_and_wakes_on_release_and_close() {
    let budget = Arc::new(channels::OutputBudget::new(1024));
    assert!(budget.acquire(1024).await);
    // Budget is now full: next acquire must wait until release.
    let waiter = {
        let b = budget.clone();
        tokio::spawn(async move { b.acquire(512).await })
    };
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(!waiter.is_finished(), "reader should pause while budget is exhausted");
    budget.release(1024);
    assert!(waiter.await.unwrap());
    // Closing wakes blocked readers with false.
    assert!(budget.acquire(1024).await);
    let waiter2 = {
        let b = budget.clone();
        tokio::spawn(async move { b.acquire(1).await })
    };
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(!waiter2.is_finished());
    budget.close();
    assert!(!waiter2.await.unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn close_non_tunnel_connections_keeps_tunnels_and_closes_idle_sessions() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let web = http_server("127.0.0.6").await;
    let sshd = Sshd::start(&binary, "127.0.0.1", &[&key], &["AllowTcpForwarding local".into()]);
    let core = core();
    let (tunnel_id, _) = core.connect(vec![sshd.trusted_hop("tun")], Script::key(&key).asker(), Arc::new(|_| {})).await.unwrap();
    let (idle_id, _) = core.connect(vec![sshd.trusted_hop("idle")], Script::key(&key).asker(), Arc::new(|_| {})).await.unwrap();
    let local = free_port("127.0.0.1");
    core.forward_start(tunnel_id, local, "127.0.0.6", web).await.unwrap();
    assert_eq!(core.activity(), Activity { tunnels: 1, sessions: 1 });

    core.close_non_tunnel_connections().await;
    assert_eq!(core.activity(), Activity { tunnels: 1, sessions: 0 });
    assert!(core.connection(idle_id).is_err(), "idle connection must be closed");
    assert!(core.connection(tunnel_id).is_ok(), "tunnel connection must stay open");
    assert!(http_get(local).await.unwrap().starts_with("HTTP/1.1 200 OK"));
    // Open a shell on the surviving tunnel connection, then run close_non_tunnel_connections again:
    // the shell must be closed and its reader aborted while the tunnel stays open, and generation bumps.
    let screen = Screen::default();
    let shell_id = core.open_shell(tunnel_id, 80, 24, screen.sink()).await.unwrap();
    let gen_before = core.generation.load(Ordering::SeqCst);
    core.close_non_tunnel_connections().await;
    assert!(core.generation.load(Ordering::SeqCst) > gen_before, "generation must bump on close_non_tunnel_connections");
    assert!(core.shell_write(shell_id, b"x".to_vec()).await.is_err(), "shell on surviving tunnel must be closed");
    eventually("shell end callback fired", || screen.ended()).await;
    assert!(http_get(local).await.unwrap().starts_with("HTTP/1.1 200 OK"));
    // Verify stop_all delivers raw reason without "Hop 1 of N" prefix and frees the port immediately.
    let closed_reasons: Arc<Mutex<Vec<String>>> = Arc::default();
    let r = closed_reasons.clone();
    let (_j_id, _) = core
        .connect(
            vec![sshd.trusted_hop("hopA"), sshd.trusted_hop("hopB")],
            Script::key(&key).asker(),
            Arc::new(move |reason| r.lock().unwrap().push(reason)),
        )
        .await
        .unwrap();
    core.stop_all("Stopped from the notification.").await;
    assert_eq!(core.activity(), Activity::default());
    assert!(std::net::TcpListener::bind(("127.0.0.1", local)).is_ok(), "port must be free after stop_all");
    let reasons = closed_reasons.lock().unwrap().clone();
    assert_eq!(reasons, vec!["Stopped from the notification.".to_string()]);
}

#[tokio::test(flavor = "multi_thread")]
async fn jump_host_disconnect_reports_with_hop_and_cleans_up() {
    let Some(binary) = sshd_binary() else { return };
    let keys = tempfile::tempdir().unwrap();
    let key = keygen(keys.path(), "client", "ed25519", None, "");
    let jump = Sshd::start(&binary, "127.0.0.1", &[&key], &["AllowTcpForwarding local".into()]);
    let target = Sshd::start(&binary, "127.0.0.1", &[&key], &["AllowTcpForwarding local".into()]);
    let (relay, silent) = silent_relay((jump.host.clone(), jump.port)).await;
    let core = core();
    *core.keepalive.lock().unwrap() = Some(Duration::from_millis(400));
    let closed: Arc<Mutex<Vec<String>>> = Arc::default();
    let report = closed.clone();
    let mut jump_hop = jump.trusted_hop("bastion");
    jump_hop.port = relay;
    let (_id, _) = core
        .connect(
            vec![jump_hop, target.trusted_hop("app")],
            Script::key(&key).asker(),
            Arc::new(move |reason| report.lock().unwrap().push(reason)),
        )
        .await
        .unwrap();
    // Silence the jump host link; keepalives on hop 1 must detect the drop, report it once with
    // the hop prefix, and clean up the entire multi-hop connection in SshCore.
    silent.store(true, Ordering::SeqCst);
    eventually("jump disconnect reported", || !closed.lock().unwrap().is_empty()).await;
    eventually("connection removed from core", || core.connection_count() == 0).await;
    assert_eq!(closed.lock().unwrap().len(), 1, "reported once: {:?}", closed.lock().unwrap());
    assert!(closed.lock().unwrap()[0].contains("Hop "), "expected hop prefix: {:?}", closed.lock().unwrap());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn output_budget_acquire_notify_waiters_stress() {
    // Deterministic check: does Tokio's `Notify::notified()` created (not polled, not enabled)
    // BEFORE `notify_waiters()` receive the wakeup?
    {
        let notify = tokio::sync::Notify::new();
        let fut = notify.notified();
        notify.notify_waiters();
        let res = tokio::time::timeout(Duration::from_millis(200), fut).await;
        assert!(res.is_ok(), "Notified created before notify_waiters() missed wakeup!");
    }
    // Exact 1-to-1 stress test of OutputBudget::acquire vs concurrent release().
    // If a single `notify_waiters()` wakeup is lost between dropping the state lock and polling
    // `notified.await`, the acquirer will park forever and trigger the timeout.
    for round in 0..2_000usize {
        let budget = Arc::new(channels::OutputBudget::new(1));
        assert!(budget.acquire(1).await); // budget is now full (1/1)
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let b1 = budget.clone();
        let bar1 = barrier.clone();
        let acquirer = tokio::spawn(async move {
            bar1.wait();
            b1.acquire(1).await
        });
        let b2 = budget.clone();
        let bar2 = barrier.clone();
        let releaser = std::thread::spawn(move || {
            bar2.wait();
            for _ in 0..(round % 64) {
                std::hint::spin_loop();
            }
            b2.release(1);
        });
        let res = tokio::time::timeout(Duration::from_secs(2), acquirer).await;
        releaser.join().unwrap();
        assert!(
            matches!(res, Ok(Ok(true))),
            "OutputBudget::acquire lost a notify_waiters() wakeup on round {round}!"
        );
    }
}
