//! Bar windows' life: one thread long-polls the daemon (`bar.poll`) and keeps one bar window
//! per agent task space with a Chrome window; another ticks every [`TRACK_MS`] to follow those windows natively.
//!
//! - The bar screen (`ui/bar.html`) gets `bar:space` with its `BarSpace` and calls back `bar_action`, `bar_size`,
//!   `bar_drag_start`; commands go to the daemon on short connections (`ipc::hostapi`).
//! - Placement: [`super::place`]. A place the person dragged the bar to is kept per profile in `bar-placement.json`.
//! - `WWT_FLOATING_BAR=0` turns it off (the in-page bar stays as before).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use super::place::{frame, save_after_drag, Frame, Rect, Saved};
use super::{attacher, canvas_for, Attach, Canvas, ChromeWindowRef, Tracked, WindowState, CANVAS};
use crate::{ipc, paths};

/// How often bars followed their Chrome window before the fast pace (`WWT_BAR_FAST=0`; ms).
pub const TRACK_MS: u64 = 150;
/// Look this often for a while after anything changed (ms) …
pub const FAST_MS: u64 = 16;
/// … that while (ms) …
pub const BUSY_MS: u64 = 1000;
/// … and this often when all is quiet (ms). OS events (app activated) wake the loop at once. On Windows the event
/// hook (attach_win) wakes it for every move, restack and foreground change, so a quiet look is only a safety net.
#[cfg(not(windows))]
pub const QUIET_MS: u64 = 33;
/// Windows: the event hook (attach_win) wakes the loop for every move, restack and show/hide of a watched window, so the
/// quiet look is only a safety net for a missed event (150 ms took 0.6-1 % of a core per bar while nothing happened).
#[cfg(windows)]
pub const QUIET_MS: u64 = 500;

/// The fast pace: activation events, 33 / 250 ms looks, bars hidden while their window moves. `WWT_BAR_FAST=0` goes
/// back to a plain 150 ms look (for comparison).
pub fn fast() -> bool {
    static FAST: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *FAST.get_or_init(|| std::env::var("WWT_BAR_FAST").map(|v| v != "0").unwrap_or(true))
}

/// When no bar's Chrome is the frontmost app and nothing changed for [`BUSY_MS`], look only this often (ms; macOS):
/// the person is in another app, so a bar can wait a little; activation of Chrome wakes the loop at once anyway.
pub const IDLE_MS: u64 = 250;

/// The quiet look (ms): [`QUIET_MS`] while a bar's Chrome is in front, else [`IDLE_MS`]. `WWT_BAR_QUIET_MS` sets it
/// (tests: measure the Chrome-in-front pace while the screen is locked and no app can come forward).
fn quiet_pace(bars: &Bars) -> u64 {
    static FORCED: std::sync::OnceLock<Option<u64>> = std::sync::OnceLock::new();
    if let Some(ms) = *FORCED.get_or_init(|| std::env::var("WWT_BAR_QUIET_MS").ok().and_then(|v| v.parse().ok())) {
        return ms;
    }
    #[cfg(target_os = "macos")]
    {
        let front = super::attach_mac::front_pid();
        let chrome_front = bars.bars.lock().map(|m| m.values().any(|b| chrome_of(&b.space).is_some_and(|c| c.pid as i32 == front))).unwrap_or(true);
        if chrome_front {
            QUIET_MS
        } else {
            IDLE_MS
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = bars;
        QUIET_MS
    }
}
/// How long one `bar.poll` may wait (ms).
const POLL_WAIT_MS: u64 = 8000;
/// Height of Chrome's own tab strip and toolbar (DIP): the bar stays below it.
pub const CHROME_TOP: f64 = 88.0;
/// The bar's starting size (DIP); the screen reports its real size with `bar_size`.
const START_SIZE: (f64, f64) = (380.0, 52.0);

/// `WWT_BAR_DEBUG=1`: one stderr line per poll answer, bar created / closed / hidden / shown (tests, field reports).
pub(crate) fn debug(line: impl FnOnce() -> String) {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    if *ON.get_or_init(|| std::env::var("WWT_BAR_DEBUG").map(|v| v == "1").unwrap_or(false)) {
        eprintln!("[bar {}] {}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0), line());
    }
}

/// Whether the engine wants the product's own display: `bar.poll` says `display: false` when
/// it runs without it (`WWT_DISPLAY=0`). Then no bar is drawn and the tray shows no waiting signal.
static ENGINE_DISPLAY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// See [`ENGINE_DISPLAY`].
pub fn engine_display() -> bool {
    ENGINE_DISPLAY.load(std::sync::atomic::Ordering::Relaxed)
}

/// Off with `WWT_FLOATING_BAR=0` (or `BTWIN_FLOATING_BAR=0`, aliased at start).
pub fn enabled() -> bool {
    std::env::var("WWT_FLOATING_BAR").map(|v| v != "0").unwrap_or(true)
}

struct Bar {
    window: WebviewWindow,
    attach: Box<dyn Attach + Send>,
    space: Value,
    profile: String,
    chrome: Rect,
    /// The whole bar window (logical).
    size: (f64, f64),
    /// Height of its bar row (the part that stays put when the card opens) …
    row: f64,
    /// … and whether the rest of the window is below the row (`true`) or above it.
    down: bool,
    /// The room last told to the screen (`bar:room`): above and below the row, and the page area's height (`win`, the
    /// card is about 45 % of it).
    room_sent: Option<(i64, i64, i64)>,
    /// Canvas mode ([`Attach::canvas`]): the window keeps `cv`'s size, the bar row's top is `cv.up` from its top, and
    /// only `part` (what the screen draws, from the window's top left) is shown. `size` is then `part`'s size. `cv`
    /// follows the monitor ([`canvas_for`]) and changes only while nothing is shown.
    canvas: bool,
    cv: Canvas,
    part: Rect,
    /// Set while the person drags the bar; the place is saved once the moves stop.
    dragging: Option<Instant>,
    /// Where the bar window was (logical top left) when a drag the app moves itself began (macOS, [`bar_drag_move`]).
    drag_from: Option<(f64, f64)>,
    /// The window state the daemon last reported (macOS: full screen changes how the bar joins spaces).
    state: WindowState,
    /// Where a dragged place is kept: `"<profile>:<window>"` (falls back to the profile's).
    place_key: String,
    /// The messages last sent to the page (sent again only when they change).
    messages_sent: Option<Vec<Value>>,
    /// The vanishing chat: the pieces of the window that draw and take clicks (logical, from its top left);
    /// empty: all of it.
    pieces: Vec<Rect>,
}

/// Sends an event to this bar's screen only. `emit` reaches every web view of the app (Tauri 2: "to all targets"): with
/// one bar per Chrome window, each bar showed whichever space's `bar:space` came last (space B's bar on
/// space C's window), and took the others' messages, visibility and room.
fn tell<S: serde::Serialize + Clone>(b: &Bar, event: &str, payload: S) {
    let _ = b.window.emit_to(tauri::EventTarget::webview_window(b.window.label()), event, payload);
}

/// Shared state of the bar windows.
#[derive(Default)]
pub struct Bars {
    /// Keyed `"<space>-<window>"`: one bar per Chrome window a space has tabs in.
    bars: Mutex<HashMap<String, Bar>>,
    saved: Mutex<HashMap<String, Saved>>,
    /// Last native move of each bar window. Its own lock, never held while asking the main thread anything, so the
    /// window-moved handler (main thread) can always take it.
    moves: Mutex<HashMap<String, Instant>>,
    /// Look fast until then.
    busy_until: Mutex<Option<Instant>>,
}

fn label(key: &str) -> String {
    format!("bar-{key}")
}

/// One view per Chrome window of a `BarSpace`: the space as it is, with `window` = that window, `windowTabs` = the
/// space's tabs in it, `windowCount` = how many windows the space spans, `barKey` = `"<space>-<window>"`. A daemon
/// without `windows` gives one view of `window`.
pub fn per_window(space: &Value) -> Vec<Value> {
    let Some(id) = space.get("id").and_then(Value::as_u64) else { return vec![] };
    let list: Vec<Value> = match space.get("windows").and_then(Value::as_array) {
        Some(ws) if !ws.is_empty() => ws.clone(),
        _ => space.get("window").cloned().into_iter().collect(),
    };
    let count = list.len();
    list.into_iter()
        .map(|w| {
            let win = w.get("windowId").and_then(Value::as_u64).unwrap_or(0);
            let mut v = space.clone();
            let tabs = w.get("tabs").cloned().unwrap_or(Value::Array(vec![]));
            let mut bounds = w.clone();
            if let Some(o) = bounds.as_object_mut() {
                o.remove("tabs");
            }
            if let Some(o) = v.as_object_mut() {
                o.insert("window".into(), bounds);
                o.insert("windowTabs".into(), tabs);
                o.insert("windowCount".into(), json!(count));
                o.insert("barKey".into(), json!(format!("{id}-{win}")));
                o.remove("windows");
            }
            v
        })
        .collect()
}

fn placement_file() -> std::path::PathBuf {
    paths::data_root().join("bar-placement.json")
}


/// Starts the two threads. Call once from `setup`.
pub fn start(app: &AppHandle, server: String) -> Arc<Bars> {
    let bars = Arc::new(Bars::default());
    if let Ok(text) = std::fs::read_to_string(placement_file()) {
        if let Ok(map) = serde_json::from_str::<HashMap<String, Saved>>(&text) {
            *bars.saved.lock().unwrap() = map;
        }
    }
    app.manage(bars.clone());
    if !enabled() {
        return bars;
    }
    {
        let app = app.clone();
        let bars = bars.clone();
        std::thread::spawn(move || poll_loop(app, bars, server));
    }
    {
        let app = app.clone();
        let bars = bars.clone();
        #[cfg(target_os = "macos")]
        if fast() {
            super::attach_mac::watch_activation();
        }
        std::thread::spawn(move || loop {
            // at once when an OS event nudges (Windows: attach_win's event hook; macOS: app activated), else every
            // FAST_MS for a second after a change and QUIET_MS when quiet (WWT_BAR_FAST=0: every TRACK_MS)
            #[cfg(target_os = "macos")]
            let burst = fast() && super::attach_mac::in_activation_burst();
            #[cfg(not(target_os = "macos"))]
            let burst = false;
            let pace = if !fast() {
                TRACK_MS
            } else if burst {
                // macOS, just after an app was activated: its windows come over the bars a little later; look every
                // frame (wait_nudge caps it at 8 ms) until they have (attach_mac::ACTIVATION_BURST_MS)
                1
            } else if cfg!(not(windows)) && bars.busy_until.lock().unwrap().is_some_and(|t| Instant::now() < t) {
                // (Windows: no fast pace; the event hook wakes the loop at once for each change)
                FAST_MS
            } else {
                quiet_pace(&bars)
            };
            super::wait_nudge(Duration::from_millis(pace));
            let t = Instant::now();
            track_all(&app, &bars);
            let ms = t.elapsed().as_millis();
            #[cfg(target_os = "macos")]
            if burst {
                // which look after an activation notice first sees the bars covered
                debug(|| format!("look at +{} ms after app activated took {ms} ms", super::attach_mac::since_activation().map_or(0, |d| d.as_millis()).saturating_sub(ms)));
            }
            if ms >= 8 {
                debug(|| format!("look took {ms} ms"));
            }
        });
    }
    bars
}

fn poll_loop(app: AppHandle, bars: Arc<Bars>, server: String) {
    loop {
        let Ok((mut conn, _)) = ipc::Conn::open(&server, "hostapi", Duration::from_millis(POLL_WAIT_MS + 4000)) else {
            close_all(&bars);
            std::thread::sleep(Duration::from_secs(2));
            continue;
        };
        let mut seq: Option<u64> = None;
        loop {
            let params = match seq {
                Some(s) => json!({ "seq": s, "waitMs": POLL_WAIT_MS }),
                None => json!({}),
            };
            match conn.call("bar.poll", params) {
                Ok(r) => {
                    seq = r.get("seq").and_then(Value::as_u64);
                    // an engine without the product's display gets no bars (an app that embeds it draws its own)
                    let display = r.get("display").and_then(Value::as_bool) != Some(false);
                    ENGINE_DISPLAY.store(display, std::sync::atomic::Ordering::Relaxed);
                    let spaces = if display { r.get("spaces").and_then(Value::as_array).cloned().unwrap_or_default() } else { Vec::new() };
                    let messages = if display { r.get("messages").and_then(Value::as_array).cloned().unwrap_or_default() } else { Vec::new() };
                    debug(|| format!("poll seq {seq:?}: {} spaces", spaces.len()));
                    sync(&app, &bars, &spaces);
                    debug(|| "synced".into());
                    send_messages(&bars, &messages);
                }
                Err(_) => break, // daemon gone or restarted: reconnect
            }
        }
        close_all(&bars);
        std::thread::sleep(Duration::from_secs(1));
    }
}

/// Which spaces get a bar: the agent's, while the agent or the person works in them, with a known window.
pub fn wants_bar(space: &Value) -> bool {
    let own = space.get("ownership").and_then(Value::as_str).unwrap_or("");
    space.get("createdBy").and_then(Value::as_str) == Some("agent") && (own == "agent" || own == "agentDelegatedToUser") && space.get("window").is_some()
}

/// Chrome window of a `BarSpace` (`window` + `pid`).
pub fn chrome_of(space: &Value) -> Option<ChromeWindowRef> {
    let w = space.get("window")?;
    let n = |k: &str| w.get(k).and_then(Value::as_f64);
    let state = match w.get("state").and_then(Value::as_str) {
        Some("minimized") => WindowState::Minimized,
        Some("maximized") => WindowState::Maximized,
        Some("fullscreen") => WindowState::Fullscreen,
        _ => WindowState::Normal,
    };
    let bounds = Rect { x: n("left")?, y: n("top")?, w: n("width")?, h: n("height")? };
    Some(ChromeWindowRef { pid: space.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32, bounds, screen: None, state })
}

fn sync(app: &AppHandle, bars: &Arc<Bars>, spaces: &[Value]) {
    // one bar per (space, window): a window that no longer holds a tab of the space loses its bar
    let views: Vec<Value> = spaces.iter().filter(|s| wants_bar(s)).flat_map(per_window).collect();
    let wanted: HashMap<String, &Value> = views.iter().filter_map(|v| Some((v.get("barKey")?.as_str()?.to_string(), v))).collect();
    let mut map = bars.bars.lock().unwrap();
    // gone
    let gone: Vec<String> = map.keys().filter(|k| !wanted.contains_key(*k)).cloned().collect();
    for key in gone {
        if let Some(b) = map.remove(&key) {
            debug(|| format!("bar {key} closed"));
            drop_bar(b);
        }
    }
    // where each window is in the OS window list (macOS: a scale and an offset from the daemon's bounds), per Chrome
    let mut screen: HashMap<String, ChromeWindowRef> = HashMap::new();
    let mut by_pid: HashMap<u32, Vec<(String, ChromeWindowRef)>> = HashMap::new();
    for (key, s) in &wanted {
        if let Some(c) = chrome_of(s) {
            by_pid.entry(c.pid).or_default().push((key.clone(), c));
        }
    }
    for (pid, list) in by_pid {
        let rects: Vec<Rect> = list.iter().map(|(_, c)| c.bounds).collect();
        for ((id, c), r) in list.into_iter().zip(super::screen_bounds(pid, &rects)) {
            screen.insert(id, ChromeWindowRef { screen: r, ..c });
        }
    }
    for (key, s) in wanted {
        let Some(chrome) = screen.get(&key).copied() else { continue };
        if let Some(b) = map.get_mut(&key) {
            // only what changed reaches the pages (each emit runs script in the page and wakes its JavaScript heap)
            if b.space != *s {
                b.space = s.clone();
                debug(|| format!("bar {key} space ownership {} tabs here {}", s.get("ownership").and_then(Value::as_str).unwrap_or("?"), s.get("windowTabs").and_then(Value::as_array).map_or(0, |a| a.len())));
                tell(b, "bar:space", s);
            }
            // macOS: a new window state alone (full screen: the look may have followed the bounds already) attaches
            // again too, so the bar joins the full-screen space (attach_mac `spaces`)
            let state_changed = cfg!(target_os = "macos") && b.state != chrome.state;
            b.state = chrome.state;
            if (differs(b.chrome, chrome.bounds) || state_changed) && b.dragging.is_none() {
                b.chrome = chrome.bounds;
                // Attach again: the window the bar was attached to may not be this space's. Several spaces' windows of
                // one Chrome open at the same default place; a bar attached while they all had the same bounds could take
                // another space's window as its owner (Windows: three spaces side by side, two bars owned by one window).
                b.attach.reattach(&b.window, &chrome);
                reposition(b, &bars.saved.lock().unwrap());
            }
            continue;
        }
        debug(|| format!("bar {key}: creating"));
        let attach = attacher();
        let canvas = attach.canvas();
        // canvas: sized to the monitor of the Chrome window (the card is up to 70 % of it)
        let cv = if canvas { canvas_of(work_area(app, chrome.bounds)) } else { CANVAS };
        if canvas {
            debug(|| format!("bar {key}: canvas {cv:?}"));
        }
        let Ok(window) = create(app, &key, if canvas { Some(cv) } else { None }) else { continue };
        // canvas: nothing shows until the screen says what it draws (an empty part)
        let part = Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 };
        let mut b = Bar { window, attach, space: s.clone(), profile: s.get("profileId").and_then(Value::as_str).unwrap_or("default").to_string(), place_key: place_key(s), chrome: chrome.bounds, size: START_SIZE, row: START_SIZE.1, down: false, room_sent: None, canvas, cv, part, dragging: None, drag_from: None, state: chrome.state, messages_sent: None, pieces: Vec::new() };
        if canvas {
            b.attach.show_part(&b.window, part, &[]);
        }
        reposition(&mut b, &bars.saved.lock().unwrap());
        let _ = b.attach.attach(&b.window, &chrome);
        // Canvas: the window region is set (empty) and the window placed before it shows, so nothing of it is drawn or
        // takes a click until the screen's first part (it knows the canvas from its URL, so its first report carries the
        // part). Kept hidden until then instead, the hidden page's timers were slowed so much that a tab split off got its
        // bar 8 s late (lifecycle). The window's rect is the whole canvas meanwhile: tools read the region's box, and an
        // empty region is "nothing shown".
        if chrome.state != WindowState::Minimized {
            let _ = b.window.show();
        }
        tell(&b, "bar:space", s);
        map.insert(key, b);
    }
}

/// The key a bar's dragged place is kept under: per window, `"<profile>:<windowId>"`.
fn place_key(view: &Value) -> String {
    let profile = view.get("profileId").and_then(Value::as_str).unwrap_or("default");
    let win = view.get("window").and_then(|w| w.get("windowId")).and_then(Value::as_u64).unwrap_or(0);
    format!("{profile}:{win}")
}

/// The remembered place for a bar: its window's, else its profile's.
fn saved_for<'a>(b: &Bar, saved: &'a HashMap<String, Saved>) -> Option<&'a Saved> {
    saved.get(&b.place_key).or_else(|| saved.get(&b.profile))
}

/// More than 2 pt apart (fitted bounds never match the window list to the last fraction).
fn differs(a: Rect, b: Rect) -> bool {
    (a.x - b.x).abs() + (a.y - b.y).abs() + (a.w - b.w).abs() + (a.h - b.h).abs() > 2.0
}

/// Tells the bar page whether it is on screen: a hidden page stops its animations (`bar:visible`).
fn visible(b: &Bar, on: bool) {
    tell(b, "bar:visible", on);
}

/// Messages that belong to a bar's list: about its space, or about none (newest [`MESSAGES_SHOWN`]); every bar of a
/// space gets the same.
pub fn messages_for(id: u64, messages: &[Value]) -> Vec<Value> {
    let mine: Vec<Value> = messages.iter().filter(|m| m.get("spaceId").and_then(Value::as_u64).map_or(true, |s| s == id)).cloned().collect();
    mine[mine.len().saturating_sub(MESSAGES_SHOWN)..].to_vec()
}

/// Messages a bar's list keeps.
pub const MESSAGES_SHOWN: usize = 30;

fn send_messages(bars: &Arc<Bars>, messages: &[Value]) {
    for b in bars.bars.lock().unwrap().values_mut() {
        let id = b.space.get("id").and_then(Value::as_u64).unwrap_or(0);
        let mine = messages_for(id, messages);
        if b.messages_sent.as_ref() != Some(&mine) {
            tell(b, "bar:messages", &mine);
            b.messages_sent = Some(mine);
        }
    }
}

fn drop_bar(mut b: Bar) {
    b.attach.detach(&b.window);
    let res = b.window.close();
    debug(|| format!("{} close {res:?}", b.window.label()));
}

fn create(app: &AppHandle, key: &str, canvas: Option<Canvas>) -> tauri::Result<WebviewWindow> {
    let size = canvas.map_or(START_SIZE, |c| (c.w, c.h));
    // WWT_BAR_SELFTEST (tests): "input" — the screen opens its message box by itself and reports whether it has the
    // keyboard; "folddrag" — it folds, is dropped outside its window as a drag would, and unfolds
    let selftest = match std::env::var("WWT_BAR_SELFTEST").as_deref() {
        Ok("input") => "&selftest=input",
        Ok("folddrag") => "&selftest=folddrag",
        Ok("openclose") => "&selftest=openclose",
        Ok("passthrough") => "&selftest=passthrough",
        // approval options (a real-Chrome test only): the screen presses its own approve / cancel / "go there" buttons
        // in a fixed order. Never with the person's daemon: only with the test's own server name (wwt-g206-…)
        Ok("g206") if std::env::var("WWT_MENUBAR_SERVER").is_ok_and(|s| s.starts_with("wwt-g206-")) => "&selftest=g206",
        _ => "",
    };
    // canvas mode: the screen knows the canvas from the start (its first size report then carries the part it draws)
    let query = canvas.map_or(String::new(), |c| format!("&canvas={},{},{}", c.w, c.up, c.h));
    let mut builder = WebviewWindowBuilder::new(app, label(key), WebviewUrl::App(format!("bar.html?bar={key}{selftest}{query}").into()));
    if canvas.is_some() {
        // A canvas is taller than the screen (room for a card 70 % of the monitor above and below the row).
        // Windows keeps a window within the screen's size (WM_GETMINMAXINFO's default ptMaxTrackSize) unless it is
        // told otherwise; tao answers that message with this limit.
        builder = builder.max_inner_size(8000.0, 16000.0);
    }
    let w = builder
        .title("BrowserTwin")
        .inner_size(size.0, size.1)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .accept_first_mouse(true)
        .visible(false)
        .build()?;
    let app2 = app.clone();
    let key = key.to_string();
    w.on_window_event(move |e| {
        if let WindowEvent::Moved(_) = e {
            if let Some(bars) = app2.try_state::<Arc<Bars>>() {
                // Never the `bars` lock here: this runs on the main thread, and the poll thread holds that lock while it
                // asks the main thread about the window (a move the app itself made would otherwise stop both for good;
                // seen on Windows: the bar was created and placed but never attached or shown). `moves` is never held
                // across such a call.
                bars.moves.lock().unwrap().insert(key.clone(), Instant::now());
            }
        }
    });
    Ok(w)
}

/// Work area of the monitor the Chrome window is on (logical), or a large default. The monitor list is read at most
/// every 2 s (each read is a main-thread round trip, too slow for every look of a moving window).
fn work_area(app: &AppHandle, chrome: Rect) -> Rect {
    static MONITORS: Mutex<Option<(Instant, Vec<tauri::Monitor>)>> = Mutex::new(None);
    let monitors = {
        let mut m = MONITORS.lock().unwrap();
        match m.as_ref() {
            Some((t, list)) if t.elapsed() < Duration::from_secs(2) => list.clone(),
            _ => {
                let list = app.available_monitors().unwrap_or_default();
                *m = Some((Instant::now(), list.clone()));
                list
            }
        }
    };
    // the monitor with the largest part of the window (a window over two monitors; place::monitor_for)
    let list: Vec<(Rect, Rect)> = monitors
        .iter()
        .map(|m| {
            let s = m.scale_factor();
            let (p, z, a) = (m.position(), m.size(), m.work_area());
            (
                Rect { x: p.x as f64 / s, y: p.y as f64 / s, w: z.width as f64 / s, h: z.height as f64 / s },
                Rect { x: a.position.x as f64 / s, y: a.position.y as f64 / s, w: a.size.width as f64 / s, h: a.size.height as f64 / s },
            )
        })
        .collect();
    super::place::monitor_for(chrome, &list).unwrap_or(Rect { x: -100_000.0, y: -100_000.0, w: 200_000.0, h: 200_000.0 })
}

/// The canvas for the monitor of this work area ([`canvas_for`]); the smallest one when the monitor is not known.
fn canvas_of(work: Rect) -> Canvas {
    if work.h > 20_000.0 {
        CANVAS
    } else {
        canvas_for(work.h)
    }
}

/// The Chrome window as it is seen (see `Attach::inset`) and the toolbar height inside it.
fn seen(b: &Bar) -> (Rect, f64) {
    let (il, it, ir, ib) = b.attach.inset();
    (Rect { x: b.chrome.x + il, y: b.chrome.y + it, w: (b.chrome.w - il - ir).max(1.0), h: (b.chrome.h - it - ib).max(1.0) }, CHROME_TOP - it)
}

fn reposition(b: &mut Bar, saved: &HashMap<String, Saved>) {
    place_bar(b, saved, false);
}

/// Places the bar window by its row (`frame`): the row where the rules put it, the card above or below it. `resize`:
/// the window's size changed as well; it is set in the same step as its place (Windows: one SetWindowPos), so the row
/// never shows anywhere else, not even for one frame.
fn place_bar(b: &mut Bar, saved: &HashMap<String, Saved>, resize: bool) -> Frame {
    let work = work_area(b.window.app_handle(), b.chrome);
    let (seen, top) = seen(b);
    let f = frame(seen, top, b.size, b.row, b.down, saved_for(b, saved), work);
    debug(|| format!("{} place ({}, {}) size {:?} row {} down {} in {:?} work {:?} room {}/{}", b.window.label(), f.x, f.y, b.size, b.row, b.down, seen, work, f.above, f.below));
    // the page area's height: the screen's card is about 45 % of it
    let win = super::place::intersect(super::place::content(seen, top), work).h;
    if b.canvas {
        // The canvas follows the monitor. A new one is set with nothing shown: the region is emptied first, so
        // the frame WebView2 shows from before the resize is not seen; the screen is told the new canvas and
        // shows its part again once it has drawn it there (a part that grows waits for its frame, bar.js report).
        let want = canvas_of(work);
        if want != b.cv && b.dragging.is_none() {
            debug(|| format!("{} canvas {:?} -> {:?}", b.window.label(), b.cv, want));
            let empty = Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 };
            b.attach.show_part(&b.window, empty, &[]);
            b.part = empty;
            b.cv = want;
            let (x, y) = (f.x + b.size.0 / 2.0 - want.w / 2.0, f.row_y - want.up);
            if !b.attach.place_at(&b.window, x, y, Some((want.w, want.h))) {
                let _ = b.window.set_size(LogicalSize::new(want.w, want.h));
                let _ = b.window.set_position(LogicalPosition::new(x, y));
            }
            b.room_sent = None;
        }
        // the window never resizes: placed so that the row is where the rules say; the shown part is cut to the room
        let (x, y) = (f.x + b.size.0 / 2.0 - b.cv.w / 2.0, f.row_y - b.cv.up);
        let area = super::place::content(seen, top);
        let (l, t) = ((x + b.part.x).max(area.x.max(work.x)), (y + b.part.y).max(area.y.max(work.y)));
        let r = (x + b.part.x + b.part.w).min((area.x + area.w).min(work.x + work.w));
        let btm = (y + b.part.y + b.part.h).min((area.y + area.h).min(work.y + work.h));
        let shown = Rect { x: l - x, y: t - y, w: (r - l).max(0.0), h: (btm - t).max(0.0) };
        if !b.attach.place_at(&b.window, x, y, None) {
            let _ = b.window.set_position(LogicalPosition::new(x, y));
        }
        b.attach.show_part(&b.window, shown, &b.pieces);
        tell_room(b, &f, win);
        return f;
    }
    let size = if resize { Some(b.size) } else { None };
    if !b.attach.place_at(&b.window, f.x, f.y, size) {
        // macOS and others: two steps
        if let Some((w, h)) = size {
            let _ = b.window.set_size(LogicalSize::new(w, h));
        }
        let _ = b.window.set_position(LogicalPosition::new(f.x, f.y));
    }
    tell_room(b, &f, win);
    f
}

/// `bar:room` / `bar_size`'s answer: the room, and in canvas mode the canvas the screen lays itself out in.
fn room_json(b: &Bar, room: (i64, i64, i64)) -> Value {
    if b.canvas {
        json!({ "above": room.0, "below": room.1, "win": room.2, "canvas": { "w": b.cv.w, "up": b.cv.up, "h": b.cv.h } })
    } else {
        json!({ "above": room.0, "below": room.1, "win": room.2 })
    }
}

/// Tells the screen how much room its Chrome window leaves above and below the bar row (`bar:room`), when it changed:
/// the screen opens its card on the side that has room and cuts its list to fit (ui/bar-open.js).
fn tell_room(b: &mut Bar, f: &Frame, win: f64) {
    let room = (f.above.floor() as i64, f.below.floor() as i64, win.floor() as i64);
    if b.room_sent != Some(room) {
        b.room_sent = Some(room);
        tell(b, "bar:room", room_json(b, room));
    }
}

fn track_all(app: &AppHandle, bars: &Arc<Bars>) {
    let mut save = false;
    let mut busy = false;
    let t_lock = Instant::now();
    {
        let mut map = bars.bars.lock().unwrap();
        let lock_ms = t_lock.elapsed().as_millis();
        if lock_ms >= 5 {
            debug(|| format!("look waited {lock_ms} ms for the bars lock"));
        }
        let saved = bars.saved.lock().unwrap().clone();
        for (id, b) in map.iter_mut() {
            // a drag ended (no move for 400 ms): remember where, measured from the nearer window edge
            if let Some(started) = b.dragging {
                let last = bars.moves.lock().unwrap().get(id).copied().filter(|m| *m > started).unwrap_or(started);
                if last.elapsed() > Duration::from_millis(400) {
                    b.dragging = None;
                    if let (Ok(p), Ok(scale)) = (b.window.outer_position(), b.window.scale_factor()) {
                        // against the same window rect the bar is placed in (reposition)
                        let (seen, top) = seen(b);
                        // the row's place is kept (the card, if open, is above or below it)
                        let (x, y) = (p.x as f64 / scale, p.y as f64 / scale);
                        let (x, row_y) = if b.canvas {
                            (x + b.cv.w / 2.0 - b.size.0 / 2.0, y + b.cv.up)
                        } else if b.down {
                            (x, y)
                        } else {
                            (x, y + b.size.1 - b.row)
                        };
                        let s = save_after_drag(seen, top, (x, row_y), (b.size.0, b.row));
                        debug(|| format!("{} drag end at ({x}, {y}) size {:?} row {}: kept {:?}", b.window.label(), b.size, b.row, s));
                        let mut saved_now = bars.saved.lock().unwrap();
                        // per window, and as the profile's default for windows that have none yet
                        saved_now.insert(b.place_key.clone(), s);
                        saved_now.insert(b.profile.clone(), s);
                        // dropped outside the content area: back inside at once
                        reposition(b, &saved_now);
                        save = true;
                    }
                }
                continue;
            }
            let t1 = Instant::now();
            let t = b.attach.track(&b.window);
            let bar_ms = t1.elapsed().as_millis();
            if bar_ms >= 5 {
                debug(|| format!("{} track took {bar_ms} ms", b.window.label()));
            }
            if t != Tracked::Same {
                debug(|| format!("{} track {:?}", b.window.label(), t));
            }
            if t.busy() {
                busy = true;
            }
            match t {
                Tracked::Moved(r) => {
                    b.chrome = r;
                    reposition(b, &saved);
                }
                Tracked::Shown(r) | Tracked::MoveEnd(r) => {
                    b.chrome = r;
                    reposition(b, &saved);
                    visible(b, true);
                    b.attach.show(&b.window);
                    tell(b, "bar:appear", ());
                }
                Tracked::MoveStart => {
                    // nothing half-way: the bar comes back where the window stops
                    let _ = b.window.hide();
                    visible(b, false);
                }
                Tracked::Hidden => visible(b, false),
                Tracked::Moving | Tracked::Covered | Tracked::Same => {}
            }
        }
    }
    if busy {
        *bars.busy_until.lock().unwrap() = Some(Instant::now() + Duration::from_millis(BUSY_MS));
    }
    if save {
        let map = bars.saved.lock().unwrap().clone();
        let _ = std::fs::write(placement_file(), serde_json::to_vec_pretty(&map).unwrap_or_default());
    }
    let _ = app;
}

fn close_all(bars: &Arc<Bars>) {
    let mut map = bars.bars.lock().unwrap();
    for (_, b) in map.drain() {
        drop_bar(b);
    }
}

/// `"<space>-<window>"` of a bar window (its label without `bar-`).
fn key_of(window: &WebviewWindow) -> Option<String> {
    let l = window.label();
    Some(l.strip_prefix("bar-")?.to_string())
}

/// The space a bar or strip window belongs to: commands act on the whole space, whichever of its windows the bar is on.
fn space_of(window: &WebviewWindow) -> Option<u64> {
    key_of(window)?.split('-').next()?.parse().ok()
}

/// Bar buttons: `takeOver`, `giveBack`, `stop`; the approval options: `confirm` {id, answer: approve|cancel}, `popupsOff` {site, off}, `focusWindow` {windowId}.
#[tauri::command]
pub async fn bar_action(window: WebviewWindow, action: String, args: Option<Value>) -> Result<Value, String> {
    let id = space_of(&window).ok_or("not a bar window")?;
    let arg = |k: &str| args.as_ref().and_then(|a| a.get(k)).cloned().unwrap_or(Value::Null);
    let (method, params) = match action.as_str() {
        "takeOver" => ("ownership.takeOver", json!({ "spaceId": id, "bar": true })),
        "giveBack" => ("ownership.giveBack", json!({ "spaceId": id, "bar": true })),
        "stop" => ("task.stop", json!({ "spaceId": id })),
        "confirm" => {
            let answer = arg("answer");
            if !matches!(answer.as_str(), Some("approve" | "cancel")) || !arg("id").is_string() {
                return Err("bad confirm answer".into());
            }
            ("bar.confirm", json!({ "spaceId": id, "id": arg("id"), "answer": answer, "bar": true }))
        }
        "popupsOff" => ("bar.popupsOff", json!({ "spaceId": id, "site": arg("site"), "off": arg("off").as_bool().unwrap_or(true) })),
        "focusWindow" => ("bar.focusWindow", json!({ "spaceId": id, "windowId": arg("windowId") })),
        _ => return Err(format!("unknown bar action {action}")),
    };
    let server = paths::server_name();
    tauri::async_runtime::spawn_blocking(move || ipc::hostapi(&server, method, params).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
}

/// The person's words from the bar's input → the agent (`btwin listen`). Origin "user" is set by the daemon.
#[tauri::command]
pub async fn bar_send(window: WebviewWindow, body: String) -> Result<Value, String> {
    let id = space_of(&window).ok_or("not a bar window")?;
    if body.trim().is_empty() {
        return Err("empty".into());
    }
    let server = paths::server_name();
    let params = json!({ "to": "agent", "body": body, "spaceId": id });
    tauri::async_runtime::spawn_blocking(move || ipc::hostapi(&server, "channel.post", params).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
}

/// The input row opened (`on`) or closed: only then may the bar take the keyboard (the person chose to type).
#[tauri::command]
pub fn bar_input(window: WebviewWindow, on: bool) -> Result<(), String> {
    window.set_focusable(on).map_err(|e| e.to_string())?;
    // Windows: the attacher keeps the bar non-activating and hands any activation back to Chrome; while the message
    // box is open the person types into the bar, so it is allowed to keep the keyboard.
    #[cfg(windows)]
    if let Ok(h) = window.hwnd() {
        super::attach_win::set_input_mode(h.0 as isize, on);
    }
    if on {
        window.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// How the bar shows the talk ([`super::chat`]): the values in use and the keys an environment variable fixes.
#[tauri::command]
pub fn bar_chat() -> Value {
    super::chat::resolve()
}

/// Saves one of the bar's talk choices (the panel's settings, the bar's own ground slider) and tells every bar screen
/// and the panel (`bar:chat`).
#[tauri::command]
pub async fn set_bar_chat(app: AppHandle, key: String, value: Value) -> Result<Value, String> {
    let v = super::chat::write(&key, &value)?;
    let _ = app.emit("bar:chat", v.clone());
    Ok(v)
}

/// A bar screen's line for the debug log (WWT_BAR_DEBUG), with whether its window is the key window.
#[tauri::command]
pub fn bar_debug(window: WebviewWindow, msg: String) {
    debug(|| format!("{} {} key={:?}", window.label(), msg.chars().take(1500).collect::<String>(), window.is_focused()));
}

/// The screen's real size, and which part of it is the bar row (`row`, px from the window's bottom, or from its top when
/// `down`): the row stays where it is, the rest (the open card, a notice) is above or below it. Answers the room above and below the row, as `bar:room` does.
///
/// These commands are `async` so that they run off the main thread: they take the `bars` lock, and the poll thread
/// holds that lock while it asks the main thread about windows (position, scale, handle). As plain commands (run on
/// the main thread) the two waited for each other for good on Windows: the bar was created but never shown.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn bar_size(window: WebviewWindow, bars: tauri::State<'_, Arc<Bars>>, width: f64, height: f64, row: Option<f64>, down: Option<bool>, x: Option<f64>, y: Option<f64>, cup: Option<f64>, parts: Option<Vec<Rect>>) -> Result<Value, String> {
    let id = key_of(&window).ok_or("not a bar window")?;
    debug(|| format!("{} size {width}x{height} row {row:?} down {down:?}", window.label()));
    let mut map = bars.bars.lock().unwrap();
    let Some(b) = map.get_mut(&id) else { return Ok(Value::Null) };
    // the open card is up to 70 % of the Chrome window: as tall as the canvas allows
    let (w, h) = (width.clamp(40.0, 640.0), height.clamp(36.0, if b.canvas { b.cv.h } else { 4000.0 }));
    // an older screen (no row): the whole window is the row, as before
    let row = row.unwrap_or(h).clamp(0.0, h);
    let down = down.unwrap_or(false);
    let room = |b: &Bar| room_json(b, b.room_sent.unwrap_or((0, 0, 0)));
    // canvas mode: a screen that does not know the canvas yet (its first report) says nothing about where it draws;
    // shown as it is, the wrong part of the window would show for a frame
    // A report laid out in another canvas than the window has now (it changed with the monitor) is dropped the
    // same way: the answer tells the screen the new canvas, and its next report is in it.
    if b.canvas && (x.is_none() || y.is_none() || cup.is_some_and(|u| u != b.cv.up)) {
        return Ok(room_json(b, b.room_sent.unwrap_or((0, 0, 0))));
    }
    let part = Rect { x: x.unwrap_or(0.0), y: y.unwrap_or(0.0), w, h };
    // the vanishing chat's pieces: at most a few dozen, each inside the window
    let pieces: Vec<Rect> = parts.unwrap_or_default().into_iter().filter(|r| r.w > 0.0 && r.h > 0.0).take(64).collect();
    if (w, h) == b.size && row == b.row && down == b.down && b.room_sent.is_some() && (!b.canvas || part == b.part) && pieces == b.pieces {
        return Ok(room(b));
    }
    let had_pieces = !b.pieces.is_empty();
    b.pieces = pieces;
    let resize = (w, h) != b.size && !b.canvas;
    b.size = (w, h);
    b.row = row;
    b.down = down;
    b.part = part;
    // Placed by the same rule as always, from the Chrome window's logical bounds, never from the window's own
    // outer_position, which on a Mac with displays of different scales is not in the same coordinates (the fold-out went
    // off the bottom of the screen: y 2229 on a 1600 pt tall display).
    let saved = bars.saved.lock().unwrap().clone();
    place_bar(b, &saved, resize);
    if !b.canvas && (!b.pieces.is_empty() || had_pieces) {
        let window = b.window.clone();
        let pieces = b.pieces.clone();
        b.attach.pass_through(&window, if pieces.is_empty() { None } else { Some(&pieces) });
    }
    if std::env::var("WWT_BAR_DEBUG").as_deref() == Ok("1") {
        let w2 = b.window.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            debug(|| format!("{} after size: outer {:?} inner {:?} scale {:?}", w2.label(), w2.outer_position(), w2.inner_size(), w2.scale_factor()));
        });
    }
    Ok(room(b))
}

/// The person grabbed the grip; the place is saved when the moves stop. Windows: the window moves natively (held inside
/// its Chrome window in WM_MOVING, attach_win). macOS: a native drag cannot be held inside a window (the bar went out
/// of Chrome while dragged and only came back on the drop; the bar stays inside its Chrome window by design), so
/// the screen moves it itself with [`bar_drag_move`]: answers `"manual"` then, else `"native"`.
#[tauri::command]
pub async fn bar_drag_start(window: WebviewWindow, bars: tauri::State<'_, Arc<Bars>>) -> Result<String, String> {
    let id = key_of(&window).ok_or("not a bar window")?;
    let manual = cfg!(target_os = "macos") && bars.bars.lock().unwrap().get(&id).is_some_and(|b| !b.canvas);
    let from = if manual {
        let scale = window.scale_factor().map_err(|e| e.to_string())?;
        let p = window.outer_position().map_err(|e| e.to_string())?;
        Some((p.x as f64 / scale, p.y as f64 / scale))
    } else {
        None
    };
    if let Some(b) = bars.bars.lock().unwrap().get_mut(&id) {
        b.dragging = Some(Instant::now());
        b.drag_from = from;
    }
    if manual {
        debug(|| format!("{} drag start at {from:?} (moved by the app, held inside the window)", window.label()));
        return Ok("manual".into());
    }
    window.start_dragging().map_err(|e| e.to_string())?;
    Ok("native".into())
}

/// macOS drag ([`bar_drag_start`] answered `"manual"`): the pointer is (dx, dy) from where the drag began (screen
/// points); the bar row goes there, held inside its Chrome window's content area (`place::drag_inside`) all along.
#[tauri::command]
pub async fn bar_drag_move(window: WebviewWindow, bars: tauri::State<'_, Arc<Bars>>, dx: f64, dy: f64) -> Result<(), String> {
    let id = key_of(&window).ok_or("not a bar window")?;
    let (x, y) = {
        let mut map = bars.bars.lock().unwrap();
        let Some(b) = map.get_mut(&id) else { return Ok(()) };
        let Some((fx, fy)) = b.drag_from else { return Err("no drag".into()) };
        // still dragging (a pause of 400 ms ended the drag in track_all: it goes on)
        b.dragging.get_or_insert_with(Instant::now);
        let (seen, top) = seen(b);
        // the row (what stays put when the card opens) is what is held inside; the window is placed by it
        let above = if b.down { 0.0 } else { b.size.1 - b.row };
        let (rx, ry) = super::place::drag_inside(seen, top, (fx + dx, fy + dy + above), (b.size.0, b.row));
        (rx, ry - above)
    };
    // (the bars lock is not held across a main-thread call)
    window.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())
}

/// Tests only (`WWT_BAR_SELFTEST` set): as if the person dragged the bar and let go at (x, y) (logical): the drag end
/// keeps the place and presses it back inside the window, as after a real drag.
#[tauri::command]
pub async fn bar_test_drop(window: WebviewWindow, bars: tauri::State<'_, Arc<Bars>>, x: f64, y: f64) -> Result<(), String> {
    if std::env::var("WWT_BAR_SELFTEST").is_err() {
        return Err("only in tests".into());
    }
    let id = key_of(&window).ok_or("not a bar window")?;
    if let Some(b) = bars.bars.lock().unwrap().get_mut(&id) {
        b.dragging = Some(Instant::now());
    }
    debug(|| format!("{} test drop at ({x}, {y})", window.label()));
    window.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())
}

/// Double click on the grip: back to the default place.
#[tauri::command]
pub async fn bar_reset_place(window: WebviewWindow, bars: tauri::State<'_, Arc<Bars>>) -> Result<(), String> {
    let id = key_of(&window).ok_or("not a bar window")?;
    let mut map = bars.bars.lock().unwrap();
    let Some(b) = map.get_mut(&id) else { return Ok(()) };
    {
        let mut saved = bars.saved.lock().unwrap();
        saved.remove(&b.place_key);
        saved.remove(&b.profile);
    }
    let saved = bars.saved.lock().unwrap().clone();
    let _ = std::fs::write(placement_file(), serde_json::to_vec_pretty(&saved).unwrap_or_default());
    reposition(b, &saved);
    Ok(())
}

/// The bar's current `BarSpace` (the screen asks once when it loads).
#[tauri::command]
pub async fn bar_space(window: WebviewWindow, bars: tauri::State<'_, Arc<Bars>>) -> Result<Option<Value>, String> {
    let Some(id) = key_of(&window) else { return Ok(None) };
    Ok(bars.bars.lock().unwrap().get(&id).map(|b| b.space.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bars_only_for_agent_spaces_with_a_window() {
        let w = json!({ "left": 0, "top": 0, "width": 800, "height": 600, "state": "normal" });
        assert!(wants_bar(&json!({ "createdBy": "agent", "ownership": "agent", "window": w })));
        assert!(wants_bar(&json!({ "createdBy": "agent", "ownership": "agentDelegatedToUser", "window": w })));
        assert!(!wants_bar(&json!({ "createdBy": "agent", "ownership": "user", "window": w })));
        assert!(!wants_bar(&json!({ "createdBy": "user", "ownership": "agent", "window": w })));
        assert!(!wants_bar(&json!({ "createdBy": "agent", "ownership": "agent" })));
    }

    #[test]
    fn a_bar_gets_messages_about_its_space_or_none() {
        let ms = vec![json!({ "id": 1, "spaceId": 3 }), json!({ "id": 2 }), json!({ "id": 3, "spaceId": 4 })];
        let ids: Vec<u64> = messages_for(3, &ms).iter().map(|m| m["id"].as_u64().unwrap()).collect();
        assert_eq!(ids, vec![1, 2]);
    }

    #[test]
    fn a_space_over_two_windows_gives_two_bar_views() {
        let w = |id: u64, left: i64| json!({ "windowId": id, "left": left, "top": 0, "width": 800, "height": 600, "state": "normal", "tabs": [{ "targetId": format!("t{id}"), "agent": id == 1 }] });
        let s = json!({ "id": 7, "createdBy": "agent", "ownership": "agent", "pid": 3, "window": { "windowId": 1, "left": 0, "top": 0, "width": 800, "height": 600, "state": "normal" }, "windows": [w(1, 0), w(2, 900)] });
        let v = per_window(&s);
        assert_eq!(v.len(), 2);
        assert_eq!(v[1]["barKey"], "7-2");
        assert_eq!(v[1]["window"]["left"], 900);
        assert_eq!(v[1]["windowCount"], 2);
        assert_eq!(v[0]["windowTabs"][0]["agent"], true);
        assert!(v[1].get("windows").is_none() && v[1]["window"].get("tabs").is_none());
        assert_eq!(chrome_of(&v[1]).unwrap().bounds.x, 900.0);
        // an older daemon (no `windows`): one view of `window`
        let old = json!({ "id": 7, "window": { "windowId": 1, "left": 0, "top": 0, "width": 800, "height": 600 } });
        assert_eq!(per_window(&old)[0]["barKey"], "7-1");
    }

    #[test]
    fn chrome_of_reads_window_and_pid() {
        let c = chrome_of(&json!({ "pid": 77, "window": { "left": 10, "top": 20, "width": 800, "height": 600, "state": "minimized" } })).unwrap();
        assert_eq!(c.pid, 77);
        assert_eq!(c.bounds, Rect { x: 10.0, y: 20.0, w: 800.0, h: 600.0 });
        assert_eq!(c.state, WindowState::Minimized);
    }
}
