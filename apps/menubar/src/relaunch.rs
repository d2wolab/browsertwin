//! After an update the running tray app is the old program (`btwin upgrade` installed a new version while
//! the old tray app kept running from the replaced folder, and fixes looked "not fixed" until it was started again). When this app ran the update itself (⋯ → update), it starts the
//! new one and quits; the new one waits until this process is gone ([`WAIT_ENV`]), so two never run at once. A `btwin
//! upgrade` from a terminal restarts a running tray app itself (packages/cli/src/tray-restart.ts). The daemon and
//! its Chrome windows are not touched: the daemon runs on its own (its own process group, daemon.rs).

use std::path::PathBuf;
use std::time::{Duration, Instant};

/// Set on the new tray app: the pid of the one it replaces, to wait for.
pub const WAIT_ENV: &str = "WWT_MENUBAR_WAIT_PID";
/// How long the new app waits for the old one (it quits right after starting it).
const WAIT_MAX: Duration = Duration::from_secs(10);

/// Whether the CLI's `upgrade` output says a new version was installed (not "Already up to date").
pub fn installed_new(code: i32, output: &str) -> bool {
    code == 0 && output.lines().any(|l| l.starts_with("Installed "))
}

/// The tray app of the install's `current` version.
pub fn current_app() -> PathBuf {
    let current = crate::paths::install_root().join("current").join("menubar");
    if cfg!(target_os = "macos") {
        current.join("BrowserTwin.app")
    } else {
        current.join("wwt-lite-menubar.exe")
    }
}

/// Starts the new tray app (it waits for this process to end) and quits this one shortly after, so the panel still
/// gets the update's answer. Nothing happens when the new app is not there (no tray app in the new install).
pub fn relaunch_and_quit(app: &tauri::AppHandle) -> Result<(), String> {
    let target = current_app();
    if !target.exists() {
        return Err(format!("{} not found", target.display()));
    }
    let me = std::process::id().to_string();
    #[cfg(target_os = "macos")]
    let r = {
        // `-n`: a new instance even though one with this bundle id still runs (this one, until it quits)
        std::process::Command::new("/usr/bin/open").arg("-n").arg("--env").arg(format!("{WAIT_ENV}={me}")).arg(&target).spawn()
    };
    #[cfg(windows)]
    let r = {
        use std::os::windows::process::CommandExt;
        // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP: it outlives this process
        std::process::Command::new(&target).env(WAIT_ENV, &me).current_dir(target.parent().unwrap_or(target.as_path())).creation_flags(0x0000_0008 | 0x0000_0200).spawn()
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new(&target).env(WAIT_ENV, &me).spawn();
    r.map_err(|e| e.to_string())?;
    crate::log::set_reason("update: the new version was started");
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(400));
        app.exit(0);
    });
    Ok(())
}

/// Starts this same program again (it waits for this process to end) and quits: after the WebView2 browser process
/// failed, every web view of this process is dead (webfail.rs). `restarts` is passed on so a loop stops.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn restart_self<R: tauri::Runtime>(app: &tauri::AppHandle<R>, restarts: u32) -> Result<(), String> {
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = std::process::Command::new(&me);
    cmd.env(WAIT_ENV, std::process::id().to_string()).env(crate::webfail::RESTARTS_ENV, restarts.to_string());
    if let Some(dir) = me.parent() {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0000_0008 | 0x0000_0200);
    }
    cmd.spawn().map_err(|e| e.to_string())?;
    crate::log::set_reason(&format!("restart after the web view's browser process failed (restart {restarts})"));
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        app.exit(0);
    });
    Ok(())
}

/// At start: when this app replaces another one ([`WAIT_ENV`]), waits until that one has ended (at most
/// [`WAIT_MAX`]) so the two never show a tray icon or bars at the same time.
pub fn wait_for_predecessor() {
    let Some(pid) = std::env::var(WAIT_ENV).ok().and_then(|v| v.parse::<u32>().ok()) else { return };
    std::env::remove_var(WAIT_ENV);
    let start = Instant::now();
    let mut sys = sysinfo::System::new();
    let p = sysinfo::Pid::from_u32(pid);
    while start.elapsed() < WAIT_MAX {
        sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[p]), true);
        if sys.process(p).is_none() {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::installed_new;

    #[test]
    fn only_an_installed_new_version_restarts_the_app() {
        assert!(installed_new(0, "Installed 0.1.0-beta.6 (was 0.1.0-beta.5).\ndaemon stopped; the next command starts the new version"));
        assert!(!installed_new(0, "Already up to date (installed 0.1.0-beta.6, available 0.1.0-beta.6)."));
        assert!(!installed_new(0, "Update available: 0.1.0-beta.5 -> 0.1.0-beta.6"));
        assert!(!installed_new(1, "Installed 0.1.0-beta.6 (was 0.1.0-beta.5).\nbtwin upgrade: …"));
    }
}
