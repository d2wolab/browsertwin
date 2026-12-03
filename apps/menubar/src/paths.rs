//! Path rules of the daemon (`packages/protocol/src/paths.ts`), in Rust.

use std::path::PathBuf;

use sha2::{Digest, Sha256};

/// Folder name used for data, run and install paths (BrowserTwin rename, 0.1.0-beta.2).
pub const FOLDER: &str = "BrowserTwin";
/// Folder name of 0.1.0-beta.1: used while only that folder exists (the installer moves it).
pub const LEGACY_FOLDER: &str = "wwt-lite";
/// IPC name part (Windows pipe, `/tmp` socket fallback): unchanged by the rename.
pub const IPC: &str = "wwt-lite";
/// Unix socket paths longer than this fall back to `/tmp`.
const UNIX_SOCKET_MAX_BYTES: usize = 103;

/// Daemon server name: `WWT_MENUBAR_SERVER`, else `default`.
pub fn server_name() -> String {
    std::env::var("WWT_MENUBAR_SERVER")
        .ok()
        .filter(|s| valid_server_name(s))
        .unwrap_or_else(|| "default".to_string())
}

/// `^[a-z0-9][a-z0-9-]{0,63}$`.
pub fn valid_server_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// Home folder, by Node's `os.homedir()` rule (the daemon's, `packages/protocol/src/paths.ts`): Windows `USERPROFILE`,
/// else `HOMEDRIVE` + `HOMEPATH` (Node then asks the system for the profile folder); macOS and Linux `HOME`. `HOME` is
/// never read on Windows: Git Bash / MSYS set it to another folder, and the pipe name below then differed from the
/// daemon's (the tray did not find its daemon when started with another `HOME`).
pub fn home() -> PathBuf {
    home_from(|k| env(k), cfg!(windows))
}

/// [`home`] for given variables (tests).
pub fn home_from(get: impl Fn(&str) -> Option<String>, windows: bool) -> PathBuf {
    let found = if windows {
        get("USERPROFILE").or_else(|| Some(format!("{}{}", get("HOMEDRIVE")?, get("HOMEPATH")?)))
    } else {
        get("HOME")
    };
    found.map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

/// OS login name (Node `os.userInfo().username`: Windows asks the system, as here; elsewhere `USER` / `LOGNAME`).
pub fn username() -> String {
    #[cfg(windows)]
    {
        #[link(name = "advapi32")]
        extern "system" {
            fn GetUserNameW(buf: *mut u16, size: *mut u32) -> i32;
        }
        let mut buf = [0u16; 257];
        let mut n = buf.len() as u32;
        if unsafe { GetUserNameW(buf.as_mut_ptr(), &mut n) } != 0 && n > 1 {
            return String::from_utf16_lossy(&buf[..(n - 1) as usize]);
        }
    }
    env("USER").or_else(|| env("USERNAME")).or_else(|| env("LOGNAME")).unwrap_or_default()
}

/// The new folder, unless only the 0.1.0-beta.1 one exists (`packages/protocol/src/paths.ts` `withLegacy`).
fn with_legacy(parent: PathBuf) -> PathBuf {
    let current = parent.join(FOLDER);
    let legacy = parent.join(LEGACY_FOLDER);
    if !current.exists() && legacy.exists() {
        legacy
    } else {
        current
    }
}

/// `BTWIN_DATA_ROOT` / `WWT_DATA_ROOT`, else the platform data folder.
pub fn data_root() -> PathBuf {
    if let Some(root) = env("BTWIN_DATA_ROOT").or_else(|| env("WWT_DATA_ROOT")) {
        return PathBuf::from(root);
    }
    if cfg!(windows) {
        with_legacy(env("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home().join("AppData").join("Local")))
    } else if cfg!(target_os = "macos") {
        with_legacy(home().join("Library").join("Application Support"))
    } else {
        with_legacy(env("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".local").join("share")))
    }
}

/// Install root (version folders + `current`).
pub fn install_root() -> PathBuf {
    if cfg!(windows) {
        with_legacy(env("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home().join("AppData").join("Local")).join("Programs"))
    } else if cfg!(target_os = "macos") {
        with_legacy(home().join("Library").join("Application Support"))
    } else {
        with_legacy(home().join(".local").join("lib"))
    }
}

/// Copies every `BTWIN_<name>` to `WWT_<name>` (the new prefix wins), so the `WWT_*` reads here and
/// in the daemon the app starts see the new names. Call first thing in `main`, before any thread.
pub fn apply_env_aliases() {
    for (key, value) in std::env::vars() {
        if let Some(rest) = key.strip_prefix("BTWIN_") {
            if !rest.is_empty() && !value.is_empty() {
                std::env::set_var(format!("WWT_{rest}"), value);
            }
        }
    }
}

/// `<data>/run`.
pub fn run_dir() -> PathBuf {
    data_root().join("run")
}

/// `<data>/logs`.
pub fn logs_dir() -> PathBuf {
    data_root().join("logs")
}

/// `<data>/daemon-settings.json` (read by the daemon at start).
pub fn settings_file() -> PathBuf {
    data_root().join("daemon-settings.json")
}

/// `<data>/menubar-settings.json`: the app's own options ("keep ready").
pub fn app_settings_file() -> PathBuf {
    data_root().join("menubar-settings.json")
}

/// `<data>/run/<server>.token`.
pub fn token_file(server: &str) -> PathBuf {
    run_dir().join(format!("{server}.token"))
}

/// `sha256(lower(username + "\0" + homedir))`, first 12 hex characters.
pub fn user_hash() -> String {
    user_hash_of(&username(), &home().to_string_lossy())
}

/// [`user_hash`] for a given user and home (tests; `packages/protocol/src/paths.ts` `userHash`).
pub fn user_hash_of(username: &str, home: &str) -> String {
    let key = format!("{username}\u{0}{home}").to_lowercase();
    let digest = Sha256::digest(key.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect::<String>()[..12].to_string()
}

/// Daemon socket (Windows: named pipe path).
pub fn socket_path(server: &str) -> PathBuf {
    if cfg!(windows) {
        return PathBuf::from(format!(r"\\.\pipe\{IPC}-{}-{server}", user_hash()));
    }
    let preferred = run_dir().join(format!("{server}.sock"));
    if preferred.to_string_lossy().len() <= UNIX_SOCKET_MAX_BYTES {
        return preferred;
    }
    PathBuf::from("/tmp").join(format!("{IPC}-{}", user_hash())).join(format!("{server}.sock"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_names() {
        assert!(valid_server_name("default"));
        assert!(valid_server_name("app-a"));
        assert!(!valid_server_name("-a"));
        assert!(!valid_server_name("A"));
        assert!(!valid_server_name(""));
    }

    #[test]
    fn home_follows_node_os_homedir() {
        let vars = |list: &'static [(&'static str, &'static str)]| move |k: &str| list.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string());
        // Windows: USERPROFILE, never HOME (Git Bash / MSYS set HOME elsewhere)
        let both: &[(&str, &str)] = &[("HOME", "C:\\tmp\\home"), ("USERPROFILE", "C:\\Users\\Kim")];
        assert_eq!(home_from(vars(both), true), PathBuf::from("C:\\Users\\Kim"));
        let drive: &[(&str, &str)] = &[("HOME", "C:\\tmp\\home"), ("HOMEDRIVE", "D:"), ("HOMEPATH", "\\Users\\Kim")];
        assert_eq!(home_from(vars(drive), true), PathBuf::from("D:\\Users\\Kim"));
        // macOS / Linux: HOME
        let unix: &[(&str, &str)] = &[("HOME", "/Users/kim"), ("USERPROFILE", "/nowhere")];
        assert_eq!(home_from(vars(unix), false), PathBuf::from("/Users/kim"));
    }

    #[test]
    fn pipe_name_matches_the_daemon() {
        // the same inputs through packages/protocol/src/paths.ts userHash/socketPath (test/lib/paths-hash.test.mjs
        // checks the daemon side gives these exact values): \\.\pipe\wwt-lite-06ea4563d8e7-default
        assert_eq!(user_hash_of("Kim", "C:\\Users\\Kim"), "06ea4563d8e7");
        assert_eq!(format!(r"\\.\pipe\{IPC}-{}-{}", user_hash_of("Kim", "C:\\Users\\Kim"), "default"), r"\\.\pipe\wwt-lite-06ea4563d8e7-default");
    }

    #[test]
    fn hash_is_12_hex() {
        let h = user_hash();
        assert_eq!(h.len(), 12);
        assert!(h.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
