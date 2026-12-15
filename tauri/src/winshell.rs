//! The local shell on Windows: PowerShell 7 (`pwsh`) when installed, else Windows
//! PowerShell, or the person's choice of cmd, pwsh, Windows PowerShell or a WSL distribution
//! (`wsl.exe -d <name>`). The page saves the choice as an id: `auto`, `pwsh`, `powershell`,
//! `cmd` or `wsl:<name>`. The parsing below is plain text, tested on every system.
use serde::Serialize;

#[derive(Serialize, Debug, PartialEq, Clone)]
pub struct ShellChoice {
    pub id: String,
    pub label: String,
}

/// WSL distribution names: letters, digits, `.`, `_` and `-` (what `wsl --install` and
/// `wsl --import` accept), starting with a letter or digit so a name is never read as an
/// option, at most 64 characters.
pub fn wsl_name_ok(name: &str) -> bool {
    name.len() <= 64
        && name.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// The names in `wsl.exe --list --quiet` output: UTF-16LE (with or without a byte-order mark),
/// or UTF-8 when WSL_UTF8=1 is set, one per line. Anything that isn't a valid name (a message
/// instead of a list) is dropped.
pub fn parse_wsl_list(output: &[u8]) -> Vec<String> {
    let text = if output.contains(&0) || output.starts_with(&[0xff, 0xfe]) {
        let units: Vec<u16> = output.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(output).into_owned()
    };
    let mut names: Vec<String> = Vec::new();
    for line in text.trim_start_matches('\u{feff}').lines() {
        let name = line.trim_matches(|c: char| c.is_whitespace() || c == '\0');
        if wsl_name_ok(name) && !names.iter().any(|known| known == name) {
            names.push(name.to_string());
        }
    }
    names
}

/// What a saved choice asks for, before checking it is installed.
#[derive(Debug, PartialEq)]
pub enum Wanted {
    Auto,
    Pwsh,
    PowerShell,
    Cmd,
    Wsl(String),
}

pub fn parse_choice(choice: Option<&str>) -> Result<Wanted, String> {
    match choice.unwrap_or("auto") {
        "" | "auto" => Ok(Wanted::Auto),
        "pwsh" => Ok(Wanted::Pwsh),
        "powershell" => Ok(Wanted::PowerShell),
        "cmd" => Ok(Wanted::Cmd),
        other => match other.strip_prefix("wsl:") {
            Some(name) if wsl_name_ok(name) => Ok(Wanted::Wsl(name.into())),
            _ => Err("Choose a local shell in Workspace settings.".into()),
        },
    }
}

#[cfg(windows)]
mod system {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use portable_pty::CommandBuilder;

    use super::*;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn system32(program: &str) -> PathBuf {
        let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        root.join("System32").join(program)
    }

    fn windows_powershell() -> PathBuf {
        system32(r"WindowsPowerShell\v1.0\powershell.exe")
    }

    /// pwsh.exe on PATH, else in Program Files.
    pub fn find_pwsh() -> Option<PathBuf> {
        let on_path = std::env::var_os("PATH")
            .map(|paths| std::env::split_paths(&paths).map(|folder| folder.join("pwsh.exe")).collect::<Vec<_>>())
            .unwrap_or_default();
        let installed = std::env::var_os("ProgramFiles").map(|folder| PathBuf::from(folder).join(r"PowerShell\7\pwsh.exe"));
        on_path.into_iter().chain(installed).find(|path| path.is_file())
    }

    /// Installed WSL distributions; empty without WSL. Never waits more than 5 seconds.
    pub fn wsl_distributions() -> Vec<String> {
        let wsl = system32("wsl.exe");
        if !wsl.is_file() {
            return Vec::new();
        }
        let Ok(mut child) = Command::new(&wsl)
            .args(["--list", "--quiet"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        else {
            return Vec::new();
        };
        let mut stdout = child.stdout.take().unwrap();
        let reader = std::thread::spawn(move || {
            let mut output = Vec::new();
            let _ = stdout.read_to_end(&mut output);
            output
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => return reader.join().map(|output| parse_wsl_list(&output)).unwrap_or_default(),
                Ok(Some(_)) | Err(_) => return Vec::new(),
                Ok(None) if Instant::now() > deadline => {
                    let _ = child.kill();
                    return Vec::new();
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
    }

    pub fn choices() -> Vec<ShellChoice> {
        let choice = |id: &str, label: &str| ShellChoice { id: id.into(), label: label.into() };
        let mut list = vec![choice("auto", "Automatic (PowerShell 7 if installed, else Windows PowerShell)")];
        if find_pwsh().is_some() {
            list.push(choice("pwsh", "PowerShell 7 (pwsh)"));
        }
        list.push(choice("powershell", "Windows PowerShell"));
        list.push(choice("cmd", "Command Prompt (cmd)"));
        for name in wsl_distributions() {
            list.push(ShellChoice { id: format!("wsl:{name}"), label: format!("WSL: {name}") });
        }
        list
    }

    /// The command for a saved choice; a choice that is no longer installed is an error the
    /// page shows, never a silent switch to another shell (except Automatic).
    pub fn command(choice: Option<&str>) -> Result<CommandBuilder, String> {
        let (program, args): (PathBuf, Vec<String>) = match parse_choice(choice)? {
            Wanted::Auto => match find_pwsh() {
                Some(pwsh) => (pwsh, vec!["-NoLogo".into()]),
                None => (windows_powershell(), vec!["-NoLogo".into()]),
            },
            Wanted::Pwsh => (find_pwsh().ok_or("PowerShell 7 (pwsh) is not installed. Choose another shell in Workspace settings.")?, vec!["-NoLogo".into()]),
            Wanted::PowerShell => (windows_powershell(), vec!["-NoLogo".into()]),
            Wanted::Cmd => (system32("cmd.exe"), Vec::new()),
            Wanted::Wsl(name) => {
                if !wsl_distributions().contains(&name) {
                    return Err(format!("The WSL distribution {name} is not installed. Choose another shell in Workspace settings."));
                }
                (system32("wsl.exe"), vec!["-d".into(), name, "--cd".into(), "~".into()])
            }
        };
        let mut command = CommandBuilder::new(program);
        command.args(args);
        command.env("TERM", "xterm-256color");
        Ok(command)
    }
}

#[cfg(windows)]
pub use system::{choices, command, find_pwsh};

#[cfg(not(windows))]
pub fn choices() -> Vec<ShellChoice> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utf16(text: &str, bom: bool) -> Vec<u8> {
        let mut bytes = if bom { vec![0xff, 0xfe] } else { Vec::new() };
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        bytes
    }

    #[test]
    fn wsl_lists_are_read_from_utf16() {
        assert_eq!(parse_wsl_list(&utf16("Ubuntu-24.04\r\ndocker-desktop\r\n\r\n", false)), vec!["Ubuntu-24.04", "docker-desktop"]);
        assert_eq!(parse_wsl_list(&utf16("\u{feff}Debian\r\nDebian\r\n", false)), vec!["Debian"]);
        assert_eq!(parse_wsl_list(&utf16("kali-linux\n", true)), vec!["kali-linux"]);
        assert!(parse_wsl_list(&utf16("Windows Subsystem for Linux has no installed distributions.\r\n", false)).is_empty());
        assert!(parse_wsl_list(b"").is_empty());
        assert_eq!(parse_wsl_list(b"Debian\nUbuntu-24.04\n"), vec!["Debian", "Ubuntu-24.04"]);
        assert!(parse_wsl_list(&utf16("bad name\r\nx&calc\r\n", false)).is_empty());
    }

    #[test]
    fn choices_are_checked() {
        assert_eq!(parse_choice(None), Ok(Wanted::Auto));
        assert_eq!(parse_choice(Some("auto")), Ok(Wanted::Auto));
        assert_eq!(parse_choice(Some("pwsh")), Ok(Wanted::Pwsh));
        assert_eq!(parse_choice(Some("powershell")), Ok(Wanted::PowerShell));
        assert_eq!(parse_choice(Some("cmd")), Ok(Wanted::Cmd));
        assert_eq!(parse_choice(Some("wsl:Ubuntu-24.04")), Ok(Wanted::Wsl("Ubuntu-24.04".into())));
        for bad in ["wsl:", "wsl:a b", "wsl:x;calc", "wsl:--exec", "bash", "C:\\Windows\\System32\\cmd.exe", "wsl:../x"] {
            assert!(parse_choice(Some(bad)).is_err(), "{bad}");
        }
        assert!(!wsl_name_ok(&"a".repeat(65)));
    }
}
