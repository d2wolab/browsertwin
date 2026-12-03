//! Finding and driving the CLI and the daemon, and the settings file.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::{ipc, paths};

#[cfg(windows)]
const EXE: &str = ".exe";
#[cfg(not(windows))]
const EXE: &str = "";

/// A program and the arguments that come before ours.
#[derive(Clone, Debug, Serialize)]
pub struct Program {
    pub command: PathBuf,
    pub args: Vec<String>,
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn node() -> PathBuf {
    env("WWT_NODE").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(format!("node{EXE}")))
}

/// A path to a `.js`/`.mjs` file runs with Node; anything else runs as is.
fn program_for(path: &str) -> Program {
    if path.ends_with(".js") || path.ends_with(".mjs") {
        Program { command: node(), args: vec![path.to_string()] }
    } else {
        Program { command: PathBuf::from(path), args: vec![] }
    }
}

/// The unpacked bundle this app sits in (a folder holding `wwt-bundle.json` and the CLI), if any.
fn bundle_root() -> Option<PathBuf> {
    // Resolve links: ~/Applications/BrowserTwin.app is a link into the install root.
    let exe = std::env::current_exe().ok()?;
    let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
    exe.ancestors()
        .skip(1)
        .take(6)
        .find(|d| d.join("wwt-bundle.json").is_file() && CLI_NAMES.iter().any(|n| d.join(format!("{n}{EXE}")).is_file()))
        .map(Path::to_path_buf)
}

fn installed(name: &str) -> Option<PathBuf> {
    let p = paths::install_root().join("current").join(format!("{name}{EXE}"));
    p.is_file().then_some(p)
}

/// CLI names: `btwin`, then the 0.1.0-beta.1 name (a bundle or install of that version).
const CLI_NAMES: [&str; 2] = ["btwin", "wwt-browser"];

/// `btwin`: `WWT_MENUBAR_CLI` → the bundle around the app → `<install>/current`.
pub fn cli() -> Option<Program> {
    if let Some(p) = env("WWT_MENUBAR_CLI") {
        return Some(program_for(&p));
    }
    if let Some(root) = bundle_root() {
        if let Some(n) = CLI_NAMES.iter().find(|n| root.join(format!("{n}{EXE}")).is_file()) {
            return Some(Program { command: root.join(format!("{n}{EXE}")), args: vec![] });
        }
    }
    CLI_NAMES.iter().find_map(|n| installed(n)).map(|p| Program { command: p, args: vec![] })
}

/// `wwt-browserd`: same order as the CLI's `resolveDaemonCommand` (`WWT_DAEMON_BIN`, `WWT_DAEMON_ENTRY`),
/// then the bundle around the app, then `<install>/current`.
pub fn daemon() -> Option<Program> {
    if let Some(p) = env("WWT_DAEMON_BIN") {
        return Some(Program { command: PathBuf::from(p), args: vec![] });
    }
    if let Some(entry) = env("WWT_DAEMON_ENTRY") {
        return Some(Program { command: node(), args: vec![entry] });
    }
    if let Some(root) = bundle_root() {
        return Some(Program { command: root.join(format!("wwt-browserd{EXE}")), args: vec![] });
    }
    installed("wwt-browserd").map(|p| Program { command: p, args: vec![] })
}

/// Daemon state as the panel and the tray icon show it.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonState {
    /// `running`, `stopped`, `error`, `starting`, `stopping`.
    pub state: String,
    pub detail: String,
    /// CLI `status` answer when running.
    pub status: Option<Value>,
}

impl DaemonState {
    fn of(state: &str, detail: impl Into<String>, status: Option<Value>) -> Self {
        DaemonState { state: state.to_string(), detail: detail.into(), status }
    }
}

/// Asks the daemon for its status. Never starts it.
pub fn probe(server: &str) -> DaemonState {
    match ipc::status(server) {
        Ok(status) => DaemonState::of("running", "", Some(status)),
        Err(ipc::IpcError::NotRunning(m)) => DaemonState::of("stopped", m, None),
        Err(e) => DaemonState::of("error", e.to_string(), None),
    }
}

fn spawn_detached(program: &Program, extra: &[String]) -> Result<(), String> {
    let mut cmd = Command::new(&program.command);
    cmd.args(&program.args).args(extra).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if env("WWT_DAEMON_LOG").is_none() {
        let logs = paths::logs_dir();
        let _ = std::fs::create_dir_all(&logs);
        cmd.env("WWT_DAEMON_LOG", logs.join("daemon.log"));
    }
    for (var, val) in crate::bar::chat::engine_env() {
        if env(var).is_none() {
            cmd.env(var, val);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
        cmd.creation_flags(0x0000_0008 | 0x0000_0200 | 0x0800_0000);
    }
    cmd.spawn().map(|_| ()).map_err(|e| format!("{}: {e}", program.command.display()))
}

/// Starts the daemon (if it is not running) and waits up to 15 s until it answers.
/// `prewarm`: the daemon also launches Chrome right away (`--prewarm`, the "keep ready" option).
pub fn start(server: &str, prewarm: bool) -> Result<DaemonState, String> {
    let now = probe(server);
    if now.state == "running" {
        return Ok(now);
    }
    let program = daemon().ok_or("daemon-missing")?;
    let mut args = vec![format!("--server-name={server}")];
    if prewarm {
        args.push("--prewarm".to_string());
    }
    spawn_detached(&program, &args)?;
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(250));
        let s = probe(server);
        if s.state == "running" {
            return Ok(s);
        }
    }
    Err("start-timeout".into())
}

/// Result of a stop request.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopResult {
    pub stopped: bool,
    /// Open task Spaces when the daemon refused (`BUSY`).
    pub busy: Option<u64>,
    pub message: String,
}

/// Asks the daemon to exit and waits up to 10 s until it is gone.
pub fn stop(server: &str, force: bool) -> StopResult {
    match ipc::shutdown(server, force) {
        Ok(_) => {}
        Err(ipc::IpcError::NotRunning(_)) => return StopResult { stopped: true, busy: None, message: String::new() },
        Err(ipc::IpcError::Daemon(code, message)) if code == "BUSY" => {
            let n = message.split_whitespace().next().and_then(|n| n.parse().ok()).unwrap_or(1);
            return StopResult { stopped: false, busy: Some(n), message };
        }
        Err(e) => return StopResult { stopped: false, busy: None, message: e.to_string() },
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
        if probe(server).state == "stopped" {
            return StopResult { stopped: true, busy: None, message: String::new() };
        }
    }
    StopResult { stopped: false, busy: None, message: "stop-timeout".into() }
}

/// Runs the CLI with `args` and returns its exit code and combined output.
pub fn run_cli(args: &[&str]) -> Result<(i32, String), String> {
    let program = cli().ok_or("cli-missing")?;
    let out = Command::new(&program.command)
        .args(&program.args)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("{}: {e}", program.command.display()))?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    Ok((out.status.code().unwrap_or(-1), text.trim().to_string()))
}

/// Options the app may set, with their allowed values. Must match the daemon's
/// `packages/daemon/src/compose/settings-file.ts` `SETTINGS_KEYS`; the first value is the default today.
pub const SETTINGS: &[(&str, &[&str])] = &[
    ("WWT_WHEEL_MODE", &["fast", "human", "jump"]),
    ("WWT_STALL_HANDOFF", &["on", "observe", "off"]),
    ("WWT_COWORK", &["0", "1"]),
    ("WWT_USER_TABS", &["1", "0"]),
    ("WWT_TAB_GROUPS", &["1", "0"]),
    ("WWT_UI_GRID", &["1", "0"]),
    ("WWT_SHOW_WINDOW", &["0", "1"]),
    ("WWT_ISOLATE_PROBES", &["1", "0"]),
    // "auto" (default, not written) = the system language; i18n/<lang>.json languages.
    ("WWT_UI_LANG", &["auto", "en", "ko", "ja", "zh-Hans", "zh-Hant", "es", "de", "fr", "pt-BR", "vi", "th", "id"]),
];

fn read_settings_map() -> Map<String, Value> {
    std::fs::read_to_string(paths::settings_file())
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("env").and_then(Value::as_object).cloned())
        .unwrap_or_default()
}

/// The saved values (keys the person did not change are absent = default).
pub fn read_settings() -> Map<String, Value> {
    read_settings_map()
}

/// Saves one option (`None` = back to the default). Unknown keys or values are refused.
pub fn write_setting(key: &str, value: Option<&str>) -> Result<Map<String, Value>, String> {
    let allowed = SETTINGS.iter().find(|(k, _)| *k == key).ok_or("unknown-key")?.1;
    let mut map = read_settings_map();
    match value {
        Some(v) if allowed.contains(&v) => {
            map.insert(key.to_string(), Value::String(v.to_string()));
        }
        Some(_) => return Err("bad-value".into()),
        None => {
            map.remove(key);
        }
    }
    let file = paths::settings_file();
    if map.is_empty() {
        let _ = std::fs::remove_file(&file);
    } else {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let body = serde_json::json!({ "schema": 1, "env": map });
        let tmp = file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(&body).unwrap_or_default() + "\n").map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &file).map_err(|e| e.to_string())?;
    }
    Ok(map)
}

/// App options (not daemon options): `<data>/menubar-settings.json`, e.g. `{"prewarm": true}`.
/// Missing file or key = off.
pub fn read_app_settings() -> Map<String, Value> {
    std::fs::read_to_string(paths::app_settings_file())
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// "Keep ready" (prewarm) option, default off.
pub fn prewarm_enabled() -> bool {
    read_app_settings().get("prewarm").and_then(Value::as_bool).unwrap_or(false)
}

/// App options the panel may save (all bool): keep ready, the old sign-in helper seen flag, first-run steps
/// seen, and window pictures (blur / off; neither = shown).
pub const APP_SETTINGS: &[&str] = &["prewarm", "loginHelperSeen", "firstRunSeen", "picturesBlur", "picturesOff"];

/// Window pictures turned off in the panel: no thumbnail stream is opened (preview.rs).
pub fn pictures_off() -> bool {
    read_app_settings().get("picturesOff").and_then(Value::as_bool).unwrap_or(false)
}

/// Engine options fixed by an environment variable of this app: the engine inherits it and it wins over the
/// settings file (`packages/daemon/src/compose/config.ts`), so the panel shows the switch as fixed.
pub fn env_locked() -> Vec<&'static str> {
    SETTINGS.iter().map(|(k, _)| *k).filter(|k| std::env::var_os(k).is_some_and(|v| !v.is_empty())).collect()
}

/// Saves one app option ([`APP_SETTINGS`]).
pub fn write_app_setting(key: &str, value: bool) -> Result<Map<String, Value>, String> {
    if !APP_SETTINGS.contains(&key) {
        return Err("unknown-key".into());
    }
    let mut map = read_app_settings();
    map.insert(key.to_string(), Value::Bool(value));
    let file = paths::app_settings_file();
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&file, serde_json::to_string_pretty(&Value::Object(map.clone())).unwrap_or_default() + "\n").map_err(|e| e.to_string())?;
    Ok(map)
}

/// Opens a folder in Finder / Explorer.
pub fn open_folder(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(windows)]
    let opener = "explorer";
    #[cfg(all(unix, not(target_os = "macos")))]
    let opener = "xdg-open";
    Command::new(opener).arg(dir).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn program_for_scripts_uses_node() {
        let p = program_for("/x/bin.js");
        assert_eq!(p.args, vec!["/x/bin.js".to_string()]);
        let p = program_for("/x/wwt-browser");
        assert!(p.args.is_empty());
    }

    #[test]
    fn settings_round_trip() {
        let dir = std::env::temp_dir().join(format!("wwt-menubar-test-{}", std::process::id()));
        std::env::set_var("WWT_DATA_ROOT", &dir);
        assert!(write_setting("WWT_COWORK", Some("1")).is_ok());
        assert!(write_setting("WWT_COWORK", Some("yes")).is_err());
        assert!(write_setting("WWT_DATA_ROOT", Some("1")).is_err());
        assert_eq!(read_settings().get("WWT_COWORK").and_then(Value::as_str), Some("1"));
        assert!(write_setting("WWT_COWORK", None).is_ok());
        assert!(!paths::settings_file().exists(), "no overrides = no file = defaults");
        assert!(!prewarm_enabled(), "keep ready is off by default");
        assert!(write_app_setting("prewarm", true).is_ok());
        assert!(prewarm_enabled());
        assert!(write_app_setting("other", true).is_err());
        assert!(!pictures_off(), "pictures are shown by default");
        assert!(write_app_setting("picturesOff", true).is_ok());
        assert!(pictures_off());
        std::env::set_var("WWT_COWORK", "1");
        assert!(env_locked().contains(&"WWT_COWORK"));
        std::env::remove_var("WWT_COWORK");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
