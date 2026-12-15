//! Windows path rules for the file browser, as plain text so they are tested on every system.
//!
//! A path the page sends must be a drive path (`C:\Users\me\file.txt`; `/` works as `\`).
//! Refused: UNC paths (`\\server\share`), device and verbatim paths (`\\?\`, `\\.\`, `\??\`),
//! paths without a drive or relative to a drive's current folder (`\Windows`, `C:file`),
//! alternate data streams (`file.txt:stream`), reserved device names in any part (`CON`,
//! `nul.txt`, `COM1`...), characters Windows doesn't allow in names, and parts ending in a
//! dot or a space (Windows drops those, so `secret.` would open `secret`). `..` is applied as
//! written; files_windows.rs refuses links and junctions, so this is the real location.
//! Comparisons ignore case, as NTFS does.

/// Names Windows treats as devices in any folder, with or without an extension.
const RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "CLOCK$",
    "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "COM¹", "COM²", "COM³",
    "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "LPT¹", "LPT²", "LPT³",
];

pub const NOT_A_DRIVE_PATH: &str = "Choose a file on a drive of this computer.";
pub const INVALID_NAME: &str = "That name can't be used on Windows.";

/// One file or folder name, checked against Windows' rules.
pub fn check_name(part: &str) -> Result<(), String> {
    if part.is_empty() || part.ends_with('.') || part.ends_with(' ') {
        return Err(INVALID_NAME.into());
    }
    if part.chars().any(|c| (c as u32) < 32 || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '/' | '\\')) {
        // ':' is also how an alternate data stream is named (`file.txt:hidden`).
        return Err(INVALID_NAME.into());
    }
    let stem = part.split('.').next().unwrap_or("").trim_end_matches(' ');
    let stem = upper(stem);
    if RESERVED.iter().any(|name| *name == stem) {
        return Err(INVALID_NAME.into());
    }
    Ok(())
}

fn upper(text: &str) -> String {
    text.chars().flat_map(char::to_uppercase).collect()
}

/// `C:\Users\me` from `\\?\C:\Users\me` (what `std::fs::canonicalize` returns); anything
/// else, including `\\?\UNC\...`, unchanged.
pub fn strip_verbatim(path: &str) -> &str {
    match path.strip_prefix(r"\\?\") {
        Some(rest) => {
            let b = rest.as_bytes();
            if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\' {
                rest
            } else if b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
                rest
            } else {
                path
            }
        }
        None => path,
    }
}

/// The path in its plain form: `C:\part\part`, drive letter in capitals, `/` turned into `\`,
/// empty parts and `.` dropped, `..` applied (never above the drive).
pub fn normalize(path: &str) -> Result<String, String> {
    let text = path.replace('/', "\\");
    let bytes = text.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || bytes[2] != b'\\' {
        // Also every path starting with `\`: UNC, `\\?\`, `\\.\`, `\??\` and `\Windows`.
        return Err(NOT_A_DRIVE_PATH.into());
    }
    let drive = (bytes[0] as char).to_ascii_uppercase();
    let mut parts: Vec<&str> = Vec::new();
    for part in text[3..].split('\\') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => {
                check_name(part)?;
                parts.push(part);
            }
        }
    }
    Ok(format!("{drive}:\\{}", parts.join("\\")))
}

/// True when `path` is `root` or inside it; both normalized, compared ignoring case.
pub fn inside(path: &str, root: &str) -> bool {
    let (path, root) = (upper(path), upper(root.trim_end_matches('\\')));
    path == root || path.starts_with(&format!("{root}\\"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_letters_and_both_slashes_are_accepted() {
        assert_eq!(normalize(r"C:\Users\me\notes.txt").unwrap(), r"C:\Users\me\notes.txt");
        assert_eq!(normalize("c:/Users/me/notes.txt").unwrap(), r"C:\Users\me\notes.txt");
        assert_eq!(normalize(r"d:\Data/mixed\\twice\.\here").unwrap(), r"D:\Data\mixed\twice\here");
        assert_eq!(normalize(r"C:\").unwrap(), r"C:\");
        assert_eq!(normalize("C:/").unwrap(), r"C:\");
    }

    #[test]
    fn parent_parts_are_applied_and_stop_at_the_drive() {
        assert_eq!(normalize(r"C:\Users\me\..\other\x.txt").unwrap(), r"C:\Users\other\x.txt");
        assert_eq!(normalize(r"C:\..\..\Windows").unwrap(), r"C:\Windows");
        assert!(!inside(&normalize(r"C:\Users\me\..\..\Windows\win.ini").unwrap(), r"C:\Users\me"));
    }

    #[test]
    fn unc_and_device_paths_are_refused() {
        for bad in [
            r"\\server\share\file.txt",
            "//server/share/file.txt",
            r"\\?\C:\Users\me\file.txt",
            r"\\?\UNC\server\share",
            r"\\.\PhysicalDrive0",
            "//./pipe/name",
            r"\??\C:\Users\me",
            r"\Windows\System32",
            "/etc/passwd",
        ] {
            assert_eq!(normalize(bad), Err(NOT_A_DRIVE_PATH.into()), "{bad}");
        }
    }

    #[test]
    fn relative_and_drive_relative_paths_are_refused() {
        for bad in ["", "notes.txt", r"Users\me", "C:", "C:notes.txt", r"C:..\x", "1:\\x", r"ü:\x"] {
            assert!(normalize(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn alternate_data_streams_are_refused() {
        for bad in [r"C:\Users\me\a.txt:secret", r"C:\Users\me\a.txt::$DATA", r"C:\Users\me\folder:stream\x", r"C:\Users\me\a:b:c"] {
            assert_eq!(normalize(bad), Err(INVALID_NAME.into()), "{bad}");
        }
    }

    #[test]
    fn reserved_names_are_refused_with_any_extension_or_case() {
        for name in ["CON", "con", "Nul", "nul.txt", "NUL ", "aux.tar.gz", "COM1", "com9.log", "LPT1", "lpt3.txt", "CONIN$", "conout$", "COM¹", "lpt².txt", "PRN .txt"] {
            assert!(check_name(name).is_err(), "{name}");
            assert!(normalize(&format!(r"C:\Users\me\{name}")).is_err(), "{name}");
            assert!(normalize(&format!(r"C:\Users\{name}\x.txt")).is_err(), "{name} as a folder");
        }
        for fine in ["console.txt", "CONFIG", "nullable", "COM10", "LPT", "auxiliary.md", "con-notes", "COMMIT_MSG"] {
            assert!(check_name(fine).is_ok(), "{fine}");
        }
    }

    #[test]
    fn invalid_characters_and_trailing_dots_or_spaces_are_refused() {
        for bad in ["a<b", "a>b", "a\"b", "a|b", "what?", "star*", "tab\tname", "nul\0byte", "trailing.", "trailing ", "...", "dots.."] {
            assert!(check_name(bad).is_err(), "{bad:?}");
        }
        for fine in ["notes.txt", ".hidden", "with space.txt", "ünïcödé.md", "a.b.c", "#hash", "100%"] {
            assert!(check_name(fine).is_ok(), "{fine:?}");
        }
    }

    #[test]
    fn inside_ignores_case_and_needs_a_whole_folder_name() {
        let root = r"C:\Users\Me";
        assert!(inside(r"C:\Users\Me", root));
        assert!(inside(r"c:\users\me\Documents\x.txt", root));
        assert!(inside(r"C:\USERS\ME\", root) || inside(r"C:\USERS\ME", root));
        assert!(inside(r"C:\Users\Me\ÄÖ", r"C:\USERS\me"));
        assert!(!inside(r"C:\Users\Meow\x.txt", root), "a longer name is a different folder");
        assert!(!inside(r"C:\Users", root));
        assert!(!inside(r"D:\Users\Me\x.txt", root));
        assert!(inside(r"C:\anything", r"C:\"));
    }

    #[test]
    fn verbatim_prefixes_from_canonicalize_are_removed() {
        assert_eq!(strip_verbatim(r"\\?\C:\Users\me"), r"C:\Users\me");
        assert_eq!(strip_verbatim(r"\\?\C:"), r"C:");
        assert_eq!(strip_verbatim(r"C:\Users\me"), r"C:\Users\me");
        assert_eq!(strip_verbatim(r"\\?\UNC\server\share"), r"\\?\UNC\server\share");
        assert!(normalize(strip_verbatim(r"\\?\UNC\server\share")).is_err());
    }
}
