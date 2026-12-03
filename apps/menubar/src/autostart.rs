//! "Start at login" (settings → General): off by default, nothing is written
//! until the person turns it on. The state is read back from the system each time, so turning it off elsewhere
//! (System Settings → Login Items, Task Manager → Startup) shows here too.
//!
//! - macOS: a LaunchAgent `~/Library/LaunchAgents/com.d2wolab.browsertwin.menubar.plist` (RunAtLoad). Inside an
//!   app bundle it runs `open -a <bundle>` so macOS starts the app as an app; a bare binary runs directly.
//! - Windows: the value `BrowserTwin` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (via `reg.exe`).
//! - Linux: `~/.config/autostart/BrowserTwin.desktop`.
//!
//! Only the installed copy writes it (`<install root>/<version or current>/menubar/…`, [`installed_copy`]): a test,
//! development or temp copy never does, and `WWT_NO_AUTOSTART=1` (or `BTWIN_NO_AUTOSTART=1`) turns writing off
//! for any copy. (Once the Run value pointed at `%TEMP%\wwt19-menubar-before.exe`, a tray copy a test started from
//! the temp folder, which had taken the login item of the real install.)
//!
//! 0.1.0-beta.1 used the names `com.d2wolab.wwt-lite.menubar` / `wwt-lite` / `wwt-lite.desktop`. An old entry
//! counts as "on"; `set` (called at every start while it is on, see main.rs) writes the new entry and removes
//! the old one, so an update keeps the setting under the new name.

use std::path::{Path, PathBuf};

const LABEL: &str = "com.d2wolab.browsertwin.menubar";
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const LEGACY_LABEL: &str = "com.d2wolab.wwt-lite.menubar";

fn exe() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| e.to_string())
}

/// Path parts for comparing: lower case, split on `\` and `/` (Windows paths in tests on any OS), no empty parts.
fn parts(p: &Path) -> Vec<String> {
    p.to_string_lossy().to_lowercase().split(['\\', '/']).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

/// Whether `inner` lies below `dir` (by parts, without case).
fn below(dir: &Path, inner: &Path) -> bool {
    let (d, i) = (parts(dir), parts(inner));
    !d.is_empty() && i.len() > d.len() && i[..d.len()] == d[..]
}

/// Whether `exe` is a tray app of the install at `root`: `<root>/<version or current>/menubar/<exe>`, or on
/// macOS `<root>/<version or current>/menubar/<name>.app/Contents/MacOS/<exe>`. A copy anywhere else (a temp
/// copy a test started, a development build, a test install in another folder) is not.
pub fn installed_copy(exe: &Path, root: &Path) -> bool {
    let e = parts(exe);
    let r = parts(root);
    let n = e.len();
    let in_app = n >= 4 && e[n - 2] == "macos" && e[n - 3] == "contents" && e[n - 4].ends_with(".app");
    let menubar = if in_app { n.checked_sub(5) } else { n.checked_sub(2) };
    match menubar {
        Some(m) => !r.is_empty() && e[m] == "menubar" && m == r.len() + 1 && e[..r.len()] == r[..],
        None => false,
    }
}

/// `WWT_NO_AUTOSTART` / `BTWIN_NO_AUTOSTART` set to anything but empty or `0`.
fn writing_off(get: impl Fn(&str) -> Option<String>) -> bool {
    ["WWT_NO_AUTOSTART", "BTWIN_NO_AUTOSTART"].iter().any(|k| get(k).map(|v| !v.is_empty() && v != "0").unwrap_or(false))
}

/// Whether this copy may write the login item ([`installed_copy`] of the install root, and not turned off).
fn may_write() -> Result<PathBuf, String> {
    let me = exe()?;
    if writing_off(|k| std::env::var(k).ok()) {
        return Err("autostart-off-by-env".into());
    }
    let root = crate::paths::install_root();
    // macOS starts the app through the link `~/Applications/BrowserTwin.app` (installer), Windows may report the
    // `current` junction: the path with links resolved counts too (both sides resolved, same prefix on Windows)
    let resolved = || match (std::fs::canonicalize(&me), std::fs::canonicalize(&root)) {
        (Ok(e), Ok(r)) => installed_copy(&e, &r),
        _ => false,
    };
    if !installed_copy(&me, &root) && !resolved() {
        return Err(format!("not-installed-copy: {}", me.display()));
    }
    Ok(me)
}

/// The `.app` folder around the running binary, if any (`…/wwt-lite.app/Contents/MacOS/wwt-lite-menubar`).
pub fn bundle_of(exe: &std::path::Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let app = contents.parent()?;
    (macos.file_name()? == "MacOS" && contents.file_name()? == "Contents" && app.extension()? == "app").then(|| app.to_path_buf())
}

/// XML-escaped LaunchAgent text.
pub fn plist(args: &[String]) -> String {
    let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let items: String = args.iter().map(|a| format!("    <string>{}</string>\n", esc(a))).collect();
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>{LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n{items}  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>ProcessType</key>\n  <string>Interactive</string>\n</dict>\n</plist>\n"
    )
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn agents_dir(home: &Path) -> PathBuf {
    home.join("Library/LaunchAgents")
}

/// macOS: on when the new or the 0.1.0-beta.1 LaunchAgent exists below `home`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn enabled_in(home: &Path) -> bool {
    let dir = agents_dir(home);
    dir.join(format!("{LABEL}.plist")).exists() || dir.join(format!("{LEGACY_LABEL}.plist")).exists()
}

/// macOS: writes (on) or removes (off) the LaunchAgent below `home`; the 0.1.0-beta.1 one is always removed.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn set_in(home: &Path, on: bool, args: &[String]) -> Result<bool, String> {
    let dir = agents_dir(home);
    let path = dir.join(format!("{LABEL}.plist"));
    if on {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        std::fs::write(&path, plist(args)).map_err(|e| e.to_string())?;
    } else if path.exists() {
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    let legacy = dir.join(format!("{LEGACY_LABEL}.plist"));
    if legacy.exists() {
        std::fs::remove_file(&legacy).map_err(|e| e.to_string())?;
    }
    Ok(on)
}

#[cfg(target_os = "macos")]
fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

#[cfg(target_os = "macos")]
pub fn enabled() -> bool {
    home().map(|h| enabled_in(&h)).unwrap_or(false)
}

#[cfg(target_os = "macos")]
pub fn set(on: bool) -> Result<bool, String> {
    let home = home().ok_or("no-home")?;
    let exe = may_write()?;
    let args: Vec<String> = match bundle_of(&exe) {
        Some(app) => vec!["/usr/bin/open".into(), "-a".into(), app.to_string_lossy().into_owned()],
        None => vec![exe.to_string_lossy().into_owned()],
    };
    set_in(&home, on, &args)
}

#[cfg(windows)]
fn reg(args: &[&str]) -> std::io::Result<std::process::Output> {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("reg").args(args).creation_flags(0x0800_0000).output()
}

#[cfg(windows)]
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

#[cfg(windows)]
const RUN_VALUE: &str = "BrowserTwin";
#[cfg(windows)]
const LEGACY_RUN_VALUE: &str = "wwt-lite";

#[cfg(windows)]
fn has_value(name: &str) -> bool {
    reg(&["query", RUN_KEY, "/v", name]).map(|o| o.status.success()).unwrap_or(false)
}

#[cfg(windows)]
pub fn enabled() -> bool {
    has_value(RUN_VALUE) || has_value(LEGACY_RUN_VALUE)
}

/// The program a Run value starts (quotes removed), if the value exists.
#[cfg(windows)]
fn value_path(name: &str) -> Option<PathBuf> {
    let out = reg(&["query", RUN_KEY, "/v", name]).ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().find(|l| l.contains("REG_SZ"))?;
    let value = line.split("REG_SZ").nth(1)?.trim().trim_matches('"');
    Some(PathBuf::from(value))
}

/// Whether a login item that starts `target` is one the installed copy at `root` should point at itself: one of
/// this install (`<root>\…`) or of the 0.1.0-beta.1 folder `wwt-lite` beside it, or a stale one (its program is
/// gone, or it lies in the temp folder `temp`: a copy a test started there). One that starts another
/// existing copy elsewhere (a development build) is left alone.
#[cfg_attr(not(windows), allow(dead_code))]
fn repoint(root: &Path, target: &Path, temp: &Path, exists: impl Fn(&Path) -> bool) -> bool {
    let legacy = parts(root).split_last().map(|(_, up)| {
        let mut p = up.to_vec();
        p.push(LEGACY_RUN_VALUE_NAME.to_string());
        PathBuf::from(p.join("/"))
    });
    // `below` compares parts, so a rebuilt "/"-joined path matches a Windows one
    below(root, target) || legacy.map(|l| below(&l, target)).unwrap_or(false) || below(temp, target) || !exists(target)
}

/// The 0.1.0-beta.1 folder and Run value name.
#[cfg_attr(not(windows), allow(dead_code))]
const LEGACY_RUN_VALUE_NAME: &str = "wwt-lite";

/// At startup, in the installed copy only: an "open at login" that is on and belongs to this install (or is
/// stale, see [`repoint`]) is pointed at this copy. Nothing is turned on that was off.
#[cfg(windows)]
pub fn refresh() {
    let Ok(_) = may_write() else { return };
    let root = crate::paths::install_root();
    let temp = std::env::temp_dir();
    let ours = [RUN_VALUE, LEGACY_RUN_VALUE].iter().filter_map(|n| value_path(n)).any(|t| repoint(&root, &t, &temp, |p| p.exists()));
    if ours {
        let _ = set(true);
    }
}

/// At startup: an "open at login" that is on is pointed at this copy. Nothing is turned on that was off.
#[cfg(not(windows))]
pub fn refresh() {
    if may_write().is_ok() && enabled() {
        let _ = set(true);
    }
}

#[cfg(windows)]
pub fn set(on: bool) -> Result<bool, String> {
    let me = may_write()?;
    if on {
        let value = format!("\"{}\"", me.display());
        let out = reg(&["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", &value, "/f"]).map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
    } else if has_value(RUN_VALUE) {
        reg(&["delete", RUN_KEY, "/v", RUN_VALUE, "/f"]).map_err(|e| e.to_string())?;
    }
    if has_value(LEGACY_RUN_VALUE) {
        reg(&["delete", RUN_KEY, "/v", LEGACY_RUN_VALUE, "/f"]).map_err(|e| e.to_string())?;
    }
    Ok(enabled())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn autostart_dir() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".config")))?;
    Some(base.join("autostart"))
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn enabled() -> bool {
    autostart_dir().map(|d| d.join("BrowserTwin.desktop").exists() || d.join("wwt-lite.desktop").exists()).unwrap_or(false)
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn set(on: bool) -> Result<bool, String> {
    let me = may_write()?;
    let dir = autostart_dir().ok_or("no-home")?;
    let path = dir.join("BrowserTwin.desktop");
    let _ = std::fs::remove_file(dir.join("wwt-lite.desktop")); // the 0.1.0-beta.1 name
    if !on {
        let _ = std::fs::remove_file(&path);
        return Ok(false);
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let text = format!("[Desktop Entry]\nType=Application\nName=BrowserTwin\nExec=\"{}\"\nX-GNOME-Autostart-enabled=true\n", me.display());
    std::fs::write(&path, text).map_err(|e| e.to_string())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_installed_copy_writes_the_login_item() {
        // Windows install (paths compare without case)
        let root = Path::new(r"C:\Users\u\AppData\Local\Programs\BrowserTwin");
        assert!(installed_copy(Path::new(r"C:\Users\u\AppData\Local\Programs\BrowserTwin\current\menubar\wwt-lite-menubar.exe"), root));
        assert!(installed_copy(Path::new(r"c:\users\u\appdata\local\programs\browsertwin\0.1.0-beta.7\menubar\wwt-lite-menubar.exe"), root));
        // a copy a test started from the temp folder (three folders up is C:\Users\u\AppData, which the
        // old rule took for the install root)
        assert!(!installed_copy(Path::new(r"C:\Users\u\AppData\Local\Temp\wwt19-menubar-before.exe"), root));
        assert!(!installed_copy(Path::new(r"C:\Users\u\AppData\Local\Temp\x\menubar\wwt-lite-menubar.exe"), root));
        assert!(!installed_copy(Path::new(r"C:\repo\apps\menubar\target\release\wwt-lite-menubar.exe"), root));
        assert!(!installed_copy(Path::new(r"C:\Temp\inst\Local\Programs\BrowserTwin\current\menubar\wwt-lite-menubar.exe"), root));
        // macOS install: the binary inside the app bundle
        let mac = Path::new("/Users/u/Library/Application Support/BrowserTwin");
        assert!(installed_copy(Path::new("/Users/u/Library/Application Support/BrowserTwin/current/menubar/BrowserTwin.app/Contents/MacOS/wwt-lite-menubar"), mac));
        assert!(!installed_copy(Path::new("/Users/u/repo/apps/menubar/target/debug/wwt-lite-menubar"), mac));
        assert!(!installed_copy(Path::new("/private/var/folders/x/T/BrowserTwin.app/Contents/MacOS/wwt-lite-menubar"), mac));
        assert!(!installed_copy(Path::new("/Users/u/Library/Application Support/BrowserTwin2/current/menubar/BrowserTwin.app/Contents/MacOS/wwt-lite-menubar"), mac));
    }

    #[cfg(unix)]
    #[test]
    fn the_app_started_through_the_applications_link_is_the_installed_copy() {
        // installer: ~/Applications/BrowserTwin.app -> <root>/current/menubar/BrowserTwin.app, current -> <version>
        let base = temp_home("link");
        let root = base.join("Application Support").join("BrowserTwin");
        let macos = root.join("0.1.0-beta.7").join("menubar").join("BrowserTwin.app").join("Contents").join("MacOS");
        std::fs::create_dir_all(&macos).unwrap();
        std::fs::write(macos.join("wwt-lite-menubar"), "x").unwrap();
        std::os::unix::fs::symlink("0.1.0-beta.7", root.join("current")).unwrap();
        std::fs::create_dir_all(base.join("Applications")).unwrap();
        std::os::unix::fs::symlink(root.join("current").join("menubar").join("BrowserTwin.app"), base.join("Applications").join("BrowserTwin.app")).unwrap();
        let via_link = base.join("Applications").join("BrowserTwin.app").join("Contents").join("MacOS").join("wwt-lite-menubar");
        assert!(!installed_copy(&via_link, &root), "the link path alone is outside the root");
        let (e, r) = (std::fs::canonicalize(&via_link).unwrap(), std::fs::canonicalize(&root).unwrap());
        assert!(installed_copy(&e, &r), "resolved, it is the installed copy");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn writing_is_turned_off_by_the_environment() {
        let env = |pairs: &'static [(&'static str, &'static str)]| move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string());
        assert!(!writing_off(env(&[])));
        assert!(!writing_off(env(&[("WWT_NO_AUTOSTART", "0")])));
        assert!(!writing_off(env(&[("WWT_NO_AUTOSTART", "")])));
        assert!(writing_off(env(&[("WWT_NO_AUTOSTART", "1")])));
        assert!(writing_off(env(&[("BTWIN_NO_AUTOSTART", "1")])));
    }

    #[test]
    fn a_stale_or_own_login_item_is_pointed_at_the_installed_copy() {
        let root = Path::new(r"C:\Users\u\AppData\Local\Programs\BrowserTwin");
        let temp = Path::new(r"C:\Users\u\AppData\Local\Temp");
        let there = |_: &Path| true;
        // this install, any version folder or case
        assert!(repoint(root, Path::new(r"C:\Users\u\AppData\Local\Programs\BrowserTwin\0.1.0\menubar\wwt-lite-menubar.exe"), temp, there));
        assert!(repoint(root, Path::new(r"c:\users\u\appdata\local\programs\browsertwin\current\menubar\wwt-lite-menubar.exe"), temp, there));
        // the 0.1.0-beta.1 folder beside it
        assert!(repoint(root, Path::new(r"C:\Users\u\AppData\Local\Programs\wwt-lite\current\menubar\wwt-lite-menubar.exe"), temp, there));
        // a temp copy, whether or not it is still there
        assert!(repoint(root, Path::new(r"C:\Users\u\AppData\Local\Temp\wwt19-menubar-before.exe"), temp, there));
        // a program that is gone
        assert!(repoint(root, Path::new(r"D:\old\wwt-lite-menubar.exe"), temp, |_| false));
        // another copy that exists (a development build), another folder with a similar name: left alone
        assert!(!repoint(root, Path::new(r"C:\repo\target\release\wwt-lite-menubar.exe"), temp, there));
        assert!(!repoint(root, Path::new(r"C:\Users\u\AppData\Local\Programs\BrowserTwin2\current\menubar\wwt-lite-menubar.exe"), temp, there));
    }

    #[test]
    fn bundle_is_found_only_inside_an_app() {
        let p = std::path::Path::new("/Applications/wwt-lite.app/Contents/MacOS/wwt-lite-menubar");
        assert_eq!(bundle_of(p).unwrap(), std::path::Path::new("/Applications/wwt-lite.app"));
        assert!(bundle_of(std::path::Path::new("/tmp/target/release/wwt-lite-menubar")).is_none());
    }

    /// A temp HOME below the target folder (never the real ~/Library/LaunchAgents).
    fn temp_home(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("btwin-autostart-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn old_login_item_moves_to_the_new_name_and_stays_on() {
        let home = temp_home("move");
        let dir = agents_dir(&home);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!enabled_in(&home), "off: no entry");
        std::fs::write(dir.join(format!("{LEGACY_LABEL}.plist")), "old").unwrap();
        assert!(enabled_in(&home), "the 0.1.0-beta.1 entry counts as on");
        // what main.rs does at start while it is on
        let args = vec!["/usr/bin/open".to_string(), "-a".to_string(), "/Users/x/Applications/BrowserTwin.app".to_string()];
        assert!(set_in(&home, true, &args).unwrap());
        assert!(!dir.join(format!("{LEGACY_LABEL}.plist")).exists(), "old entry removed");
        let text = std::fs::read_to_string(dir.join(format!("{LABEL}.plist"))).unwrap();
        assert!(text.contains("<string>com.d2wolab.browsertwin.menubar</string>"));
        assert!(text.contains("BrowserTwin.app"));
        assert!(enabled_in(&home));
        // turning it off removes both
        std::fs::write(dir.join(format!("{LEGACY_LABEL}.plist")), "old").unwrap();
        assert!(!set_in(&home, false, &args).unwrap());
        assert!(!enabled_in(&home));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn plist_runs_at_load_and_escapes() {
        let t = plist(&["/usr/bin/open".into(), "-a".into(), "/A & B/wwt-lite.app".into()]);
        assert!(t.contains("<key>RunAtLoad</key>\n  <true/>"));
        assert!(t.contains("<string>/A &amp; B/wwt-lite.app</string>"));
        assert!(t.contains(LABEL));
    }
}
