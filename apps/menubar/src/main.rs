//! wwt-lite menu bar app: a tray icon that shows the daemon
//! state, and a small panel with a picture of every task window (header, 2-column grid, footer, ⋯ menu).
//! The daemon starts by itself when something needs it (the CLI); options, names, logs, updates, about,
//! restart and quit sit in the ⋯ menu.
//! It talks to the daemon only through its public socket interface (CLI `status`/`shutdown`, host API).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod bar;
mod daemon;
mod ipc;
mod log;
mod paths;
mod preview;
mod relaunch;
mod usage;
mod webfail;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewWindow, WindowEvent};

use daemon::DaemonState;

const PANEL: &str = "panel";

struct Shared {
    server: String,
    state: Mutex<DaemonState>,
    /// Start/stop in progress: the poller leaves the shown state alone.
    busy: AtomicBool,
    /// When the panel last hid itself on blur (a click on the tray icon right after must not reopen it).
    hidden_at: Mutex<Option<Instant>>,
    tray: Mutex<Option<TrayIcon>>,
    /// Memory/CPU sampling, only while the panel is open.
    sampler: Mutex<usage::Sampler>,
    usage: Mutex<Option<usage::Usage>>,
    /// Tray menu items and their word keys (re-labelled by `set_ui_lang`).
    tray_items: Mutex<Vec<(MenuItem<tauri::Wry>, &'static str)>>,
    /// Tray "your turn": the agent's windows handed to the person, from `spaces.list`.
    waiting: Mutex<Vec<Waiting>>,
    /// The tray menu and the waiting-window items (with their separator) at its top.
    tray_menu: Mutex<Option<Menu<tauri::Wry>>>,
    waiting_items: Mutex<Vec<tauri::menu::MenuItemKind<tauri::Wry>>>,
    /// What the tray icon and tooltip show now: they are set only when this changes (no flicker).
    shown: Mutex<Option<(Look, bool, String)>>,
    /// Windows: the taskbar is dark (the white tile icons); elsewhere always false.
    dark_bar: AtomicBool,
    /// A window-preview worker is running (only while the panel is open).
    previews: AtomicBool,
    /// The panel got focus since it was last shown. Only then does losing focus hide it: a panel shown
    /// without focus (`--open` at login, Windows' foreground-window rules) would otherwise vanish at once.
    had_focus: AtomicBool,
}

/// Tray words per language (scripts/make-i18n.mjs → i18n-tray.json, from i18n/<lang>.json).
fn tray_words() -> &'static Value {
    static WORDS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    WORDS.get_or_init(|| serde_json::from_str(include_str!("i18n-tray.json")).expect("i18n-tray.json"))
}

/// UI language of the tray: set by the panel (`set_ui_lang`, the same language as the panel); before that the
/// locale variables, else English.
static UI_LANG: Mutex<String> = Mutex::new(String::new());

/// Supported language for a locale ("ko_KR.UTF-8" → ko, "zh_TW" → zh-Hant, "pt_PT" → pt-BR).
pub fn match_lang(locale: &str) -> Option<String> {
    let l = locale.trim().replace('_', "-").split('.').next().unwrap_or("").to_lowercase();
    if l.is_empty() || l == "c" || l == "posix" {
        return None;
    }
    if l.starts_with("zh") {
        return Some(if ["hant", "tw", "hk", "mo"].iter().any(|t| l.contains(t)) { "zh-Hant" } else { "zh-Hans" }.into());
    }
    if l.starts_with("pt") {
        return Some("pt-BR".into());
    }
    let base = l.split('-').next().unwrap_or("");
    let base = if base == "in" { "id" } else { base };
    tray_words().get(base).map(|_| base.to_string())
}

fn ui_lang() -> String {
    let cur = UI_LANG.lock().unwrap().clone();
    if !cur.is_empty() {
        return cur;
    }
    ["LC_ALL", "LC_MESSAGES", "LANG"].iter().find_map(|k| std::env::var(k).ok().and_then(|v| match_lang(&v))).unwrap_or_else(|| "en".into())
}

/// The panel's language, for the floating bar screens.
#[tauri::command]
fn bar_lang() -> String {
    ui_lang()
}

/// Tray word `key` in `lang`, then English; None when neither has it.
fn word(lang: &str, key: &str) -> Option<String> {
    let w = tray_words();
    let json = |l: &str| w.get(l).and_then(|t| t.get(key)).and_then(Value::as_str).map(str::to_string);
    json(lang).or_else(|| json("en"))
}

/// Tray word `key` in the current language (English when missing).
fn tr(key: &str) -> String {
    word(&ui_lang(), key).unwrap_or_else(|| key.to_string())
}

/// Tray word with a count: `<key>.one` for 1, `<key>.other` otherwise (i18n plural keys); `{n}` replaced.
fn tr_count(lang: &str, key: &str, n: usize) -> String {
    let k = format!("{key}.{}", if n == 1 { "one" } else { "other" });
    word(lang, &k).unwrap_or(k).replace("{n}", &n.to_string())
}

/// What the tray icon shows. Order of precedence: error > your turn > running > off.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Look {
    Off,
    Running,
    Turn,
    Error,
}

/// The icon for a daemon state and the number of windows waiting for the person. Windows only count while the
/// engine runs (starting, stopping and stopped show the off icon, as before).
fn look_of(daemon: &str, waiting: usize) -> Look {
    match daemon {
        "error" => Look::Error,
        "running" if waiting > 0 => Look::Turn,
        "running" => Look::Running,
        _ => Look::Off,
    }
}

/// An agent window handed to the person and waiting for them (the panel's "turn" card, ui/app.js `stateOf`).
#[derive(Clone, PartialEq, Debug)]
struct Waiting {
    id: u64,
    name: String,
    app: String,
}

/// The waiting windows in `spaces.list` order. Name: the person's label, else the front tab's title, else the
/// space name, cut to 40 characters.
fn waiting_of(spaces: &[Value]) -> Vec<Waiting> {
    let text = |v: Option<&Value>| v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    spaces
        .iter()
        .filter(|sp| sp.get("ownership").and_then(Value::as_str) == Some("agentDelegatedToUser") && sp.get("createdBy").and_then(Value::as_str) == Some("agent"))
        .filter_map(|sp| {
            let id = sp.get("id").and_then(Value::as_u64)?;
            let front = sp.get("realActiveTargetId").or_else(|| sp.get("activeTargetId")).cloned();
            let tabs = sp.get("tabs").and_then(Value::as_array);
            let tab = tabs.and_then(|t| t.iter().find(|t| front.is_some() && t.get("targetId") == front.as_ref()).or_else(|| t.first()));
            let name = text(sp.get("label")).or_else(|| text(tab.and_then(|t| t.get("title")))).or_else(|| text(sp.get("name"))).unwrap_or_else(|| format!("#{id}"));
            let name = if name.chars().count() > 40 { format!("{}…", name.chars().take(39).collect::<String>()) } else { name };
            Some(Waiting { id, name, app: text(sp.get("caller")).unwrap_or_default() })
        })
        .collect()
}

fn tray_image(look: Look, dark_bar: bool) -> Image<'static> {
    #[cfg(target_os = "macos")]
    let bytes: &[u8] = {
        let _ = dark_bar; // templates: macOS colours them for the menu bar
        match look {
            Look::Running => include_bytes!("../icons/tray-running.png"),
            Look::Turn => include_bytes!("../icons/tray-turn.png"),
            Look::Error => include_bytes!("../icons/tray-error.png"),
            Look::Off => include_bytes!("../icons/tray-stopped.png"),
        }
    };
    #[cfg(not(target_os = "macos"))]
    let bytes: &[u8] = match (look, dark_bar) {
        (Look::Running, false) => include_bytes!("../icons/tray-running-color.png"),
        (Look::Turn, false) => include_bytes!("../icons/tray-turn-color.png"),
        (Look::Error, false) => include_bytes!("../icons/tray-error-color.png"),
        (Look::Off, false) => include_bytes!("../icons/tray-stopped-color.png"),
        (Look::Running, true) => include_bytes!("../icons/tray-running-color-dark.png"),
        (Look::Turn, true) => include_bytes!("../icons/tray-turn-color-dark.png"),
        (Look::Error, true) => include_bytes!("../icons/tray-error-color-dark.png"),
        (Look::Off, true) => include_bytes!("../icons/tray-stopped-color-dark.png"),
    };
    Image::from_bytes(bytes).expect("bundled tray icon")
}

fn tooltip_in(lang: &str, daemon: &str, waiting: usize) -> String {
    let body = match look_of(daemon, waiting) {
        Look::Turn => tr_count(lang, "tray.waiting", waiting),
        _ => {
            let key = match daemon {
                "running" | "starting" | "stopping" | "error" => format!("tray.{daemon}"),
                _ => "tray.stopped".into(),
            };
            word(lang, &key).unwrap_or(key)
        }
    };
    format!("BrowserTwin · {body}")
}

/// A waiting window's menu line: "Waiting: <name> (<app>)".
fn waiting_line(w: &Waiting) -> String {
    let label = if w.app.is_empty() { w.name.clone() } else { format!("{} ({})", w.name, w.app) };
    let line = tr("tray.waitingMenu").replace("{name}", &label);
    // Windows menus read "&" as an access key marker
    if cfg!(windows) { line.replace('&', "&&") } else { line }
}

/// Sets the tray icon and tooltip from the daemon state, the waiting windows and the taskbar tone; touches the
/// tray only when what it shows changes (`force`: the language changed).
/// Never call it (or `set_waiting`) on the main thread: it holds locks while tray calls wait for that thread.
fn refresh_tray(shared: &Shared, force: bool) {
    let daemon = shared.state.lock().unwrap().state.clone();
    let n = shared.waiting.lock().unwrap().len();
    let dark = shared.dark_bar.load(Ordering::SeqCst);
    let look = look_of(&daemon, n);
    let tip = tooltip_in(&ui_lang(), &daemon, n);
    let mut shown = shared.shown.lock().unwrap();
    let Some(tray) = shared.tray.lock().unwrap().clone() else { return };
    let icon_same = shown.as_ref().is_some_and(|(l, d, _)| *l == look && *d == dark);
    if !icon_same {
        // one call on macOS so the template flag never drops for a frame
        let _ = tray.set_icon_with_as_template(Some(tray_image(look, dark)), cfg!(target_os = "macos"));
    }
    if force || shown.as_ref().map_or(true, |(_, _, t)| *t != tip) {
        let _ = tray.set_tooltip(Some(&tip));
    }
    *shown = Some((look, dark, tip));
}

/// Puts the waiting windows (at most 3) at the top of the tray menu, above a separator. Rebuilt only when the
/// list changes (`force`: the language changed).
fn set_waiting(app: &AppHandle, list: Vec<Waiting>, force: bool) {
    let shared = app.state::<Arc<Shared>>();
    {
        let mut cur = shared.waiting.lock().unwrap();
        if *cur == list && !force {
            return;
        }
        *cur = list.clone();
    }
    if let Some(menu) = shared.tray_menu.lock().unwrap().as_ref() {
        let mut items = shared.waiting_items.lock().unwrap();
        for item in items.drain(..) {
            let _ = menu.remove(&item);
        }
        let mut pos = 0;
        for w in list.iter().take(3) {
            if let Ok(item) = MenuItem::with_id(app, format!("space:{}", w.id), waiting_line(w), true, None::<&str>) {
                let _ = menu.insert(&item, pos);
                items.push(tauri::menu::MenuItemKind::MenuItem(item));
                pos += 1;
            }
        }
        if pos > 0 {
            if let Ok(sep) = PredefinedMenuItem::separator(app) {
                let _ = menu.insert(&sep, pos);
                items.push(tauri::menu::MenuItemKind::Predefined(sep));
            }
        }
    }
    refresh_tray(&shared, false);
}

/// The number in a `reg query` line for a REG_DWORD ("    SystemUsesLightTheme    REG_DWORD    0x0").
fn reg_dword(out: &str) -> Option<u32> {
    let line = out.lines().find(|l| l.contains("REG_DWORD"))?;
    u32::from_str_radix(line.split_whitespace().last()?.trim_start_matches("0x"), 16).ok()
}

/// Windows: the taskbar is dark (Settings → Personalisation → Colours → "Choose your default Windows mode").
/// No value (Windows 10 before 1903) means the old, always dark taskbar.
#[cfg(windows)]
fn taskbar_dark() -> bool {
    use std::os::windows::process::CommandExt;
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";
    let out = std::process::Command::new("reg").args(["query", key, "/v", "SystemUsesLightTheme"]).creation_flags(0x0800_0000).output();
    match out {
        Ok(o) if o.status.success() => reg_dword(&String::from_utf8_lossy(&o.stdout)).map_or(true, |light| light == 0),
        _ => true,
    }
}

#[cfg(not(windows))]
fn taskbar_dark() -> bool {
    false
}

/// Reads the taskbar tone again and swaps the icon set when it changed.
fn check_taskbar(shared: &Shared) {
    let dark = taskbar_dark();
    if shared.dark_bar.swap(dark, Ordering::SeqCst) != dark {
        refresh_tray(shared, false);
    }
}

/// Stores a new state; updates the tray icon and tells the panel when it changed.
fn publish(app: &AppHandle, next: DaemonState) {
    let shared = app.state::<Arc<Shared>>();
    let changed = {
        let mut cur = shared.state.lock().unwrap();
        let changed = *cur != next;
        *cur = next.clone();
        changed
    };
    if next.state != "running" {
        set_waiting(app, Vec::new(), false);
    }
    refresh_tray(&shared, false);
    if changed {
        let _ = app.emit("daemon-state", &next);
    }
}

/// While the engine runs: which agent windows wait for the person (a failed call keeps the last list, so a
/// missed answer does not make the icon blink).
fn poll_waiting(app: &AppHandle, shared: &Shared) {
    if shared.state.lock().unwrap().state != "running" {
        return;
    }
    // the engine runs without the product's display (bar.poll `display: false`): no waiting signal in the tray
    if !bar::manager::engine_display() {
        set_waiting(app, Vec::new(), false);
        return;
    }
    if let Ok(r) = ipc::hostapi(&shared.server, "spaces.list", json!({})) {
        let spaces = r.get("spaces").and_then(Value::as_array).cloned().unwrap_or_default();
        set_waiting(app, waiting_of(&spaces), false);
    }
}

fn poll(app: AppHandle) {
    let mut tick: u32 = 0;
    std::thread::spawn(move || loop {
        let shared = app.state::<Arc<Shared>>().inner().clone();
        if !shared.busy.load(Ordering::SeqCst) {
            let next = daemon::probe(&shared.server);
            if !shared.busy.load(Ordering::SeqCst) {
                publish(&app, next);
            }
        }
        poll_waiting(&app, &shared);
        // the taskbar tone: also on a theme change event (setup); this catches a missed one within a minute
        tick = tick.wrapping_add(1);
        if cfg!(windows) && tick % 20 == 0 {
            check_taskbar(&shared);
        }
        sample_usage(&app, &shared);
        if panel(&app).and_then(|w| w.is_visible().ok()).unwrap_or(false) {
            start_previews(&app);
        }
        std::thread::sleep(Duration::from_secs(3));
    });
}

/// Reads memory/CPU of the daemon and its Chrome while the panel is open; stops (and forgets the CPU
/// baseline) while it is closed so the app costs nothing in the background.
fn sample_usage(app: &AppHandle, shared: &Shared) {
    let open = panel(app).and_then(|w| w.is_visible().ok()).unwrap_or(false);
    let status = shared.state.lock().unwrap().status.clone();
    let next = match (open, status) {
        (true, Some(st)) => {
            let daemon_pid = st.get("daemonPid").and_then(Value::as_u64).map(|p| p as u32);
            let chrome: Vec<u32> = st.get("chrome").and_then(Value::as_array).map(|a| a.iter().filter_map(|c| c.get("pid").and_then(Value::as_u64)).map(|p| p as u32).collect()).unwrap_or_default();
            Some(shared.sampler.lock().unwrap().sample(daemon_pid, &chrome, Some(std::process::id())))
        }
        _ => {
            shared.sampler.lock().unwrap().reset();
            None
        }
    };
    let mut cur = shared.usage.lock().unwrap();
    if !open {
        *cur = None;
        return;
    }
    if *cur != next {
        *cur = next.clone();
        let _ = app.emit("usage", &next);
    }
}

fn pinned() -> bool {
    std::env::var("WWT_MENUBAR_PIN").as_deref() == Ok("1")
}

fn panel(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(PANEL)
}

/// Where the panel goes: next to the tray icon (below it on a top menu bar, above it on a bottom taskbar),
/// kept inside the work area of the monitor the icon is on. All values are physical pixels.
/// Without an icon position (`--open`, the tray menu) it goes to the corner where the tray usually is.
pub fn place_panel(anchor: Option<(f64, f64, f64, f64)>, panel: (f64, f64), work: (f64, f64, f64, f64)) -> (f64, f64) {
    let (wx, wy, ww, wh) = work;
    let (pw, ph) = panel;
    let (x, y) = match anchor {
        Some((ax, ay, aw, ah)) => {
            let x = ax + aw / 2.0 - pw / 2.0;
            // Taskbar or menu bar in the lower half of the monitor: open upwards.
            let y = if ay + ah / 2.0 > wy + wh / 2.0 { ay - ph - 4.0 } else { ay + ah + 4.0 };
            (x, y)
        }
        None if cfg!(target_os = "macos") => (wx + ww - pw - 8.0, wy + 8.0),
        None => (wx + ww - pw - 8.0, wy + wh - ph - 8.0),
    };
    // Clamp inside the work area (not at 0,0: a monitor left of or above the main one has negative coordinates).
    let x = x.min(wx + ww - pw).max(wx);
    let y = y.min(wy + wh - ph).max(wy);
    (x, y)
}

/// Shows the panel next to the tray icon.
fn show_panel(app: &AppHandle, anchor: Option<(PhysicalPosition<f64>, (f64, f64))>) {
    let Some(win) = panel(app) else { return };
    let shared = app.state::<Arc<Shared>>().inner().clone();
    // `--open` and the tray menu give no position: ask the tray icon where it is.
    let scale = win.scale_factor().unwrap_or(1.0);
    let anchor = anchor.map(|(p, (w, h))| (p.x, p.y, w, h)).or_else(|| {
        let tray = shared.tray.lock().unwrap();
        let rect = tray.as_ref()?.rect().ok()??;
        let p = rect.position.to_physical::<f64>(scale);
        let s = rect.size.to_physical::<f64>(scale);
        Some((p.x, p.y, s.width, s.height))
    });
    if let Ok(size) = win.outer_size() {
        let monitors = win.available_monitors().unwrap_or_default();
        let inside = |m: &tauri::Monitor, x: f64, y: f64| {
            let (p, s) = (m.position(), m.size());
            x >= p.x as f64 && y >= p.y as f64 && x < p.x as f64 + s.width as f64 && y < p.y as f64 + s.height as f64
        };
        let monitor = anchor
            .and_then(|(x, y, w, h)| monitors.iter().find(|m| inside(m, x + w / 2.0, y + h / 2.0)).cloned())
            .or_else(|| win.primary_monitor().ok().flatten())
            .or_else(|| monitors.first().cloned());
        if let Some(m) = monitor {
            let wa = m.work_area();
            let work = (wa.position.x as f64, wa.position.y as f64, wa.size.width as f64, wa.size.height as f64);
            let (x, y) = place_panel(anchor, (size.width as f64, size.height as f64), work);
            let _ = win.set_position(PhysicalPosition::new(x, y));
            if std::env::var("WWT_MENUBAR_DEBUG").as_deref() == Ok("1") {
                eprintln!("panel at {x},{y} (anchor {anchor:?}, work area {work:?})");
            }
        }
    }
    shared.had_focus.store(false, Ordering::SeqCst);
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit("panel-shown", ());
    start_previews(app);
    // First memory reading right away (CPU follows with the next 3 s tick).
    let app2 = app.clone();
    std::thread::spawn(move || sample_usage(&app2, &shared));
}

/// Starts the window-preview worker if the daemon runs and none is running; it ends by itself once the
/// panel is hidden (preview.rs). Restarted by the 3 s poller while the panel stays open (daemon restarts).
fn start_previews(app: &AppHandle) {
    let shared = app.state::<Arc<Shared>>().inner().clone();
    if shared.state.lock().unwrap().state != "running" || shared.previews.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let open = || panel(&app).and_then(|w| w.is_visible().ok()).unwrap_or(false);
        if let Err(e) = preview::run(&app, &shared.server, open) {
            if std::env::var("WWT_MENUBAR_DEBUG").as_deref() == Ok("1") {
                eprintln!("previews: {e}");
            }
        }
        shared.previews.store(false, Ordering::SeqCst);
    });
}

fn toggle_panel(app: &AppHandle, anchor: Option<(PhysicalPosition<f64>, (f64, f64))>) {
    let Some(win) = panel(app) else { return };
    let shared = app.state::<Arc<Shared>>();
    let just_hidden = shared.hidden_at.lock().unwrap().map(|t| t.elapsed() < Duration::from_millis(350)).unwrap_or(false);
    // Visible but behind another app's window (it never got the blur): bring it forward instead of hiding it.
    if win.is_visible().unwrap_or(false) && win.is_focused().unwrap_or(false) {
        let _ = win.hide();
    } else if !just_hidden {
        show_panel(app, anchor);
    }
}

fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    // Commands are async: run the blocking socket / process work on a worker thread.
    std::thread::spawn(f).join().expect("worker thread")
}

// ---- commands used by ui/app.js ----

#[tauri::command]
async fn get_state(shared: tauri::State<'_, Arc<Shared>>) -> Result<Value, String> {
    let server = shared.server.clone();
    let state = shared.state.lock().unwrap().clone();
    let (cli, daemon_prog) = blocking(|| (daemon::cli(), daemon::daemon()));
    Ok(json!({
        "daemon": state,
        "server": server,
        "appVersion": env!("CARGO_PKG_VERSION"),
        "dataRoot": paths::data_root(),
        "cli": cli,
        "daemonProgram": daemon_prog,
        "lang": ui_lang(),
        // WWT_MENUBAR_SHOT=menu|edit|hover (screenshots only): open that state of the panel by itself.
        "shot": std::env::var("WWT_MENUBAR_SHOT").unwrap_or_default(),
        "user": paths::username(),
        "usage": shared.usage.lock().unwrap().clone(),
    }))
}

#[tauri::command]
async fn refresh(app: AppHandle) -> Result<DaemonState, String> {
    let server = app.state::<Arc<Shared>>().server.clone();
    let next = blocking(move || daemon::probe(&server));
    publish(&app, next.clone());
    Ok(next)
}

#[tauri::command]
async fn list_spaces(shared: tauri::State<'_, Arc<Shared>>) -> Result<Value, String> {
    let server = shared.server.clone();
    blocking(move || ipc::hostapi(&server, "spaces.list", json!({})))
        .map(|r| r.get("spaces").cloned().unwrap_or(Value::Array(vec![])))
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn show_space(shared: tauri::State<'_, Arc<Shared>>, space_id: u64) -> Result<(), String> {
    let server = shared.server.clone();
    blocking(move || ipc::hostapi(&server, "window.show", json!({ "spaceId": space_id }))).map(|_| ()).map_err(|e| e.to_string())
}

fn hostapi_call(shared: &Shared, method: &'static str, params: Value) -> Result<Value, String> {
    let server = shared.server.clone();
    // `rules.set` waits for the person's Approve in the Chrome window when it loosens a rule (up to 120 s there).
    let wait = Duration::from_secs(if method == "rules.set" { 130 } else if method == "setup.start" || method == "login.open" { 30 } else { 5 });
    blocking(move || ipc::hostapi_within(&server, method, params, wait)).map_err(|e| e.to_string())
}

/// Hand icon on a card: the person takes the window (host API `ownership.takeOver`, same as the window's own button).
#[tauri::command]
async fn take_over(shared: tauri::State<'_, Arc<Shared>>, space_id: u64) -> Result<Value, String> {
    hostapi_call(&shared, "ownership.takeOver", json!({ "spaceId": space_id }))
}

/// Play icon on a card: back to the agent (host API `ownership.giveBack`).
#[tauri::command]
async fn give_back(shared: tauri::State<'_, Arc<Shared>>, space_id: u64) -> Result<Value, String> {
    hostapi_call(&shared, "ownership.giveBack", json!({ "spaceId": space_id }))
}

/// The person's name for a task window (host API `spaces.rename`; kept while the window lives).
#[tauri::command]
async fn rename_space(shared: tauri::State<'_, Arc<Shared>>, space_id: u64, label: String) -> Result<Value, String> {
    hostapi_call(&shared, "spaces.rename", json!({ "spaceId": space_id, "label": label }))
}

#[tauri::command]
async fn list_profiles(shared: tauri::State<'_, Arc<Shared>>) -> Result<Value, String> {
    hostapi_call(&shared, "profiles.list", json!({})).map(|r| r.get("profiles").cloned().unwrap_or(Value::Array(vec![])))
}

/// Role name of a profile (badge on its windows' cards, kept in profiles.json).
#[tauri::command]
async fn set_role(shared: tauri::State<'_, Arc<Shared>>, id: String, role: String) -> Result<Value, String> {
    hostapi_call(&shared, "profiles.setRole", json!({ "id": id, "role": role }))
}

/// A new name (profile) in "Manage names": its own Chrome profile, shown with that name on its windows' cards.
#[tauri::command]
async fn create_name(shared: tauri::State<'_, Arc<Shared>>, role: String) -> Result<Value, String> {
    hostapi_call(&shared, "profiles.create", json!({ "role": role }))
}

/// Sign-in helper list: sites and the person's own ticks per name (host API `login.sites`; no sign-in check).
#[tauri::command]
async fn login_sites(shared: tauri::State<'_, Arc<Shared>>) -> Result<Value, String> {
    hostapi_call(&shared, "login.sites", json!({}))
}

/// Opens the picked pages (`chrome` for the Google sign-in, or addresses the person added) as tabs of one window the person
/// controls (host API `login.open`).
#[tauri::command]
async fn login_open(shared: tauri::State<'_, Arc<Shared>>, profile_id: Option<String>, sites: Vec<Value>) -> Result<Value, String> {
    let mut p = json!({ "sites": sites });
    if let Some(id) = profile_id.filter(|s| !s.is_empty()) {
        p["profileId"] = json!(id);
    }
    hostapi_call(&shared, "login.open", p)
}

/// Site rules and their file state (host API `rules.get`).
#[tauri::command]
async fn rules_get(shared: tauri::State<'_, Arc<Shared>>) -> Result<Value, String> {
    hostapi_call(&shared, "rules.get", json!({}))
}

/// Replaces the site rules (host API `rules.set`); a loosening change waits for Approve in the Chrome window.
#[tauri::command]
async fn rules_set(shared: tauri::State<'_, Arc<Shared>>, rules: Value) -> Result<Value, String> {
    hostapi_call(&shared, "rules.set", rules)
}

/// Latest agent actions (host API `actions.recent`).
#[tauri::command]
async fn actions_recent(shared: tauri::State<'_, Arc<Shared>>, limit: Option<u32>) -> Result<Value, String> {
    hostapi_call(&shared, "actions.recent", json!({ "limit": limit.unwrap_or(100) }))
}

/// "Done": dates the sites the person marked now (host API `login.mark`; others keep their dates).
#[tauri::command]
async fn login_mark(shared: tauri::State<'_, Arc<Shared>>, profile_id: Option<String>, keys: Vec<String>, done: bool) -> Result<Value, String> {
    let mut p = json!({ "keys": keys, "done": done });
    if let Some(id) = profile_id.filter(|s| !s.is_empty()) {
        p["profileId"] = json!(id);
    }
    hostapi_call(&shared, "login.mark", p)
}

/// Drops sites from the sign-in helper's list (host API `login.forget`; the browser is not touched).
#[tauri::command]
async fn login_forget(shared: tauri::State<'_, Arc<Shared>>, profile_id: Option<String>, keys: Vec<String>) -> Result<Value, String> {
    let mut p = json!({ "keys": keys });
    if let Some(id) = profile_id.filter(|s| !s.is_empty()) {
        p["profileId"] = json!(id);
    }
    hostapi_call(&shared, "login.forget", p)
}

/// Older "Done": keeps the sites the person ticked (host API `login.done`).
#[tauri::command]
async fn login_done(shared: tauri::State<'_, Arc<Shared>>, profile_id: Option<String>, marked: Vec<String>) -> Result<Value, String> {
    let mut p = json!({ "marked": marked });
    if let Some(id) = profile_id.filter(|s| !s.is_empty()) {
        p["profileId"] = json!(id);
    }
    hostapi_call(&shared, "login.done", p)
}

/// The panel's language (settings → General → Language, or the system's): the tray menu and tooltip follow it.
#[tauri::command]
fn set_ui_lang(app: AppHandle, lang: String) {
    let Some(lang) = match_lang(&lang) else { return };
    *UI_LANG.lock().unwrap() = lang;
    let shared = app.state::<Arc<Shared>>();
    for (item, key) in shared.tray_items.lock().unwrap().iter() {
        let _ = item.set_text(tr(key));
    }
    // Off the main thread: the poll thread holds the tray locks while tray calls wait for the main thread.
    std::thread::spawn(move || {
        let shared = app.state::<Arc<Shared>>().inner().clone();
        let list = shared.waiting.lock().unwrap().clone();
        set_waiting(&app, list, true);
        refresh_tray(&shared, true);
    });
}

#[tauri::command]
async fn get_autostart() -> Result<bool, String> {
    Ok(blocking(autostart::enabled))
}

#[tauri::command]
async fn set_autostart(on: bool) -> Result<bool, String> {
    blocking(move || autostart::set(on))
}

fn with_busy<T>(app: &AppHandle, shown: &str, f: impl FnOnce(&str) -> T + Send + 'static) -> T
where
    T: Send + 'static,
{
    let shared = app.state::<Arc<Shared>>().inner().clone();
    shared.busy.store(true, Ordering::SeqCst);
    let mut s = shared.state.lock().unwrap().clone();
    s.state = shown.to_string();
    s.detail.clear();
    publish(app, s);
    let server = shared.server.clone();
    let out = blocking(move || f(&server));
    shared.busy.store(false, Ordering::SeqCst);
    let server = shared.server.clone();
    publish(app, blocking(move || daemon::probe(&server)));
    out
}

#[tauri::command]
async fn daemon_start(app: AppHandle) -> Result<DaemonState, String> {
    with_busy(&app, "starting", |server| daemon::start(server, daemon::prewarm_enabled()))
}

#[tauri::command]
async fn daemon_stop(app: AppHandle, force: bool) -> Result<daemon::StopResult, String> {
    Ok(with_busy(&app, "stopping", move |server| daemon::stop(server, force)))
}

#[tauri::command]
async fn daemon_restart(app: AppHandle, force: bool) -> Result<Value, String> {
    let stopped = with_busy(&app, "stopping", move |server| daemon::stop(server, force));
    if !stopped.stopped {
        return Ok(json!({ "stop": stopped }));
    }
    let started = with_busy(&app, "starting", |server| daemon::start(server, daemon::prewarm_enabled()))?;
    Ok(json!({ "stop": stopped, "state": started }))
}

/// What the settings sheet reads: saved values, keys with their values (first = default), the file, and the keys an
/// environment variable fixes (`locked`, tray UI bundle 2: shown as "set by an environment variable").
fn settings_view(saved: serde_json::Map<String, Value>) -> Value {
    let keys: Vec<Value> = daemon::SETTINGS.iter().map(|(k, v)| json!({ "key": k, "values": v, "default": v[0] })).collect();
    json!({ "saved": saved, "keys": keys, "file": paths::settings_file(), "locked": daemon::env_locked() })
}

#[tauri::command]
async fn get_settings() -> Result<Value, String> {
    Ok(settings_view(blocking(daemon::read_settings)))
}

#[tauri::command]
async fn set_setting(key: String, value: Option<String>) -> Result<Value, String> {
    blocking(move || daemon::write_setting(&key, value.as_deref())).map(Value::Object)
}

#[tauri::command]
async fn get_app_settings() -> Result<Value, String> {
    Ok(Value::Object(blocking(daemon::read_app_settings)))
}

#[tauri::command]
async fn set_app_setting(key: String, value: bool) -> Result<Value, String> {
    blocking(move || daemon::write_app_setting(&key, value)).map(Value::Object)
}

#[tauri::command]
async fn update(app: AppHandle, check_only: bool) -> Result<Value, String> {
    let (code, text) = blocking(move || {
        let args: &[&str] = if check_only { &["upgrade", "--check"] } else { &["upgrade"] };
        daemon::run_cli(args)
    })?;
    // a new version was installed: this app is the old program; the new one takes over (relaunch.rs)
    let restarting = !check_only && relaunch::installed_new(code, &text) && relaunch::relaunch_and_quit(&app).is_ok();
    Ok(json!({ "code": code, "output": text, "restarting": restarting }))
}

#[tauri::command]
async fn cli_version() -> Result<String, String> {
    blocking(|| daemon::run_cli(&["--version"])).map(|(_, t)| t)
}

#[tauri::command]
async fn open_logs() -> Result<(), String> {
    blocking(|| daemon::open_folder(&paths::logs_dir()))
}

/// Checks and screenshots only (`WWT_MENUBAR_DEBUG=1`): a line from the panel on stderr (layout audit).
#[tauri::command]
fn debug_log(msg: String) {
    if std::env::var("WWT_MENUBAR_DEBUG").as_deref() == Ok("1") {
        eprintln!("panel: {msg}");
    }
}

#[tauri::command]
fn hide_panel(app: AppHandle) {
    if let Some(w) = panel(&app) {
        let _ = w.hide();
    }
}

/// Addresses the panel may open in the default browser (`open_url`): only these, never one from the page.
const LINKS: &[(&str, &str)] = &[
    ("repo", "https://github.com/d2wolab/wwt-lite-releases#readme"),
    ("issues", "https://github.com/d2wolab/wwt-lite-releases/issues"),
    ("newIssue", "https://github.com/d2wolab/wwt-lite-releases/issues/new"),
    ("releases", "https://github.com/d2wolab/wwt-lite-releases/releases"),
    ("chrome", "https://www.google.com/chrome/"),
];

fn link(key: &str) -> Option<&'static str> {
    LINKS.iter().find(|(k, _)| *k == key).map(|(_, u)| *u)
}

/// Opens a known address (`key` from [`LINKS`]) in the default browser.
#[tauri::command]
fn open_url(key: String) -> Result<(), String> {
    let url = link(&key).ok_or_else(|| format!("unknown link: {key}"))?;
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(url).spawn();
    #[cfg(windows)]
    let r = {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).creation_flags(0x0800_0000).spawn()
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(url).spawn();
    r.map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    log::set_reason("quit from the panel");
    app.exit(0);
}

fn main() {
    // BTWIN_* -> WWT_* first (no threads yet); the daemon this app starts inherits both.
    paths::apply_env_aliases();
    // started by an older tray app after an update: it quits right away; wait until it has (relaunch.rs)
    relaunch::wait_for_predecessor();
    // `--print-state`: print what the app would use and the daemon state as JSON, then exit (no window).
    // Used by scripts/release/verify-install.mjs to check an installed app without a GUI.
    if std::env::args().any(|a| a == "--print-state") {
        let server = paths::server_name();
        let out = json!({
            "appVersion": env!("CARGO_PKG_VERSION"),
            "server": server,
            "dataRoot": paths::data_root(),
            "cli": daemon::cli(),
            "daemonProgram": daemon::daemon(),
            "daemon": daemon::probe(&server),
        });
        println!("{out}");
        return;
    }
    // logs/menubar.log: start, exit and why, panics, web view process failures (log.rs)
    log::init();
    let shared = Arc::new(Shared {
        server: paths::server_name(),
        state: Mutex::new(DaemonState { state: "stopped".into(), detail: String::new(), status: None }),
        busy: AtomicBool::new(false),
        hidden_at: Mutex::new(None),
        tray: Mutex::new(None),
        sampler: Mutex::new(usage::Sampler::new()),
        usage: Mutex::new(None),
        previews: AtomicBool::new(false),
        tray_items: Mutex::new(Vec::new()),
        waiting: Mutex::new(Vec::new()),
        tray_menu: Mutex::new(None),
        waiting_items: Mutex::new(Vec::new()),
        shown: Mutex::new(None),
        dark_bar: AtomicBool::new(taskbar_dark()),
        had_focus: AtomicBool::new(false),
    });
    let builder = tauri::Builder::default();
    // a web view's process that ended: reload it (macOS), or watch WebView2 for it (Windows) (webfail.rs)
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| webfail::on_web_content_terminated(webview));
    #[cfg(windows)]
    let builder = builder.on_page_load(|webview, _| webfail::watch(webview));
    builder
        .manage(shared.clone())
        .invoke_handler(tauri::generate_handler![
            get_state,
            refresh,
            list_spaces,
            show_space,
            take_over,
            give_back,
            rename_space,
            list_profiles,
            set_role,
            create_name,
            get_autostart,
            set_ui_lang,
            debug_log,
            set_autostart,
            daemon_start,
            daemon_stop,
            daemon_restart,
            get_settings,
            set_setting,
            get_app_settings,
            set_app_setting,
            login_sites,
            login_open,
            login_mark,
            login_forget,
            login_done,
            rules_get,
            rules_set,
            actions_recent,
            update,
            cli_version,
            open_logs,
            hide_panel,
            open_url,
            quit_app,
            bar::manager::bar_action,
            bar::manager::bar_size,
            bar::manager::bar_drag_start,
            bar::manager::bar_drag_move,
            bar::manager::bar_reset_place,
            bar::manager::bar_space,
            bar::manager::bar_send,
            bar::manager::bar_input,
            bar::manager::bar_debug,
            bar::manager::bar_test_drop,
            bar::manager::bar_chat,
            bar::manager::set_bar_chat,
            bar_lang
        ])
        .setup(move |app| {
            // "Open at login" that is on: point it at this copy of the app (an update or the move from
            // the 0.1.0-beta.1 folders changes the path). Nothing is turned on that was off.
            // (Windows: only when the login item belongs to this install; see autostart::refresh.)
            autostart::refresh();
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let open = MenuItem::with_id(app, "open", tr("tray.open"), true, None::<&str>)?;
            let logs = MenuItem::with_id(app, "logs", tr("tray.logs"), true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", tr("tray.quit"), true, None::<&str>)?;
            *shared.tray_items.lock().unwrap() = vec![(open.clone(), "tray.open"), (logs.clone(), "tray.logs"), (quit.clone(), "tray.quit")];
            let sep = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(app, &[&open, &logs, &sep, &quit])?;
            let first = daemon::probe(&shared.server);
            let first_look = look_of(&first.state, 0);
            let first_tip = tooltip_in(&ui_lang(), &first.state, 0);
            let dark = shared.dark_bar.load(Ordering::SeqCst);
            let tray = TrayIconBuilder::with_id("wwt-lite")
                .icon(tray_image(first_look, dark))
                .icon_as_template(cfg!(target_os = "macos"))
                .tooltip(&first_tip)
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_panel(app, None),
                    "logs" => {
                        let _ = daemon::open_folder(&paths::logs_dir());
                    }
                    "quit" => {
                        log::set_reason("quit from the tray menu");
                        app.exit(0)
                    }
                    // a waiting window: bring it to the front (host API `window.show`, as the panel's cards do)
                    id => {
                        if let Some(space_id) = id.strip_prefix("space:").and_then(|n| n.parse::<u64>().ok()) {
                            let server = app.state::<Arc<Shared>>().server.clone();
                            std::thread::spawn(move || {
                                let _ = ipc::hostapi(&server, "window.show", json!({ "spaceId": space_id }));
                            });
                        }
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if std::env::var("WWT_MENUBAR_DEBUG").as_deref() == Ok("1") {
                        eprintln!("tray event: {event:?}");
                    }
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, rect, .. } = event {
                        let app = tray.app_handle();
                        let scale = panel(app).and_then(|w| w.scale_factor().ok()).unwrap_or(1.0);
                        let pos = rect.position.to_physical::<f64>(scale);
                        let size = rect.size.to_physical::<f64>(scale);
                        toggle_panel(app, Some((pos, (size.width, size.height))));
                    }
                })
                .build(app)?;
            *shared.state.lock().unwrap() = first;
            *shared.tray.lock().unwrap() = Some(tray);
            *shared.tray_menu.lock().unwrap() = Some(menu);
            *shared.shown.lock().unwrap() = Some((first_look, dark, first_tip));
            if let Some(win) = panel(app.handle()) {
                let handle = app.handle().clone();
                win.on_window_event(move |e| {
                    // Windows sends this when the light/dark setting changes: the taskbar tone may have changed too
                    if let WindowEvent::ThemeChanged(_) = e {
                        let shared = handle.state::<Arc<Shared>>().inner().clone();
                        std::thread::spawn(move || check_taskbar(&shared));
                    }
                    if let WindowEvent::Focused(true) = e {
                        handle.state::<Arc<Shared>>().had_focus.store(true, Ordering::SeqCst);
                    }
                    if let WindowEvent::Focused(false) = e {
                        // WWT_MENUBAR_PIN=1 (checks and screenshots only): keep the panel up when it loses focus.
                        if pinned() || !handle.state::<Arc<Shared>>().had_focus.load(Ordering::SeqCst) {
                            return;
                        }
                        if let Some(w) = panel(&handle) {
                            let _ = w.hide();
                            *handle.state::<Arc<Shared>>().hidden_at.lock().unwrap() = Some(Instant::now());
                        }
                    }
                });
            }
            // WWT_MENUBAR_THEME=light|dark (checks and screenshots only): the panel's appearance regardless of
            // the system setting, so both looks can be captured without touching system preferences.
            if let (Some(win), Ok(theme)) = (panel(app.handle()), std::env::var("WWT_MENUBAR_THEME")) {
                let t = match theme.as_str() {
                    "dark" => Some(tauri::Theme::Dark),
                    "light" => Some(tauri::Theme::Light),
                    _ => None,
                };
                let _ = win.set_theme(t);
            }
            poll(app.handle().clone());
            // Floating bar windows over agent Chrome windows.
            bar::manager::start(app.handle(), paths::server_name());
            // "Keep ready" (default off): start the daemon and its Chrome now if they are not running.
            if daemon::prewarm_enabled() {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let server = handle.state::<Arc<Shared>>().server.clone();
                    if daemon::probe(&server).state == "stopped" {
                        let _ = daemon::start(&server, true);
                    }
                });
            }
            // `--open` (or WWT_MENUBAR_OPEN=1) shows the panel at start: handy for a first run and for checks.
            if std::env::args().any(|a| a == "--open") || std::env::var("WWT_MENUBAR_OPEN").as_deref() == Ok("1") {
                show_panel(app.handle(), None);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("menu bar app")
        .run(|_app, event| match event {
            // Closing the panel never quits the app; only the menu's quit does.
            tauri::RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
            tauri::RunEvent::ExitRequested { code: Some(c), .. } => log::line(&format!("exit requested code={c}")),
            tauri::RunEvent::Exit => log::exiting(None),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::{look_of, match_lang, place_panel, reg_dword, settings_view, tooltip_in, tr, waiting_of, Look};
    use serde_json::json;

    #[test]
    fn settings_view_lists_env_locked_keys() {
        std::env::set_var("WWT_SHOW_WINDOW", "1");
        let v = settings_view(serde_json::Map::new());
        std::env::remove_var("WWT_SHOW_WINDOW");
        assert!(v["locked"].as_array().unwrap().iter().any(|k| k == "WWT_SHOW_WINDOW"), "{v}");
        assert!(v["keys"].as_array().unwrap().iter().any(|k| k["key"] == "WWT_UI_GRID" && k["default"] == "1"), "grid on by default");
        assert!(v.get("saved").is_some() && v.get("file").is_some(), "existing fields stay");
    }

    #[test]
    fn tray_look_for_every_state_and_count() {
        // precedence: error > your turn > running > off; windows only count while the engine runs
        let table = [
            ("error", 0, Look::Error),
            ("error", 2, Look::Error),
            ("running", 0, Look::Running),
            ("running", 1, Look::Turn),
            ("running", 5, Look::Turn),
            ("starting", 0, Look::Off),
            ("starting", 1, Look::Off),
            ("stopping", 1, Look::Off),
            ("stopped", 0, Look::Off),
            ("stopped", 3, Look::Off),
            ("", 0, Look::Off),
        ];
        for (daemon, n, want) in table {
            assert_eq!(look_of(daemon, n), want, "{daemon} with {n} waiting");
        }
    }

    #[test]
    fn tooltip_counts_waiting_windows() {
        assert_eq!(tooltip_in("en", "running", 0), "BrowserTwin · running");
        assert_eq!(tooltip_in("en", "running", 1), "BrowserTwin · 1 window is waiting for you");
        assert_eq!(tooltip_in("en", "running", 3), "BrowserTwin · 3 windows are waiting for you");
        assert_eq!(tooltip_in("ko", "running", 1), "BrowserTwin · 창 1개가 기다려요");
        assert_eq!(tooltip_in("ko", "running", 4), "BrowserTwin · 창 4개가 기다려요");
        assert_eq!(tooltip_in("ko", "error", 4), "BrowserTwin · 오류");
        assert_eq!(tooltip_in("en", "stopped", 2), "BrowserTwin · off");
        assert_eq!(tooltip_in("de", "running", 2), "BrowserTwin · 2 Fenster warten auf dich");
        // a language that is not there falls back to English
        assert_eq!(tooltip_in("xx", "running", 2), "BrowserTwin · 2 windows are waiting for you");
    }

    #[test]
    fn waiting_windows_are_agent_windows_handed_to_the_person() {
        let spaces = vec![
            json!({ "id": 1, "createdBy": "agent", "ownership": "agent", "label": "busy" }),
            json!({ "id": 2, "createdBy": "agent", "ownership": "agentDelegatedToUser", "label": "Expense report", "caller": "Claude Code" }),
            json!({ "id": 3, "createdBy": "user", "ownership": "agentDelegatedToUser", "label": "mine" }),
            json!({ "id": 4, "createdBy": "agent", "ownership": "agentDelegatedToUser", "name": "s4", "activeTargetId": "b",
                    "tabs": [{ "targetId": "a", "title": "First" }, { "targetId": "b", "title": "Sign in" }] }),
            json!({ "id": 5, "createdBy": "agent", "ownership": "agentDelegatedToUser", "label": "x".repeat(60) }),
            json!({ "id": 6, "createdBy": "agent", "ownership": "agentDelegatedToUser" }),
        ];
        let w = waiting_of(&spaces);
        assert_eq!(w.iter().map(|w| w.id).collect::<Vec<_>>(), vec![2, 4, 5, 6]);
        assert_eq!((w[0].name.as_str(), w[0].app.as_str()), ("Expense report", "Claude Code"));
        assert_eq!(w[1].name, "Sign in", "front tab title when there is no label");
        assert_eq!(w[2].name.chars().count(), 40);
        assert_eq!(w[3].name, "#6");
    }

    #[test]
    fn only_listed_links_open() {
        assert_eq!(super::link("chrome"), Some("https://www.google.com/chrome/"));
        assert!(super::LINKS.iter().all(|(_, u)| u.starts_with("https://")));
        assert_eq!(super::link("https://evil.example"), None);
        assert!(super::open_url("file:///etc/passwd".into()).is_err());
    }

    #[test]
    fn taskbar_tone_from_reg_query() {
        let out = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\r\n    SystemUsesLightTheme    REG_DWORD    0x0\r\n\r\n";
        assert_eq!(reg_dword(out), Some(0));
        assert_eq!(reg_dword("    SystemUsesLightTheme    REG_DWORD    0x1"), Some(1));
        assert_eq!(reg_dword("ERROR: not found"), None);
    }

    #[test]
    fn locales_map_to_our_languages() {
        assert_eq!(match_lang("ko_KR.UTF-8").as_deref(), Some("ko"));
        assert_eq!(match_lang("zh_TW").as_deref(), Some("zh-Hant"));
        assert_eq!(match_lang("zh-Hans-CN").as_deref(), Some("zh-Hans"));
        assert_eq!(match_lang("pt_PT").as_deref(), Some("pt-BR"));
        assert_eq!(match_lang("th-TH").as_deref(), Some("th"));
        assert_eq!(match_lang("C"), None);
        assert_eq!(match_lang("sv_SE"), None);
        assert!(tr("tray.open").len() > 2, "English fallback");
    }

    #[test]
    fn panel_below_a_top_menu_bar_and_above_a_bottom_taskbar() {
        // macOS: 1512×949 work area under a 33 px menu bar, icon at the top right.
        assert_eq!(place_panel(Some((1300.0, 0.0, 36.0, 33.0)), (340.0, 600.0), (0.0, 33.0, 1512.0, 949.0)), (1148.0, 37.0));
        // Windows: taskbar at the bottom, icon near the right end.
        assert_eq!(place_panel(Some((1800.0, 1040.0, 24.0, 40.0)), (340.0, 600.0), (0.0, 0.0, 1920.0, 1040.0)), (1580.0, 436.0));
    }

    #[test]
    fn panel_stays_on_its_monitor() {
        // Icon at the far right edge: clamped to the right edge of the work area, not past it.
        assert_eq!(place_panel(Some((1900.0, 1045.0, 20.0, 30.0)), (340.0, 600.0), (0.0, 0.0, 1920.0, 1040.0)).0, 1580.0);
        // Second monitor left of the main one (negative x): stays there, not pulled to 0.
        let (x, _) = place_panel(Some((-300.0, 1050.0, 24.0, 30.0)), (340.0, 600.0), (-1920.0, 0.0, 1920.0, 1040.0));
        assert_eq!(x, -458.0);
        // No icon position: tray corner of the work area.
        let (x, y) = place_panel(None, (340.0, 600.0), (0.0, 0.0, 1920.0, 1040.0));
        assert!(x == 1572.0 && (y == 8.0 || y == 432.0));
    }
}
