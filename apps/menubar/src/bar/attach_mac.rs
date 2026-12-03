//! macOS: the bar sits right above its Chrome window in z-order.
//!
//! A window of another process cannot be a parent, so the Chrome window is found in `CGWindowListCopyWindowInfo`
//! (owner pid, number, bounds, layer: no screen-recording permission needed for these) and the bar is ordered with
//! `orderWindow:NSWindowAbove relativeTo:<number>`. Other apps' windows in front of Chrome then cover the bar too, and a
//! minimized Chrome window (absent from the on-screen list) hides it. The bar never becomes key (`focusable(false)`,
//! `accept_first_mouse(true)` at creation), so clicks act without taking the focus from Chrome.

use core_foundation::base::{CFType, TCFType};
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_graphics::window::{copy_window_info, kCGNullWindowID, kCGWindowListExcludeDesktopElements, kCGWindowListOptionAll, kCGWindowListOptionOnScreenOnly};

use super::{Attach, ChromeWindowRef, Rect, Tracked};

/// One on-screen window, front to back.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CgWindow {
    pub number: i64,
    pub pid: u32,
    pub layer: i64,
    pub bounds: Rect,
}

/// On-screen windows, front to back.
pub fn on_screen() -> Vec<CgWindow> {
    windows(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements)
}

/// [`on_screen`] shared by every bar and strip of one look: one read (about 4 ms in a debug build with ~370 windows)
/// serves all lookups within [`SHARED_MS`].
pub fn on_screen_shared() -> Vec<CgWindow> {
    static CACHE: std::sync::Mutex<Option<(std::time::Instant, Vec<CgWindow>)>> = std::sync::Mutex::new(None);
    let mut c = CACHE.lock().unwrap();
    if let Some((t, list)) = c.as_ref() {
        if t.elapsed().as_millis() < SHARED_MS as u128 {
            return list.clone();
        }
    }
    let list = on_screen();
    *c = Some((std::time::Instant::now(), list.clone()));
    list
}

/// On-screen window numbers only, front to back (`CGWindowListCreate`: no dictionaries, a fraction of a full read).
pub fn order() -> Vec<i64> {
    core_graphics::window::create_window_list(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID)
        .map(|a| a.iter().map(|n| *n as i64).collect())
        .unwrap_or_default()
}

/// [`order`] shared within [`SHARED_MS`] by every bar and strip of one look.
pub fn order_shared() -> Vec<i64> {
    static CACHE: std::sync::Mutex<Option<(std::time::Instant, Vec<i64>)>> = std::sync::Mutex::new(None);
    let mut c = CACHE.lock().unwrap();
    if let Some((t, list)) = c.as_ref() {
        if t.elapsed().as_millis() < SHARED_MS as u128 {
            return list.clone();
        }
    }
    let list = order();
    *c = Some((std::time::Instant::now(), list.clone()));
    list
}

/// Bounds of one window (`CGWindowListCreateDescriptionFromArray`), if it is on screen.
pub fn bounds_of(number: i64) -> Option<Rect> {
    let ids = core_foundation::array::CFArray::from_copyable(&[number as core_graphics::window::CGWindowID]);
    let list = core_graphics::window::create_description_from_array(ids)?;
    let d = list.iter().next()?;
    let num = |d: &CFDictionary<CFString, CFType>, k: &str| d.find(CFString::new(k)).and_then(|v| v.downcast::<CFNumber>()).and_then(|n| n.to_f64());
    let b = d.find(CFString::new("kCGWindowBounds")).and_then(|v| v.downcast::<CFDictionary>())?;
    let b: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(b.as_concrete_TypeRef()) };
    Some(Rect { x: num(&b, "X")?, y: num(&b, "Y")?, w: num(&b, "Width")?, h: num(&b, "Height")? })
}

/// [`bounds_of`] shared within [`SHARED_MS`]: a bar and its strip follow the same Chrome window.
pub fn bounds_shared(number: i64) -> Option<Rect> {
    static CACHE: std::sync::Mutex<Vec<(i64, std::time::Instant, Option<Rect>)>> = std::sync::Mutex::new(Vec::new());
    let mut c = CACHE.lock().unwrap();
    c.retain(|(_, t, _)| t.elapsed().as_millis() < SHARED_MS as u128);
    if let Some((_, _, b)) = c.iter().find(|(n, _, _)| *n == number) {
        return *b;
    }
    let b = bounds_of(number);
    c.push((number, std::time::Instant::now(), b));
    b
}

/// Window numbers of this app's own bars and strips: they may sit between a bar and its Chrome window.
static OURS: std::sync::Mutex<Vec<i64>> = std::sync::Mutex::new(Vec::new());

/// `bar` directly above `chrome` in `order` (front to back): nothing but this app's own windows between them.
pub fn directly_above_ids(order: &[i64], bar: i64, chrome: i64, ours: &[i64]) -> bool {
    let (Some(ib), Some(ic)) = (order.iter().position(|n| *n == bar), order.iter().position(|n| *n == chrome)) else { return false };
    ib < ic && order[ib + 1..ic].iter().all(|n| ours.contains(n))
}

/// How long one window-list read is shared (ms): shorter than the fast look (16 ms).
pub const SHARED_MS: u64 = 8;

/// Whether window `number` still exists at all (also minimized or on another desktop).
pub fn exists(number: i64) -> bool {
    windows(kCGWindowListOptionAll).iter().any(|w| w.number == number)
}

fn windows(option: core_graphics::window::CGWindowListOption) -> Vec<CgWindow> {
    let Some(list) = copy_window_info(option, kCGNullWindowID) else { return vec![] };
    let num = |d: &CFDictionary<CFString, CFType>, k: &str| d.find(CFString::new(k)).and_then(|v| v.downcast::<CFNumber>()).and_then(|n| n.to_f64());
    let mut out = Vec::new();
    for item in list.iter() {
        // SAFETY: each entry of the window list is a CFDictionary owned by `list`.
        let d: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(*item as CFDictionaryRef) };
        let (Some(number), Some(pid), Some(layer)) = (num(&d, "kCGWindowNumber"), num(&d, "kCGWindowOwnerPID"), num(&d, "kCGWindowLayer")) else { continue };
        let Some(b) = d.find(CFString::new("kCGWindowBounds")).and_then(|v| v.downcast::<CFDictionary>()) else { continue };
        let b: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(b.as_concrete_TypeRef()) };
        let (Some(x), Some(y), Some(w), Some(h)) = (num(&b, "X"), num(&b, "Y"), num(&b, "Width"), num(&b, "Height")) else { continue };
        out.push(CgWindow { number: number as i64, pid: pid as u32, layer: layer as i64, bounds: Rect { x, y, w, h } });
    }
    out
}

/// The Chrome window of `pid` whose bounds match the CDP ones best (within 8 pt); when none does (the bounds may trail a
/// move), the only window of `pid` if it has just one, else none (looked for again on a later look).
pub fn find_chrome(windows: &[CgWindow], pid: u32, bounds: Rect) -> Option<CgWindow> {
    let normal = || windows.iter().filter(|w| w.pid == pid && w.layer == 0 && w.bounds.w > 100.0 && w.bounds.h > 100.0);
    let d = |w: &CgWindow| (w.bounds.x - bounds.x).abs() + (w.bounds.y - bounds.y).abs() + (w.bounds.w - bounds.w).abs() + (w.bounds.h - bounds.h).abs();
    // no window at those bounds (they may trail a move): only an unambiguous one, else none yet (looked for again later)
    normal().filter(|w| d(w) <= 8.0).min_by(|a, b| d(a).total_cmp(&d(b))).or_else(|| if normal().count() == 1 { normal().next() } else { None }).copied()
}

/// Chrome's CDP window bounds and CGWindowList's can differ by one scale and one offset (seen on a Mac with three
/// displays: ×0.9 and +192, +80 pt). Fitted from all windows of one Chrome: each pairing of a daemon window with an
/// on-screen window of the pid is tried as the anchor (scale from the widths, offset from the corners); the fit that
/// puts the most daemon windows within [`FIT_TOL`] of some window wins (ties: the smaller error, then the one closest
/// to "same coordinates").
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fit {
    pub s: f64,
    pub ox: f64,
    pub oy: f64,
}

/// How close a fitted daemon window must come to a real one (pt).
pub const FIT_TOL: f64 = 6.0;

impl Fit {
    pub const IDENTITY: Fit = Fit { s: 1.0, ox: 0.0, oy: 0.0 };
    /// Daemon (CDP) bounds → screen (CGWindowList) bounds.
    pub fn apply(&self, r: Rect) -> Rect {
        Rect { x: r.x * self.s + self.ox, y: r.y * self.s + self.oy, w: r.w * self.s, h: r.h * self.s }
    }
}

fn gap(a: Rect, b: Rect) -> f64 {
    (a.x - b.x).abs() + (a.y - b.y).abs() + (a.w - b.w).abs() + (a.h - b.h).abs()
}

/// See [`Fit`]. `None` when no window of the pid is on screen (or nothing fits).
pub fn fit(daemon: &[Rect], screen: &[Rect]) -> Option<Fit> {
    let mut best: Option<(usize, f64, Fit)> = None;
    for d in daemon.iter().filter(|d| d.w > 0.0) {
        for c in screen {
            let s = c.w / d.w;
            if !(0.25..=4.0).contains(&s) || (d.h * s - c.h).abs() > FIT_TOL {
                continue;
            }
            let f = Fit { s, ox: c.x - d.x * s, oy: c.y - d.y * s };
            let mut hits = 0;
            let mut err = 0.0;
            for e in daemon {
                let p = f.apply(*e);
                if let Some(g) = screen.iter().map(|w| gap(p, *w)).min_by(|a, b| a.total_cmp(b)) {
                    if g <= FIT_TOL * 4.0 {
                        hits += 1;
                        err += g;
                    }
                }
            }
            // ties (one window of several the same size): the fit closest to "same coordinates"
            let off = |f: &Fit| (f.s - 1.0).abs() * 1000.0 + f.ox.abs() + f.oy.abs();
            if best.as_ref().map_or(true, |(h, e, bf)| hits > *h || (hits == *h && (err < *e - 0.5 || ((err - *e).abs() <= 0.5 && off(&f) < off(bf))))) {
                best = Some((hits, err, f));
            }
        }
    }
    best.filter(|(h, _, _)| *h > 0).map(|(_, _, f)| f)
}

/// The fit for `pid` from the real window list; `None` when none of its windows is on screen.
pub fn fit_for(pid: u32, daemon: &[Rect]) -> Option<Fit> {
    let screen: Vec<Rect> = on_screen().into_iter().filter(|w| w.pid == pid && w.layer == 0 && w.bounds.w > 100.0 && w.bounds.h > 100.0).map(|w| w.bounds).collect();
    fit(daemon, &screen)
}

/// Re-choosing after the daemon reported new bounds (several spaces' windows of one Chrome open at the same default
/// place, so the first choice can be another space's window): keep `current` while it still matches `bounds` (no jump
/// between stacked windows), else the closest window of `pid` within 8 pt; `None` = no window matches, keep what is.
pub fn rechoose(windows: &[CgWindow], pid: u32, bounds: Rect, current: Option<i64>) -> Option<i64> {
    let d = |w: &CgWindow| (w.bounds.x - bounds.x).abs() + (w.bounds.y - bounds.y).abs() + (w.bounds.w - bounds.w).abs() + (w.bounds.h - bounds.h).abs();
    let near = |w: &&CgWindow| w.pid == pid && w.layer == 0 && d(w) <= 8.0;
    if let Some(c) = current {
        if windows.iter().filter(near).any(|w| w.number == c) {
            return Some(c);
        }
    }
    windows.iter().filter(near).min_by(|a, b| d(a).total_cmp(&d(b))).map(|w| w.number)
}

/// See the module comment.
#[derive(Default)]
pub struct MacAttach {
    /// Logical (daemon) → window list, from the last [`ChromeWindowRef`]; tracked bounds go back through it.
    fit: Option<Fit>,
    chrome: Option<ChromeWindowRef>,
    number: Option<i64>,
    last: Option<Rect>,
    hidden: bool,
    /// When the window's bounds last changed, and whether that is a move or resize in progress (changes one after
    /// another; see [`MOVE_GAP_MS`]).
    changed_at: Option<std::time::Instant>,
    moving: bool,
    /// The bar's own window number (fixed for its life): asking Tauri each look is a main-thread round trip.
    own: Option<i64>,
    /// Last full window-list read for choosing a window or checking it still exists (3–15 ms): at most every
    /// [`FULL_EVERY_MS`].
    full_at: Option<std::time::Instant>,
    /// Another window that matches the daemon's bounds better, and since when: taken only after [`SWITCH_AFTER_MS`].
    pending: Option<(i64, std::time::Instant)>,
    /// The bar joins every space (and a full-screen one) while its Chrome window is full screen ([`Self::spaces`]).
    all_spaces: bool,
    /// Back from full screen: every space is given up once the bar is seen right above its window again (on the
    /// desktop's space; given up at once, it could stay on the full-screen space as that closes).
    leave_all_spaces: bool,
    /// The bar sits on the floating level ([`FLOAT_LEVEL`]) while its window is the front window of the front app
    /// ([`Self::want_float`]); shared with the main-thread press and activation handlers ([`FLOATS`]).
    floating: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// The window order and front app the floating choice was last made for (it is made again only when they change).
    float_checked: Option<(Vec<i64>, i32)>,
    /// The window this bar is registered with in [`KNOWN`].
    known: Option<i64>,
    /// Reorders in a row that did not put the bar right above its window, and the order they gave up on.
    reorders: u32,
    stuck: Option<Vec<i64>>,
    /// The order the overlap with Chrome's small windows was last checked for, the bar's own last bounds (window list),
    /// and whether one of them is over it now (the bar is off screen meanwhile).
    small_checked: Option<Vec<i64>>,
    bar_rect: Option<Rect>,
    blocked: bool,
}

/// Every bar and the window it follows, for [`pre_float`] (main thread, on an activation notice).
struct Known {
    label: String,
    bar: tauri::WebviewWindow,
    number: i64,
    pid: u32,
    on: std::sync::Arc<std::sync::atomic::AtomicBool>,
}
static KNOWN: std::sync::Mutex<Vec<Known>> = std::sync::Mutex::new(Vec::new());

/// Main thread, on the activation notice of Chrome `pid`: the bar of the window that is about to be in front goes on
/// the floating level now, before the window server raises Chrome's windows (that comes 10-50 ms after the notice; the
/// first time in a run up to ~50 ms): they come up under it, so switching to Chrome does not cover the bar at all. Only
/// when that is sure from the window list ([`float_ok_on_activation`]); the looks confirm or sink it.
fn pre_float(pid: i32) {
    let known: Vec<(String, tauri::WebviewWindow, i64, std::sync::Arc<std::sync::atomic::AtomicBool>)> = KNOWN
        .lock()
        .map(|k| k.iter().filter(|x| x.pid as i32 == pid && !x.on.load(std::sync::atomic::Ordering::Relaxed)).map(|x| (x.label.clone(), x.bar.clone(), x.number, x.on.clone())).collect())
        .unwrap_or_default();
    if known.is_empty() || !super::manager::fast() {
        return;
    }
    let list = on_screen();
    let ours = OURS.lock().unwrap().clone();
    for (label, bar, n, on) in known {
        if !float_ok_on_activation(&list, &ours, n, pid as u32) {
            continue;
        }
        let Ok(ptr) = bar.ns_window() else { continue };
        let ns = ptr as *mut objc2_app_kit::NSWindow;
        // SAFETY: the live NSWindow of this webview window, on the main thread (the notice's block).
        unsafe { (*ns).setLevel(FLOAT_LEVEL) };
        catch_follow_all();
        on.store(true, std::sync::atomic::Ordering::Relaxed);
        let cg = list.iter().find(|w| w.number == n).map(|w| w.bounds).unwrap_or(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
        if let Ok(mut f) = FLOATS.lock() {
            f.retain(|x| x.label != label);
            f.push(Float { label: label.clone(), bar: bar.clone(), number: n, cg, pid: pid as u32, on });
        }
        super::manager::debug(|| format!("{label} floating true at once (its Chrome came forward; window {n})"));
    }
}

/// [`float_ok`] for the moment Chrome `pid` was activated, before its windows are raised: window `n` is that Chrome's
/// front normal window (other apps' normal windows in front do not count: they go behind it), no other app's floating
/// window is in front of it, and none of that Chrome's small windows is open.
pub fn float_ok_on_activation(list: &[CgWindow], ours: &[i64], n: i64, pid: u32) -> bool {
    let Some(ic) = list.iter().position(|w| w.number == n) else { return false };
    let big = |w: &CgWindow| w.pid == pid && w.layer == 0 && w.bounds.w > 100.0 && w.bounds.h > 100.0 && !ours.contains(&w.number);
    if list.iter().find(|w| big(w)).map(|w| w.number) != Some(n) {
        return false;
    }
    if list[..ic].iter().any(|w| (1..=FLOAT_LEVEL as i64).contains(&w.layer) && !ours.contains(&w.number)) {
        return false;
    }
    let cw = list[ic].bounds;
    !list.iter().any(|w| w.number != n && !ours.contains(&w.number) && is_small_of(w, pid, cw))
}

/// The floating window level (`NSFloatingWindowLevel`) and the normal one.
const FLOAT_LEVEL: isize = 3;
const NORMAL_LEVEL: isize = 0;

/// Bars on the floating level, for the main-thread handlers: a press outside the bar's window, or another app coming
/// forward, puts it back on the normal level right above its window at once (before the next look).
struct Float {
    label: String,
    bar: tauri::WebviewWindow,
    number: i64,
    /// Its Chrome window in window-list (CG) coordinates.
    cg: Rect,
    pid: u32,
    on: std::sync::Arc<std::sync::atomic::AtomicBool>,
}
static FLOATS: std::sync::Mutex<Vec<Float>> = std::sync::Mutex::new(Vec::new());

/// One of Chrome `pid`'s small windows over its window `cw` (another layer: a menu; or under half its size and over
/// it: suggestions, a permission / download / extension bubble).
/// Thin ones (under [`THIN`] high: the link-address line at the bottom, tooltips) do not count: they come and go as the
/// pointer moves over links, and the bar would leave the floating level for every link it clicks.
pub fn is_small_of(w: &CgWindow, pid: u32, cw: Rect) -> bool {
    let meets = |a: Rect, b: Rect| a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    w.pid == pid && w.bounds.h >= THIN && (w.layer != 0 || (w.bounds.w * w.bounds.h < cw.w * cw.h * 0.5 && meets(w.bounds, cw)))
}

/// See [`is_small_of`] (pt).
pub const THIN: f64 = 40.0;

/// Rectangles overlap.
fn meets(a: Rect, b: Rect) -> bool {
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/// See `MacAttach::want_float` (the window-list part): window `n` of `pid` is the front normal window (no normal
/// window, nor another app's floating one, in front of it; `ours` do not count) and none of that Chrome's small windows
/// is open (another layer, or a window under half its size over it).
pub fn float_ok(list: &[CgWindow], ours: &[i64], n: i64, pid: u32) -> bool {
    let Some(ic) = list.iter().position(|w| w.number == n) else { return false };
    if list[..ic].iter().any(|w| (0..=FLOAT_LEVEL as i64).contains(&w.layer) && !ours.contains(&w.number)) {
        return false;
    }
    let cw = list[ic].bounds;
    !list.iter().any(|w| w.number != n && !ours.contains(&w.number) && is_small_of(w, pid, cw))
}

/// Main thread: back to the normal level, right above window `n` (when visible). The same step, so no frame shows the
/// bar on neither level.
fn sink(bar: &tauri::WebviewWindow, n: i64) {
    let Ok(ptr) = bar.ns_window() else { return };
    let ns = ptr as *mut objc2_app_kit::NSWindow;
    // SAFETY: the live NSWindow of this webview window, on the main thread.
    unsafe {
        (*ns).setLevel(NORMAL_LEVEL);
        if (*ns).isVisible() {
            (*ns).orderWindow_relativeTo(objc2_app_kit::NSWindowOrderingMode::Above, n as isize);
        }
    }
    catch_follow_all();
}

/// Main thread (press or activation handler): sinks every floating bar `keep` does not keep.
fn sink_floats(keep: impl Fn(&Float) -> bool) {
    let list = FLOATS.lock().map(|mut f| {
        let (stay, go): (Vec<Float>, Vec<Float>) = f.drain(..).partition(|x| keep(x));
        *f = stay;
        go
    });
    for f in list.unwrap_or_default() {
        f.on.store(false, std::sync::atomic::Ordering::Relaxed);
        sink(&f.bar, f.number);
        super::manager::debug(|| format!("{} floating off at once (press or activation elsewhere)", f.label));
    }
}

/// Another window becomes the bar's only after it has matched the daemon's bounds better this long (ms): the daemon's
/// bounds trail a move, and a window that happens to sit where this one was must not take the bar meanwhile.
pub const SWITCH_AFTER_MS: u64 = 700;
/// No switch while the window moves and this long after (ms).
pub const NO_SWITCH_AFTER_MOVE_MS: u64 = 1000;

/// Full window-list reads (to choose a window, or see whether one still exists) at most this often (ms).
pub const FULL_EVERY_MS: u64 = 250;

/// Two bound changes closer than this are one move or resize in progress (ms).
pub const MOVE_GAP_MS: u64 = 150;
/// A move or resize has stopped when the bounds stay put this long (ms).
pub const SETTLE_MS: u64 = 90;
// (and, macOS, the mouse button is up: see `track`)

impl MacAttach {
    /// Takes another window when the daemon's bounds point at it (see [`SWITCH_AFTER_MS`]); called on new bounds and
    /// while a switch is pending.
    fn consider_switch(&mut self, bar: &tauri::WebviewWindow) {
        let Some(chrome) = self.chrome else { return };
        let Some(n) = rechoose(&on_screen(), chrome.pid, self.screen_of(&chrome), self.number) else {
            self.pending = None;
            return;
        };
        if Some(n) == self.number {
            self.pending = None;
            return;
        }
        if self.number.is_some() {
            let moved = self.moving || self.changed_at.is_some_and(|t| t.elapsed().as_millis() as u64 <= NO_SWITCH_AFTER_MOVE_MS);
            match self.pending {
                // still moving (or just stopped): look again later, the clock starts once it is still
                _ if moved => {
                    self.pending = Some((n, std::time::Instant::now()));
                    return;
                }
                Some((p, since)) if p == n && since.elapsed().as_millis() as u64 >= SWITCH_AFTER_MS => {}
                Some((p, _)) if p == n => return,
                _ => {
                    self.pending = Some((n, std::time::Instant::now()));
                    return;
                }
            }
        }
        self.pending = None;
        self.choose(bar, Some(n));
        self.last = None; // the next track places the bar on this window
        let b = bar.clone();
        let _ = bar.run_on_main_thread(move || Self::order_above(&b, n));
    }

    /// May this look afford a full window-list read?
    fn full_read_due(&mut self) -> bool {
        let due = self.full_at.is_none_or(|t| t.elapsed().as_millis() as u64 >= FULL_EVERY_MS);
        if due {
            self.full_at = Some(std::time::Instant::now());
        }
        due
    }

    /// Records the window this bar follows (debug log): tests match bars to Chrome windows by window number, since all
    /// windows of one Chrome share its pid.
    fn own_number(&mut self, bar: &tauri::WebviewWindow) -> Option<i64> {
        if self.own.is_none() {
            self.own = Self::bar_number(bar);
            if let Some(n) = self.own {
                OURS.lock().unwrap().push(n);
            }
        }
        self.own
    }

    fn choose(&mut self, bar: &tauri::WebviewWindow, n: Option<i64>) {
        if n != self.number {
            let own = self.own_number(bar);
            super::manager::debug(|| format!("{} follows window {:?} (own window {:?})", bar.label(), n, own));
        }
        self.number = n;
    }

    /// Keeps the logical → window list fit; an unknown one (`screen: None`) keeps the last.
    fn learn(&mut self, chrome: &ChromeWindowRef) {
        let Some(c) = chrome.screen else { return };
        let b = chrome.bounds;
        if b.w > 0.0 && c.w > 0.0 {
            let s = c.w / b.w;
            self.fit = Some(Fit { s, ox: c.x - b.x * s, oy: c.y - b.y * s });
        }
    }

    /// Where the daemon's bounds are in the window list (the last fit when it is not known now).
    fn screen_of(&self, chrome: &ChromeWindowRef) -> Rect {
        chrome.screen.unwrap_or_else(|| self.fit.unwrap_or(Fit::IDENTITY).apply(chrome.bounds))
    }

    /// Window list bounds → logical (where the bar is placed).
    fn logical(&self, r: Rect) -> Rect {
        let f = self.fit.unwrap_or(Fit::IDENTITY);
        Rect { x: (r.x - f.ox) / f.s, y: (r.y - f.oy) / f.s, w: r.w / f.s, h: r.h / f.s }
    }

    /// Full screen (the green button) puts the Chrome window on a space of its own; a bar window stays on the desktop
    /// it was on and was not seen there. While the window is full screen the bar joins every
    /// space and may sit with a full-screen window (`CanJoinAllSpaces | FullScreenAuxiliary`); on the other spaces its
    /// window is not on screen, so the look hides the bar there as for another desktop. Back from full screen the bar
    /// is put back on the desktop's normal behaviour (it stays on the space that is active then: its window's).
    fn spaces(&mut self, bar: &tauri::WebviewWindow, full: bool) {
        if !full && self.all_spaces {
            self.leave_all_spaces = true; // done in track once the bar is back above its window
            return;
        }
        self.leave_all_spaces = false;
        self.set_spaces(bar, full);
    }

    fn set_spaces(&mut self, bar: &tauri::WebviewWindow, full: bool) {
        if full == self.all_spaces {
            return;
        }
        self.all_spaces = full;
        super::manager::debug(|| format!("{} full screen {full}: joins all spaces {full}", bar.label()));
        let b = bar.clone();
        let n = self.number;
        let _ = bar.run_on_main_thread(move || {
            let Ok(ptr) = b.ns_window() else { return };
            let ns = ptr as *mut objc2_app_kit::NSWindow;
            use objc2_app_kit::NSWindowCollectionBehavior as C;
            // SAFETY: the live NSWindow of this webview window, on the main thread.
            unsafe {
                let mut c = (*ns).collectionBehavior();
                if full {
                    c |= C::CanJoinAllSpaces | C::FullScreenAuxiliary;
                } else {
                    c &= !(C::CanJoinAllSpaces | C::FullScreenAuxiliary);
                }
                (*ns).setCollectionBehavior(c);
                // right above its window on the space it is on now
                if let Some(n) = n {
                    if (*ns).isVisible() {
                        (*ns).orderWindow_relativeTo(objc2_app_kit::NSWindowOrderingMode::Above, n as isize);
                    }
                }
            }
            catch_follow_all();
        });
    }

    fn is_floating(&self) -> bool {
        self.floating.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Floating only while nothing should cover the bar: its Chrome is the front app, its window is the front normal
    /// window, and none of that Chrome's small windows is open (address bar suggestions, permission / download /
    /// extension bubbles, menus: other layers, or small windows over this one) — those must cover the bar, so it stays
    /// on the normal level meanwhile. Any doubt (no window list) is "no".
    fn want_float(&self, chrome: &ChromeWindowRef, cw: &CgWindow) -> bool {
        if !super::manager::fast() || front_pid() != chrome.pid as i32 {
            return false;
        }
        float_ok(&on_screen_shared(), &OURS.lock().unwrap().clone(), cw.number, chrome.pid)
    }

    /// Puts the bar on the floating level or back on the normal one (right above window `n`).
    fn set_float(&mut self, bar: &tauri::WebviewWindow, on: bool, n: i64, cg: Rect, pid: u32) {
        let label = bar.label().to_string();
        if let Ok(mut f) = FLOATS.lock() {
            f.retain(|x| x.label != label);
            if on {
                f.push(Float { label: label.clone(), bar: bar.clone(), number: n, cg, pid, on: self.floating.clone() });
            }
        }
        self.floating.store(on, std::sync::atomic::Ordering::Relaxed);
        super::manager::debug(|| format!("{label} floating {on} (window {n})"));
        let b = bar.clone();
        let _ = bar.run_on_main_thread(move || {
            if on {
                let Ok(ptr) = b.ns_window() else { return };
                let ns = ptr as *mut objc2_app_kit::NSWindow;
                // SAFETY: the live NSWindow of this webview window, on the main thread.
                unsafe { (*ns).setLevel(FLOAT_LEVEL) };
                catch_follow_all();
            } else {
                sink(&b, n);
            }
        });
    }

    /// Off the floating level without ordering (the bar is hidden next; it is ordered in again when shown).
    fn float_level_off(&mut self, bar: &tauri::WebviewWindow) {
        let label = bar.label().to_string();
        if let Ok(mut f) = FLOATS.lock() {
            f.retain(|x| x.label != label);
        }
        self.floating.store(false, std::sync::atomic::Ordering::Relaxed);
        super::manager::debug(|| format!("{label} floating false (hidden)"));
        let b = bar.clone();
        let _ = bar.run_on_main_thread(move || {
            let Ok(ptr) = b.ns_window() else { return };
            let ns = ptr as *mut objc2_app_kit::NSWindow;
            // SAFETY: the live NSWindow of this webview window, on the main thread.
            unsafe { (*ns).setLevel(NORMAL_LEVEL) };
            catch_follow_all();
        });
    }

    fn order_above(bar: &tauri::WebviewWindow, chrome_number: i64) {
        let Ok(ptr) = bar.ns_window() else { return };
        let ns = ptr as *mut objc2_app_kit::NSWindow;
        // SAFETY: Tauri hands out the live NSWindow of this webview window; called on the main thread (run_on_main_thread).
        // `orderWindow:relativeTo:` also puts a hidden window back on screen. This runs later than it was asked for (the
        // main thread's queue), possibly after a hide or close that came in between (minimize animation, space ended):
        // only a window that is still visible is ordered.
        unsafe {
            if (*ns).isVisible() {
                (*ns).orderWindow_relativeTo(objc2_app_kit::NSWindowOrderingMode::Above, chrome_number as isize);
            }
        }
        catch_follow_all();
    }
    /// Shows a (hidden) bar right above window `n` in one step.
    fn order_in_above(bar: &tauri::WebviewWindow, chrome_number: i64) {
        let Ok(ptr) = bar.ns_window() else { return };
        let ns = ptr as *mut objc2_app_kit::NSWindow;
        // SAFETY: the live NSWindow of this webview window, on the main thread.
        unsafe { (*ns).orderWindow_relativeTo(objc2_app_kit::NSWindowOrderingMode::Above, chrome_number as isize) };
        catch_follow_all();
    }

    fn bar_number(bar: &tauri::WebviewWindow) -> Option<i64> {
        let ptr = bar.ns_window().ok()?;
        let ns = ptr as *mut objc2_app_kit::NSWindow;
        // SAFETY: as above.
        Some(unsafe { (*ns).windowNumber() } as i64)
    }
}

impl Attach for MacAttach {
    fn attach(&mut self, bar: &tauri::WebviewWindow, chrome: &ChromeWindowRef) -> Result<(), String> {
        bar.set_focusable(false).map_err(|e| e.to_string())?;
        // No AppKit fade on order out: a hidden bar (its window starts to move) stayed on screen ~300 ms while it faded
        // (seen when dragging the window); the screen fades it in itself when it comes back (bar:appear).
        {
            let b = bar.clone();
            let _ = bar.run_on_main_thread(move || {
                let Ok(ptr) = b.ns_window() else { return };
                let ns = ptr as *mut objc2_app_kit::NSWindow;
                // SAFETY: the live NSWindow of this webview window, on the main thread.
                unsafe { (*ns).setAnimationBehavior(objc2_app_kit::NSWindowAnimationBehavior::None) };
            });
        }
        self.chrome = Some(*chrome);
        self.learn(chrome);
        self.spaces(bar, chrome.state == super::WindowState::Fullscreen);
        let n = find_chrome(&on_screen(), chrome.pid, self.screen_of(chrome)).map(|w| w.number);
        self.choose(bar, n);
        if let Some(n) = self.number {
            let b = bar.clone();
            let _ = bar.run_on_main_thread(move || Self::order_above(&b, n));
        }
        Ok(())
    }

    fn track(&mut self, bar: &tauri::WebviewWindow) -> Tracked {
        if self.pending.is_some_and(|(_, t)| t.elapsed().as_millis() as u64 >= SWITCH_AFTER_MS) && self.full_read_due() {
            self.consider_switch(bar);
        }
        let Some(chrome) = self.chrome else { return Tracked::Same };
        // A look reads the order of window numbers (cheap) and the bounds of this bar's Chrome window only; the full
        // window list is read only to choose a window. Once a window is chosen, only that one: when it leaves the screen
        // (minimized, other desktop, closed) the bar hides; it is never handed to another window of the same Chrome here
        // (that is reattach's job, on the daemon's bounds).
        let order = order_shared();
        let found = match self.number {
            Some(n) => order.contains(&n).then(|| bounds_shared(n)).flatten().map(|b| CgWindow { number: n, pid: chrome.pid, layer: 0, bounds: b }),
            None => {
                if !self.full_read_due() {
                    return Tracked::Same;
                }
                find_chrome(&on_screen_shared(), chrome.pid, self.screen_of(&chrome))
            }
        };
        let Some(cw) = found else {
            // gone for good (closed; Chrome restarted): choose again by the daemon's bounds on the next look
            if let Some(n) = self.number {
                if self.full_read_due() && !exists(n) {
                    self.number = None;
                }
            }
            if self.hidden {
                return Tracked::Same;
            }
            if self.is_floating() {
                self.float_level_off(bar);
                self.float_checked = None;
            }
            self.hidden = true;
            let res = bar.hide();
            super::manager::debug(|| format!("{} hide {res:?} visible {:?}", bar.label(), bar.is_visible()));
            return Tracked::Hidden;
        };
        self.choose(bar, Some(cw.number));
        if self.known != Some(cw.number) {
            self.known = Some(cw.number);
            let label = bar.label().to_string();
            if let Ok(mut k) = KNOWN.lock() {
                k.retain(|x| x.label != label);
                k.push(Known { label, bar: bar.clone(), number: cw.number, pid: chrome.pid, on: self.floating.clone() });
            }
        }
        // one of Chrome's small windows (a permission bubble, the suggestions) over the bar: it must not be covered, and
        // nothing can go between it and its window, so the bar is off screen until it is gone (checked when the order
        // changes; a hidden bar leaves the order, so its closing is seen too)
        if self.small_checked.as_ref() != Some(&order) {
            self.small_checked = Some(order.clone());
            let list = on_screen_shared();
            let ours = OURS.lock().unwrap().clone();
            if let Some(me) = self.own.and_then(|o| list.iter().find(|w| w.number == o)) {
                self.bar_rect = Some(me.bounds);
            }
            let was = self.blocked;
            self.blocked = !self.moving && self.bar_rect.is_some_and(|r| list.iter().any(|w| w.number != cw.number && !ours.contains(&w.number) && is_small_of(w, chrome.pid, cw.bounds) && meets(w.bounds, r)));
            if was != self.blocked {
                super::manager::debug(|| format!("{} Chrome's small window over it: {}", bar.label(), self.blocked));
            }
        }
        if self.blocked {
            if self.hidden {
                return Tracked::Same;
            }
            if self.is_floating() {
                self.float_level_off(bar);
                self.float_checked = None;
            }
            self.hidden = true;
            let _ = bar.hide();
            return Tracked::Hidden;
        }
        // another window between the bar and its own (a window of the same Chrome raised, another app's): back right
        // above its window at once (the bar is only checked while it is on screen)
        let mut covered = false;
        if let Some(own) = self.own_number(bar) {
            let ours = OURS.lock().unwrap().clone();
            if self.leave_all_spaces && directly_above_ids(&order, own, cw.number, &ours) {
                self.leave_all_spaces = false;
                self.set_spaces(bar, false);
            }
            let strict = directly_above_ids(&order, own, cw.number, &ours);
            // Chrome's own small windows (a bubble, the suggestions) are its window's children: the window server keeps
            // them right above it, and the bar cannot go between (ordering it under one does nothing). They count as
            // "right above" (no reordering in a loop: seen 50 times a second with a permission bubble open); where one
            // is over the bar, the bar is off screen meanwhile (`blocked`).
            let (above, _smalls) = if strict || !order.contains(&own) {
                (strict, vec![])
            } else {
                let list = on_screen_shared();
                let between: Vec<i64> = match (order.iter().position(|x| *x == own), order.iter().position(|x| *x == cw.number)) {
                    (Some(ib), Some(ic)) if ib < ic => order[ib + 1..ic].iter().filter(|x| !ours.contains(x)).copied().collect(),
                    _ => vec![],
                };
                let small = |x: &i64| list.iter().any(|w| w.number == *x && is_small_of(w, chrome.pid, cw.bounds));
                if !between.is_empty() && between.iter().all(small) { (true, between) } else { (false, vec![]) }
            };
            if strict {
                self.reorders = 0;
                self.stuck = None;
            }
            // just after its Chrome came forward the bar may already be floating (pre_float) while the window server
            // has not yet raised Chrome's windows: other apps' normal windows still between the bar and its own are
            // left alone until then (within the burst; another Chrome window in between is not)
            let waiting = !above && self.is_floating() && front_pid() == chrome.pid as i32 && in_activation_burst() && {
                let list = on_screen_shared();
                match (order.iter().position(|x| *x == own), order.iter().position(|x| *x == cw.number)) {
                    (Some(ib), Some(ic)) if ib < ic => order[ib + 1..ic].iter().filter(|x| !ours.contains(x)).all(|x| list.iter().any(|w| w.number == *x && w.pid != chrome.pid && w.layer == 0)),
                    _ => false,
                }
            };
            if waiting {
                // (nothing: Chrome's windows come up under the floating bar)
            } else if order.contains(&own) && !above && self.is_floating() {
                // floating, and another window came in front of its own (another Chrome window raised; a press
                // elsewhere usually sank it already): back on the normal level right above its window
                self.set_float(bar, false, cw.number, cw.bounds, chrome.pid);
                self.float_checked = None;
                super::manager::debug(|| format!("{} reorder above {} (sank: another window in front of its own)", bar.label(), cw.number));
                covered = true;
            } else if above && !self.moving && !self.hidden {
                // the floating choice, again only when the order or the front app changed
                let key = (order.clone(), front_pid());
                if self.float_checked.as_ref() != Some(&key) {
                    self.float_checked = Some(key);
                    let want = self.want_float(&chrome, &cw);
                    if !want && self.is_floating() && front_pid() == chrome.pid as i32 && in_activation_burst() {
                        // pre_float floated it; Chrome's windows may not be up yet: decide again at the next look
                        self.float_checked = None;
                    } else if want != self.is_floating() {
                        self.set_float(bar, want, cw.number, cw.bounds, chrome.pid);
                    }
                }
            }
            let stuck = self.stuck.as_ref() == Some(&order);
            if order.contains(&own) && !above && !covered && !waiting && !stuck {
                // three reorders that did not change the order: the window server keeps it so (another space, a
                // window it holds in front); no more until the order changes
                self.reorders += 1;
                if self.reorders >= 3 {
                    self.stuck = Some(order.clone());
                    super::manager::debug(|| format!("{} reordering gave up until the window order changes", bar.label()));
                }
                let b = bar.clone();
                let n = cw.number;
                let asked = std::time::Instant::now();
                let _ = bar.run_on_main_thread(move || {
                    Self::order_above(&b, n);
                    super::manager::debug(|| format!("{} ordered above {n} on the main thread {} ms after asked", b.label(), asked.elapsed().as_millis()));
                });
                let act = since_activation().filter(|d| d.as_millis() as u64 <= ACTIVATION_BURST_MS).map(|d| format!(" (+{} ms after app activated)", d.as_millis())).unwrap_or_default();
                super::manager::debug(|| format!("{} reorder above {n}{act}", bar.label()));
                covered = true;
            }
        }
        if self.hidden {
            self.hidden = false;
            self.moving = false;
            self.last = Some(cw.bounds);
            return Tracked::Shown(self.logical(cw.bounds));
        }
        let now = std::time::Instant::now();
        if self.last != Some(cw.bounds) {
            let close = self.changed_at.is_some_and(|t| now.duration_since(t).as_millis() as u64 <= MOVE_GAP_MS);
            self.last = Some(cw.bounds);
            self.changed_at = Some(now);
            if self.moving {
                return Tracked::Moving;
            }
            // the left button is down: the person drags the window (by its title bar or tab strip), so the first change
            // already starts the move; waiting for a second one took up to 50 ms while Chrome followed the mouse
            // slowly (the bar was hidden only 51 ms after the window began to move)
            if (close || left_button_held()) && super::manager::fast() {
                if self.is_floating() {
                    self.set_float(bar, false, cw.number, cw.bounds, chrome.pid);
                }
                self.float_checked = None;
                self.moving = true;
                return Tracked::MoveStart;
            }
            return Tracked::Moved(self.logical(cw.bounds));
        }
        // stopped: no change for SETTLE_MS, and the mouse button let go. While the person drags the window it can
        // stand still for longer than that between two moves (MoveEnd came in the middle of a drag,
        // the bar came back while it went on, then MoveStart again): the drag ends when the button comes up.
        if self.moving && self.changed_at.is_some_and(|t| now.duration_since(t).as_millis() as u64 >= SETTLE_MS) && !left_button_held() {
            self.moving = false;
            return Tracked::MoveEnd(self.logical(cw.bounds));
        }
        if covered {
            return Tracked::Covered;
        }
        Tracked::Same
    }

    fn pass_through(&mut self, bar: &tauri::WebviewWindow, pieces: Option<&[Rect]>) {
        let label = bar.label().to_string();
        let b = bar.clone();
        let pieces = pieces.map(|p| p.to_vec());
        let _ = bar.run_on_main_thread(move || pass_set(label, b, pieces));
    }

    fn show(&mut self, bar: &tauri::WebviewWindow) {
        // ordered in right above its window (orderWindow:relativeTo: shows it), never first in front of everything
        match self.number {
            Some(n) => {
                let b = bar.clone();
                let _ = bar.run_on_main_thread(move || Self::order_in_above(&b, n));
            }
            None => {
                let _ = bar.show();
            }
        }
    }

    fn reattach(&mut self, bar: &tauri::WebviewWindow, chrome: &ChromeWindowRef) {
        self.chrome = Some(*chrome);
        self.learn(chrome);
        self.spaces(bar, chrome.state == super::WindowState::Fullscreen);
        // a minimized window is not on screen: nothing to choose from, keep the current one
        if chrome.state == super::WindowState::Minimized {
            return;
        }
        self.consider_switch(bar);
    }

    fn detach(&mut self, bar: &tauri::WebviewWindow) {
        let label = bar.label().to_string();
        if let Ok(mut f) = FLOATS.lock() {
            f.retain(|x| x.label != label);
        }
        if let Ok(mut k) = KNOWN.lock() {
            k.retain(|x| x.label != label);
        }
        if let Some(n) = self.own {
            OURS.lock().unwrap().retain(|x| *x != n);
        }
        self.chrome = None;
        self.number = None;
    }
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    /// `CGEventSourceButtonState`: whether a mouse button is down now (no permission needed; any thread).
    fn CGEventSourceButtonState(state_id: i32, button: u32) -> bool;
}

/// The left mouse button is down (the person is dragging something, such as a window by its title bar).
pub fn left_button_held() -> bool {
    // kCGEventSourceStateCombinedSessionState = 0, kCGMouseButtonLeft = 0
    unsafe { CGEventSourceButtonState(0, 0) }
}

/// When the last activation notice came (see [`watch_activation`]).
static ACTIVATED: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// For this long after an activation notice the loop looks every frame (8 ms) instead of at the quiet pace (ms).
/// The notice comes before the window server has raised the activated app's windows: measured on a Mac, the look the
/// notice wakes still sees the old order, and Chrome's windows come over the bars some 10-40 ms later. At the quiet
/// pace (33 ms) the bar was put back 25-66 ms after the notice (appSwitch p95 54-66 ms).
pub const ACTIVATION_BURST_MS: u64 = 250;

/// Time since the last activation notice.
pub fn since_activation() -> Option<std::time::Duration> {
    ACTIVATED.lock().ok().and_then(|a| a.map(|t| t.elapsed()))
}

/// Whether the loop is in the burst after an activation notice ([`ACTIVATION_BURST_MS`]).
pub fn in_activation_burst() -> bool {
    since_activation().is_some_and(|d| (d.as_millis() as u64) < ACTIVATION_BURST_MS)
}

/// The frontmost app's pid, kept by [`watch_activation`] (0 before it runs).
static FRONT: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);

/// The frontmost app's pid as of the last activation notice.
pub fn front_pid() -> i32 {
    FRONT.load(std::sync::atomic::Ordering::Relaxed)
}

/// Wakes the tracking loop whenever an app is activated (`NSWorkspaceDidActivateApplicationNotification`, no permission
/// needed): Chrome coming forward raises its windows over the bars, another app may cover them; either way the order is
/// put right within one look instead of at the next quiet one (250 ms). Call once, on the main thread.
pub fn watch_activation() {
    use objc2_app_kit::{NSWorkspace, NSWorkspaceDidActivateApplicationNotification};
    FRONT.store(NSWorkspace::sharedWorkspace().frontmostApplication().map(|a| a.processIdentifier()).unwrap_or(0), std::sync::atomic::Ordering::Relaxed);
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    let block = block2::RcBlock::new(move |_n: std::ptr::NonNull<objc2_foundation::NSNotification>| {
        let pid = NSWorkspace::sharedWorkspace().frontmostApplication().map(|a| a.processIdentifier()).unwrap_or(0);
        FRONT.store(pid, std::sync::atomic::Ordering::Relaxed);
        if let Ok(mut a) = ACTIVATED.lock() {
            *a = Some(std::time::Instant::now());
        }
        // another app in front: its windows may come over the floating bars' windows now
        sink_floats(|f| f.pid as i32 == pid);
        pre_float(pid);
        super::manager::debug(|| format!("app activated pid {pid}"));
        super::nudge();
    });
    // SAFETY: a plain observer block on the shared workspace center; kept for the life of the app (never removed).
    let token = unsafe { center.addObserverForName_object_queue_usingBlock(Some(NSWorkspaceDidActivateApplicationNotification), None, None, &block) };
    std::mem::forget(token);
    watch_presses();
}

/// A press in another app's window (Chrome's page, its title bar) raises that window to the front of everything at its
/// level — over the bar, which belongs to this app — without any activation notice when Chrome is already in front.
/// Until the next quiet look (33 ms) the bar was covered: it blinked at every click.
/// A global monitor of mouse presses (no permission needed for mouse events; it sees no keys
/// and cannot change the event) starts the same burst as an activation notice. Main thread, once.
fn watch_presses() {
    use objc2_app_kit::{NSEvent, NSEventMask};
    let block = block2::RcBlock::new(move |_e: std::ptr::NonNull<NSEvent>| {
        if let Ok(mut a) = ACTIVATED.lock() {
            *a = Some(std::time::Instant::now());
        }
        // a press outside a floating bar's window raises another window (or starts something there): the bar goes
        // back on the normal level first, so it never shows over the window that comes up
        let at = core_graphics::event_source::CGEventSource::new(core_graphics::event_source::CGEventSourceStateID::CombinedSessionState).ok().and_then(|s| core_graphics::event::CGEvent::new(s).ok()).map(|e| e.location());
        sink_floats(|f| at.is_some_and(|p| p.x >= f.cg.x && p.x < f.cg.x + f.cg.w && p.y >= f.cg.y && p.y < f.cg.y + f.cg.h));
        super::manager::debug(|| "mouse pressed in another app".to_string());
        super::nudge();
    });
    let mask = NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown | NSEventMask::OtherMouseDown;
    // kept for the life of the app (never removed)
    if let Some(token) = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(mask, &block) {
        std::mem::forget(token);
    }
}

/// The vanishing chat: a bar window that takes clicks only on its pieces (the bar row, each line's band, the
/// request card; logical, from its top left).
///
/// Default for now: `watch` below. NOT YET RIGHT for a press that comes with no move before it (it
/// must be right for that too). Tried and not enough:
///  - transparent pixels: a web view window takes the press on them anyway (third run);
///  - `WWT_BAR_PASS=shape`: the window's event shape (`CGSSetWindowEventShape`, the window server's own call; macOS's counterpart of
///    Windows' SetWindowRgn, but for events only: what is drawn does not change). The window server decides at the moment
///    of the press whether it falls on a piece, so a press with no move before it (a trackpad tap, a remote-control tool)
///    would be decided right too. Not public AppKit. `NSWindow.windowNumber(at:)` follows the shape (checked), but a real
///    press on an empty spot still reached the bar (fourth run): the press is routed by something else.
///
/// `WWT_BAR_PASS=catch` (experimental): [`catch_set`].
///
/// `watch` (default): the window ignores the mouse while the pointer is not over a
/// piece, followed by mouse-move monitors. A press that comes with no move before it is decided by the last move, so
/// it can go wrong (in a real run: line, card and input presses went to the page).
struct Pass {
    label: String,
    bar: tauri::WebviewWindow,
    pieces: Vec<Rect>,
    ignoring: bool,
}
static PASS: std::sync::Mutex<Vec<Pass>> = std::sync::Mutex::new(Vec::new());
static PASS_WATCH: std::sync::Once = std::sync::Once::new();

/// Main thread: the bar's pieces changed (`None`: it takes clicks everywhere again).
fn pass_set(label: String, bar: tauri::WebviewWindow, pieces: Option<Vec<Rect>>) {
    if std::env::var("WWT_BAR_PASS").as_deref() == Ok("catch") {
        catch_set(&label, &bar, pieces.as_deref());
        return;
    }
    if std::env::var("WWT_BAR_PASS").as_deref() == Ok("shape") {
        event_shape(&label, &bar, pieces.as_deref());
        return;
    }
    // the monitors start with the first bar that has pieces (never for the message card alone)
    if pieces.is_some() {
        PASS_WATCH.call_once(watch_moves);
    }
    let undo = {
        let Ok(mut list) = PASS.lock() else { return };
        match (list.iter().position(|p| p.label == label), pieces) {
            (Some(i), Some(v)) => {
                list[i].pieces = v;
                None
            }
            (Some(i), None) => Some(list.remove(i)),
            (None, Some(v)) => {
                list.push(Pass { label, bar, pieces: v, ignoring: false });
                None
            }
            (None, None) => None,
        }
    };
    if let Some(p) = undo.filter(|p| p.ignoring) {
        if let Ok(ptr) = p.bar.ns_window() {
            // SAFETY: the live NSWindow of this webview window, on the main thread.
            unsafe { (*(ptr as *mut objc2_app_kit::NSWindow)).setIgnoresMouseEvents(false) };
        }
    }
    pass_update();
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CgRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSMainConnectionID() -> i32;
    fn CGSNewRegionWithRectList(rects: *const CgRect, count: u32, out: *mut *const std::ffi::c_void) -> i32;
    fn CGSSetWindowEventShape(cid: i32, wid: i32, region: *const std::ffi::c_void) -> i32;
}
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(cf: *const std::ffi::c_void);
}

/// Main thread: the window takes presses only on `pieces` (logical points from its top left, the event shape's own
/// frame); `None`: everywhere again (one rectangle larger than any bar window).
fn event_shape(label: &str, bar: &tauri::WebviewWindow, pieces: Option<&[Rect]>) {
    let Ok(ptr) = bar.ns_window() else { return };
    // SAFETY: the live NSWindow of this webview window, on the main thread.
    let wid = unsafe { (*(ptr as *mut objc2_app_kit::NSWindow)).windowNumber() } as i32;
    let rects: Vec<CgRect> = match pieces {
        Some(v) if !v.is_empty() => v.iter().map(|r| CgRect { x: r.x, y: r.y, w: r.w, h: r.h }).collect(),
        _ => vec![CgRect { x: -10_000.0, y: -10_000.0, w: 20_000.0, h: 20_000.0 }],
    };
    let mut region: *const std::ffi::c_void = std::ptr::null();
    // SAFETY: a valid rect list and out pointer; the region is released after the window server copied it.
    let (made, set) = unsafe {
        let made = CGSNewRegionWithRectList(rects.as_ptr(), rects.len() as u32, &mut region);
        let set = if made == 0 && !region.is_null() { CGSSetWindowEventShape(CGSMainConnectionID(), wid, region) } else { -1 };
        if !region.is_null() {
            CFRelease(region);
        }
        (made, set)
    };
    super::manager::debug(|| format!("{label} event shape {} rect(s) {}", rects.len(), if made == 0 && set == 0 { "set".to_string() } else { format!("failed ({made}, {set})") }));
    // tests (WWT_BAR_SELFTEST): which window the window server would give a press at the first piece's middle and
    // just right of the narrowest piece (no click: `windowNumberAtPoint` follows the event shape)
    if let (Some(v), true) = (pieces.filter(|v| !v.is_empty()), std::env::var("WWT_BAR_SELFTEST").is_ok()) {
        let (label, bar, v) = (label.to_string(), bar.clone(), v.to_vec());
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(300));
            let b2 = bar.clone();
            let _ = bar.run_on_main_thread(move || {
                let Ok(ptr) = b2.ns_window() else { return };
                let ns = ptr as *mut objc2_app_kit::NSWindow;
                // SAFETY: the live NSWindow, on the main thread.
                let (f, me) = unsafe { ((*ns).frame(), (*ns).windowNumber()) };
                let who = |x: f64, y: f64| {
                    let p = objc2_foundation::NSPoint::new(f.origin.x + x, f.origin.y + f.size.height - y);
                    objc2::MainThreadMarker::new().is_some_and(|mtm| objc2_app_kit::NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(p, 0, mtm) == me)
                };
                let first = v[0];
                let thin = v.iter().min_by(|a, b| a.w.total_cmp(&b.w)).copied().unwrap_or(first);
                let (ex, ey) = (thin.x + thin.w + 6.0, thin.y + thin.h / 2.0);
                let empty_on_piece = v.iter().any(|r| ex >= r.x && ex < r.x + r.w && ey >= r.y && ey < r.y + r.h);
                super::manager::debug(|| format!("{label} event shape check piece={} empty={} (empty spot on a piece: {empty_on_piece})", who(first.x + first.w / 2.0, first.y + first.h / 2.0), who(ex, ey)));
            });
        });
    }
}

/// Main thread: each bar with pieces takes the mouse only while the pointer is over one of them.
fn pass_update() {
    let at = objc2_app_kit::NSEvent::mouseLocation();
    let Ok(mut list) = PASS.lock() else { return };
    for p in list.iter_mut() {
        let Ok(ptr) = p.bar.ns_window() else { continue };
        let ns = ptr as *mut objc2_app_kit::NSWindow;
        // SAFETY: the live NSWindow of this webview window, on the main thread.
        let f = unsafe { (*ns).frame() };
        // AppKit's screen points have their origin at the bottom left; the pieces are from the window's top left
        let (x, y) = (at.x - f.origin.x, f.origin.y + f.size.height - at.y);
        let inside = p.pieces.iter().any(|r| x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
        if inside == p.ignoring {
            p.ignoring = !inside;
            // SAFETY: as above.
            unsafe { (*ns).setIgnoresMouseEvents(p.ignoring) };
            super::manager::debug(|| format!("{} pass-through {} at ({x:.0}, {y:.0})", p.label, if p.ignoring { "on" } else { "off" }));
        }
    }
}

/// Mouse moves over other apps (the pointer is over a bar that lets clicks through: the move goes to Chrome) and over
/// this app's windows. Main thread, once; kept for the life of the app.
fn watch_moves() {
    use objc2_app_kit::{NSEvent, NSEventMask};
    let mask = NSEventMask::MouseMoved | NSEventMask::LeftMouseDragged;
    let global = block2::RcBlock::new(move |_e: std::ptr::NonNull<NSEvent>| {
        if PASS.lock().map(|l| !l.is_empty()).unwrap_or(false) {
            pass_update();
        }
    });
    if let Some(token) = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(mask, &global) {
        std::mem::forget(token);
    }
    let local = block2::RcBlock::new(move |e: std::ptr::NonNull<NSEvent>| -> *mut NSEvent {
        if PASS.lock().map(|l| !l.is_empty()).unwrap_or(false) {
            pass_update();
        }
        e.as_ptr()
    });
    // SAFETY: the block returns the event it was given (a valid pointer).
    if let Some(token) = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &local) } {
        std::mem::forget(token);
    }
}

// --- `catch`: a small plain window over each piece --------------------------------------------------------------
//
// The bar's web view window ignores the mouse all the time it has pieces. Over each piece sits a plain borderless
// window of that piece's size (not a web view; almost clear, 1 % so the window server gives it the press), placed by
// this code each time the bar window is (its move, resize and on/off screen notices, and every level or order change
// of the bar above): not a child window, which stayed 81 px off after the bar's two-step resize and move. A press, drag, release, move or wheel on one goes to the bar
// window instead (`sendEvent`, inside this app: no permission). Where there is no piece there is no window of this app
// at all, so the press goes to the page at the moment of the press, moved there or not.

struct Catch {
    label: String,
    bar: objc2::rc::Retained<objc2_app_kit::NSWindow>,
    wins: Vec<objc2::rc::Retained<objc2_app_kit::NSWindow>>,
    /// The pieces the catchers cover (from the bar window's top left), to place them again once the bar window has
    /// its new size and place (the app resizes and moves it in two steps, after this was told).
    pieces: Vec<Rect>,
    /// The last move the bar was told about was over a piece (so it hears once when the pointer leaves them).
    inside: bool,
    /// The bar window's move / resize / on-off screen notices (removed with the catchers).
    observers: Vec<objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2_foundation::NSObjectProtocol>>>,
}

impl Catch {
    fn drop_all(&mut self) {
        for w in self.wins.drain(..) {
            w.orderOut(None);
        }
        let center = objc2_foundation::NSNotificationCenter::defaultCenter();
        for o in self.observers.drain(..) {
            // SAFETY: an observer this code added to the default center.
            unsafe { center.removeObserver(objc2::runtime::ProtocolObject::as_ref(&*o)) };
        }
    }
}

/// Main thread: every bar's catchers where their bar is now (called after each level or order change of a bar).
fn catch_follow_all() {
    // a notice can come while the list is in use (on this thread): that caller places them itself
    CATCH.with(|cell| {
        if let Ok(mut list) = cell.try_borrow_mut() {
            for c in list.iter_mut() {
                catch_place(c);
            }
        }
    });
}

/// The bar window's notices that move its catchers along.
fn catch_observe(label: &str, bar: &objc2_app_kit::NSWindow) -> Vec<objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2_foundation::NSObjectProtocol>>> {
    use objc2_app_kit::{NSWindowDidChangeOcclusionStateNotification, NSWindowDidMoveNotification, NSWindowDidResizeNotification};
    let center = objc2_foundation::NSNotificationCenter::defaultCenter();
    let mut out = Vec::new();
    // SAFETY: the notice names are AppKit's statics; the blocks run on the main queue.
    for name in unsafe { [NSWindowDidMoveNotification, NSWindowDidResizeNotification, NSWindowDidChangeOcclusionStateNotification] } {
        let l = label.to_string();
        let block = block2::RcBlock::new(move |_n: std::ptr::NonNull<objc2_foundation::NSNotification>| {
            CATCH.with(|cell| {
                if let Ok(mut list) = cell.try_borrow_mut() {
                    if let Some(c) = list.iter_mut().find(|c| c.label == l) {
                        catch_place(c);
                    }
                }
            });
        });
        let queue = objc2_foundation::NSOperationQueue::mainQueue();
        // SAFETY: the bar window is a live NSWindow; the observer is removed in `drop_all`.
        let token = unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), Some(bar), Some(&queue), &block) };
        out.push(token);
    }
    out
}
thread_local! {
    static CATCH: std::cell::RefCell<Vec<Catch>> = const { std::cell::RefCell::new(Vec::new()) };
}
static CATCH_WATCH: std::sync::Once = std::sync::Once::new();
thread_local! {
    /// The view that got the last press on a catcher, until its release (drags and the release go to it).
    static CAPTURE: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

/// Screen rectangle (AppKit, bottom-left origin) of a piece given from the bar window's top left.
fn piece_frame(bar: objc2_foundation::NSRect, r: &Rect) -> objc2_foundation::NSRect {
    objc2_foundation::NSRect::new(
        objc2_foundation::NSPoint::new(bar.origin.x + r.x, bar.origin.y + bar.size.height - r.y - r.h),
        objc2_foundation::NSSize::new(r.w, r.h),
    )
}

/// Main thread: the bar's pieces changed (`None` or empty: the bar takes clicks everywhere again).
fn catch_set(label: &str, bar: &tauri::WebviewWindow, pieces: Option<&[Rect]>) {
    use objc2_app_kit::{NSBackingStoreType, NSColor, NSWindow, NSWindowStyleMask};
    let Some(mtm) = objc2::MainThreadMarker::new() else { return };
    let Ok(ptr) = bar.ns_window() else { return };
    // SAFETY: the live NSWindow of this webview window, on the main thread; retained for as long as we keep it.
    let Some(ns) = (unsafe { objc2::rc::Retained::retain(ptr as *mut NSWindow) }) else { return };
    let pieces = pieces.filter(|v| !v.is_empty());
    if pieces.is_some() {
        CATCH_WATCH.call_once(catch_watch);
        if let Ok(mut g) = CATCH_WIN.lock() {
            *g = Some(bar.clone());
        }
    }
    CATCH.with_borrow_mut(|list| {
        let i = match list.iter().position(|c| c.label == label) {
            Some(i) => i,
            None if pieces.is_some() => {
                let observers = catch_observe(label, &ns);
                list.push(Catch { label: label.to_string(), bar: ns.clone(), wins: Vec::new(), pieces: Vec::new(), inside: false, observers });
                list.len() - 1
            }
            None => return,
        };
        let c = &mut list[i];
        let Some(v) = pieces else {
            c.drop_all();
            c.bar.setIgnoresMouseEvents(false);
            list.remove(i);
            super::manager::debug(|| format!("{label} catchers off"));
            return;
        };
        c.bar.setIgnoresMouseEvents(true);
        while c.wins.len() > v.len() {
            let w = c.wins.pop().unwrap();
            w.orderOut(None);
        }
        let f = c.bar.frame();
        while c.wins.len() < v.len() {
            // a panel that never activates this app (a press on it must not take Chrome out of the front)
            let _ = mtm;
            // SAFETY: NSPanel is an NSWindow subclass; allocated and used on the main thread.
            let w = unsafe {
                let a: objc2::rc::Allocated<NSWindow> = objc2::msg_send![objc2::class!(NSPanel), alloc];
                NSWindow::initWithContentRect_styleMask_backing_defer(a, piece_frame(f, &v[c.wins.len()]), NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel, NSBackingStoreType::Buffered, false)
            };
            // panels hide while their app is not active, which this app never is here
            w.setHidesOnDeactivate(false);
            // SAFETY: we keep our own reference; closing must not free it under us.
            unsafe { w.setReleasedWhenClosed(false) };
            w.setOpaque(false);
            w.setHasShadow(false);
            w.setBackgroundColor(Some(&NSColor::colorWithWhite_alpha(0.0, 0.01)));
            w.setAcceptsMouseMovedEvents(true);
            w.setLevel(c.bar.level());
            c.wins.push(w);
        }
        c.pieces = v.to_vec();
        catch_place(c);
        if std::env::var("WWT_BAR_SELFPRESS").as_deref() == Ok("1") {
            SELFPRESS.call_once(|| catch_selfpress(c.label.clone()));
        }
        super::manager::debug(|| format!("{label} catchers {}", v.len()));
    });
    // the bar window gets its new size and place a moment later (two steps, on this thread): place them again then
    let label = label.to_string();
    let b = bar.clone();
    std::thread::spawn(move || {
        for ms in [40u64, 160, 500] {
            std::thread::sleep(std::time::Duration::from_millis(if ms == 40 { 40 } else { ms / 2 }));
            let l = label.clone();
            let _ = b.run_on_main_thread(move || {
                CATCH.with_borrow_mut(|list| {
                    if let Some(c) = list.iter_mut().find(|c| c.label == l) {
                        catch_place(c);
                    }
                })
            });
        }
    });
}

/// Main thread: the catchers over their pieces, from the bar window's frame now, on its level, right above it; off
/// screen while the bar is (hidden, minimized, its space gone).
fn catch_place(c: &mut Catch) {
    if !c.bar.isVisible() {
        for w in &c.wins {
            if w.isVisible() {
                w.orderOut(None);
            }
        }
        return;
    }
    let f = c.bar.frame();
    for (w, r) in c.wins.iter().zip(&c.pieces) {
        let want = piece_frame(f, r);
        let now = w.frame();
        if (now.origin.x - want.origin.x).abs() > 0.5 || (now.origin.y - want.origin.y).abs() > 0.5 || (now.size.width - want.size.width).abs() > 0.5 || (now.size.height - want.size.height).abs() > 0.5 {
            w.setFrame_display(want, false);
        }
        w.setLevel(c.bar.level());
        w.orderWindow_relativeTo(objc2_app_kit::NSWindowOrderingMode::Above, c.bar.windowNumber());
    }
    // tests: each catcher's window number and screen frame, with the bar's (to match what is under a point), what it
    // was asked to be, and where the web view sits in the window (its pieces are from the web view's top left)
    if std::env::var("WWT_BAR_SELFTEST").is_ok() {
        let wants: Vec<String> = c.pieces.iter().map(|r| { let q = piece_frame(f, r); format!("{:.0},{:.0}<-({:.0},{:.0},{:.0},{:.0})", q.origin.x, q.origin.y, r.x, r.y, r.w, r.h) }).collect();
        let wv = web_view_frame(&c.bar);
        super::manager::debug(|| format!("{} catchers wanted {} ; web view in window {:?}", c.label, wants.join(" "), wv));
        let all: Vec<String> = c.wins.iter().map(|w| { let r = w.frame(); format!("{}@{:.0},{:.0},{:.0}x{:.0} L{}", w.windowNumber(), r.origin.x, r.origin.y, r.size.width, r.size.height, w.level()) }).collect();
        super::manager::debug(|| format!("{} catchers placed bar {}@{:.0},{:.0},{:.0}x{:.0} L{}: {}", c.label, c.bar.windowNumber(), f.origin.x, f.origin.y, f.size.width, f.size.height, c.bar.level(), all.join(" ")));
    }
}

/// Tests: the bar's web view frame in its window (x, y from the bottom left, w, h) and whether it is flipped.
fn web_view_frame(bar: &objc2_app_kit::NSWindow) -> Option<(f64, f64, f64, f64, bool, String)> {
    use objc2::runtime::AnyObject;
    // SAFETY: plain AppKit getters on live views, on the main thread.
    unsafe {
        let content: *mut AnyObject = objc2::msg_send![bar, contentView];
        if content.is_null() {
            return None;
        }
        let mut stack = vec![content];
        while let Some(v) = stack.pop() {
            let cls: *const AnyObject = objc2::msg_send![v, class];
            let name: *mut AnyObject = objc2::msg_send![cls, description];
            let utf: *const std::os::raw::c_char = objc2::msg_send![name, UTF8String];
            let n = std::ffi::CStr::from_ptr(utf).to_string_lossy().to_string();
            if n.contains("WKWebView") || n.contains("WryWebView") {
                let fr: objc2_foundation::NSRect = objc2::msg_send![v, frame];
                let sup: *mut AnyObject = objc2::msg_send![v, superview];
                let inw: objc2_foundation::NSRect = objc2::msg_send![sup, convertRect: fr, toView: std::ptr::null_mut::<AnyObject>()];
                let flipped: bool = objc2::msg_send![v, isFlipped];
                return Some((inw.origin.x, inw.origin.y, inw.size.width, inw.size.height, flipped, n));
            }
            let subs: *mut AnyObject = objc2::msg_send![v, subviews];
            let count: usize = objc2::msg_send![subs, count];
            for i in 0..count {
                let s: *mut AnyObject = objc2::msg_send![subs, objectAtIndex: i];
                stack.push(s);
            }
        }
        None
    }
}

static SELFPRESS: std::sync::Once = std::sync::Once::new();

/// Tests (`WWT_BAR_SELFPRESS=1`, no real mouse): 4 s after the first pieces, a press and release made inside this app
/// on the middle of each piece the bar has then (at rest: one every 6 s, after the hover and the recent lines it starts
/// are over), through the same path a real press on a catcher takes (`catch_forward`). The bar screen logs
/// "passthrough down" for each that reaches it.
fn catch_selfpress(label: String) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(4));
        let rest: std::sync::Arc<std::sync::Mutex<Vec<Rect>>> = Default::default();
        {
            let (l, keep) = (label.clone(), rest.clone());
            main_run(move || CATCH.with(|cell| {
                if let Ok(list) = cell.try_borrow() {
                    if let Some(c) = list.iter().find(|c| c.label == l) {
                        *keep.lock().unwrap() = c.pieces.clone();
                    }
                }
            }));
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        let pieces = rest.lock().unwrap().clone();
        for (i, r) in pieces.iter().copied().enumerate() {
            let waited = selfpress_wait_hands_off();
            let l = label.clone();
            let ok = main_run(move || {
                use objc2_app_kit::{NSEvent, NSEventType};
                CATCH.with(|cell| {
                    let Ok(mut list) = cell.try_borrow_mut() else { return };
                    let Some(c) = list.iter_mut().find(|c| c.label == l) else { return };
                    // the piece with this number now (the bar changes after a press: a pressed request card goes)
                    let r = c.pieces.get(i).copied().unwrap_or(r);
                    // the screen point of this piece's middle, and the catcher over it now
                    let f = c.bar.frame();
                    let want = piece_frame(f, &r);
                    let at = objc2_foundation::NSPoint::new(want.origin.x + want.size.width / 2.0, want.origin.y + want.size.height / 2.0);
                    let Some(w) = c.wins.iter().find(|w| { let q = w.frame(); at.x >= q.origin.x && at.x < q.origin.x + q.size.width && at.y >= q.origin.y && at.y < q.origin.y + q.size.height }).cloned() else {
                        super::manager::debug(|| format!("{l} selfpress {i} at ({:.0}, {:.0}): no catcher there", at.x, at.y));
                        return;
                    };
                    let q = w.frame();
                    let local = objc2_foundation::NSPoint::new(at.x - q.origin.x, at.y - q.origin.y);
                    let now = objc2_foundation::NSProcessInfo::processInfo().systemUptime();
                    let bar = c.bar.clone();
                    for (t, dt) in [(NSEventType::LeftMouseDown, 0.0), (NSEventType::LeftMouseUp, 0.03)] {
                        if let Some(e) = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                            t, local, objc2_app_kit::NSEventModifierFlags::empty(), now + dt, w.windowNumber(), None, 0, 1, if dt == 0.0 { 1.0 } else { 0.0 },
                        ) {
                            catch_forward(&bar, &w, &e);
                        }
                    }
                    super::manager::debug(|| format!("{l} selfpress {i} at ({:.0}, {:.0}) piece ({:.0},{:.0},{:.0},{:.0}) on catcher {} (waited {waited})", at.x, at.y, r.x, r.y, r.w, r.h, w.windowNumber()));
                });
            });
            if !ok {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(6000));
        }
    });
}

/// How long a self press waits after the person's last real press (and for every real button to be up).
const SELFPRESS_QUIET_MS: u128 = 1000;

/// Tests: waits (off the main thread, up to 15 s) until no real mouse button is down and the last real press (any app)
/// was at least [`SELFPRESS_QUIET_MS`] ago; says how long it waited ("0 ms", "830 ms", "15000 ms, still busy").
///
/// The web view takes the pressed buttons of a forwarded event from the real mouse, not from the event (its mousedown
/// reads `buttons` 0 for a self press). A self press while the person held a button somewhere else (a real press 238 ms before self press 1,
/// the person using this Mac) gave the page no pointerup for it; the
/// bar screen then kept "pressing" (its hover waits for the release), the next self press made no pointerdown (a
/// button was still down for the page) and its release let the waiting hover start 14 ms later (the bar grew 133 → 324
/// px, one catcher for the whole card). A real click has no such gap: its own button is the one the page reads.
fn selfpress_wait_hands_off() -> String {
    let start = std::time::Instant::now();
    loop {
        // SAFETY: a plain class getter (the buttons held now, from the window server), callable from any thread.
        let held: usize = unsafe { objc2::msg_send![objc2::class!(NSEvent), pressedMouseButtons] };
        let quiet = since_activation().is_none_or(|d| d.as_millis() >= SELFPRESS_QUIET_MS);
        let ms = start.elapsed().as_millis();
        if held == 0 && quiet {
            return format!("{ms} ms");
        }
        if ms >= 15_000 {
            return format!("{ms} ms, still busy");
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// Main thread: the same event for the bar window, at the same place on screen.
fn catch_forward(bar: &objc2_app_kit::NSWindow, from: &objc2_app_kit::NSWindow, e: &objc2_app_kit::NSEvent) -> bool {
    use objc2_app_kit::{NSEvent, NSEventType};
    let t = e.r#type();
    let ff = from.frame();
    let bf = bar.frame();
    let at = e.locationInWindow();
    let loc = objc2_foundation::NSPoint::new(ff.origin.x + at.x - bf.origin.x, ff.origin.y + at.y - bf.origin.y);
    // the real event's Quartz copy, told it is over the bar window (the web view took no press made with
    // mouseEventWithType until a real move had reached it); that kind only if the copy fails
    let ev = if std::env::var("WWT_BAR_CATCH_EVENTS").as_deref() != Ok("made") {
        // SAFETY: plain Quartz calls on a copy we own and release.
        unsafe {
            let cg: *const std::ffi::c_void = objc2::msg_send![e, CGEvent];
            if cg.is_null() {
                None
            } else {
                let copy = CGEventCreateCopy(cg);
                if copy.is_null() {
                    None
                } else {
                    CGEventSetIntegerValueField(copy, 91, bar.windowNumber() as i64);
                    CGEventSetIntegerValueField(copy, 92, bar.windowNumber() as i64);
                    let ns: Option<objc2::rc::Retained<NSEvent>> = objc2::msg_send![objc2::class!(NSEvent), eventWithCGEvent: copy];
                    CFRelease(copy);
                    ns.filter(|n| n.windowNumber() == bar.windowNumber())
                }
            }
        }
    } else {
        None
    };
    let ev = if ev.is_some() {
        ev
    } else {
        NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            t,
            loc,
            e.modifierFlags(),
            e.timestamp(),
            bar.windowNumber(),
            None,
            e.eventNumber(),
            e.clickCount(),
            e.pressure(),
        )
    };
    let Some(ev) = ev else { return false };
    // straight to the web view under that point (and, from a press to its release, the view that got the press):
    // through the bar window's sendEvent the first press of a window that is not key only makes it key and is lost
    use objc2::runtime::AnyObject;
    // SAFETY: AppKit view calls on live views of the bar window, on the main thread, with an event made for it.
    unsafe {
        let content: *mut AnyObject = objc2::msg_send![bar, contentView];
        if content.is_null() {
            return false;
        }
        let down = matches!(t, NSEventType::LeftMouseDown | NSEventType::RightMouseDown | NSEventType::OtherMouseDown);
        let held = matches!(t, NSEventType::LeftMouseDragged | NSEventType::LeftMouseUp | NSEventType::RightMouseDragged | NSEventType::RightMouseUp | NSEventType::OtherMouseDragged | NSEventType::OtherMouseUp);
        let view: *mut AnyObject = match (down, held, CAPTURE.with(|c| c.get())) {
            (false, true, Some(v)) => v as *mut AnyObject,
            _ => objc2::msg_send![content, hitTest: loc],
        };
        if view.is_null() {
            return false;
        }
        if down {
            CAPTURE.with(|c| c.set(Some(view as usize)));
            // the web view takes a press only once it has seen the pointer there (a press with no move before it, a
            // trackpad tap or a remote tool, went nowhere): first the move a hand would have made
            let cg: *const std::ffi::c_void = objc2::msg_send![e, CGEvent];
            let mv = if cg.is_null() { std::ptr::null() } else { CGEventCreateCopy(cg) };
            let made = if mv.is_null() {
                None
            } else {
                CGEventSetType(mv, 5); // kCGEventMouseMoved
                CGEventSetIntegerValueField(mv, 91, bar.windowNumber() as i64);
                CGEventSetIntegerValueField(mv, 92, bar.windowNumber() as i64);
                let ns: Option<objc2::rc::Retained<NSEvent>> = objc2::msg_send![objc2::class!(NSEvent), eventWithCGEvent: mv];
                CFRelease(mv);
                ns
            };
            let made = made.or_else(|| {
                NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                    NSEventType::MouseMoved, loc, e.modifierFlags(), e.timestamp(), bar.windowNumber(), None, 0, 0, 0.0,
                )
            });
            if let Some(mv) = made {
                let _: () = objc2::msg_send![view, mouseMoved: &*mv];
            }
        }
        let ev = &*ev;
        match t {
            NSEventType::LeftMouseDown => { let _: () = objc2::msg_send![view, mouseDown: ev]; }
            NSEventType::LeftMouseUp => { let _: () = objc2::msg_send![view, mouseUp: ev]; }
            NSEventType::LeftMouseDragged => { let _: () = objc2::msg_send![view, mouseDragged: ev]; }
            NSEventType::RightMouseDown => { let _: () = objc2::msg_send![view, rightMouseDown: ev]; }
            NSEventType::RightMouseUp => { let _: () = objc2::msg_send![view, rightMouseUp: ev]; }
            NSEventType::RightMouseDragged => { let _: () = objc2::msg_send![view, rightMouseDragged: ev]; }
            NSEventType::OtherMouseDown => { let _: () = objc2::msg_send![view, otherMouseDown: ev]; }
            NSEventType::OtherMouseUp => { let _: () = objc2::msg_send![view, otherMouseUp: ev]; }
            NSEventType::OtherMouseDragged => { let _: () = objc2::msg_send![view, otherMouseDragged: ev]; }
            NSEventType::MouseMoved => { let _: () = objc2::msg_send![view, mouseMoved: ev]; }
            NSEventType::ScrollWheel => { let _: () = objc2::msg_send![view, scrollWheel: ev]; }
            _ => bar.sendEvent(ev),
        }
        if matches!(t, NSEventType::LeftMouseUp | NSEventType::RightMouseUp | NSEventType::OtherMouseUp) {
            CAPTURE.with(|c| c.set(None));
        }
    }
    true
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventCreateCopy(e: *const std::ffi::c_void) -> *const std::ffi::c_void;
    fn CGEventSetIntegerValueField(e: *const std::ffi::c_void, field: u32, value: i64);
    fn CGEventSetType(e: *const std::ffi::c_void, t: u32);
}

/// While the pointer was last seen on a bar's pieces: a look every 250 ms whether it is still on them. A pointer that
/// jumps away (moved by a tool, a warp) makes no move the monitors could see, and the bar stayed "pointer on" (its
/// whole card taking clicks). Stops once no bar has the pointer.
static LEAVE_WATCH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
fn catch_watch_leave(bar: &objc2_app_kit::NSWindow) {
    use std::sync::atomic::Ordering;
    if LEAVE_WATCH.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = bar;
    std::thread::spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_millis(250));
        let (tx, rx) = std::sync::mpsc::channel();
        let job = move || {
            let still = CATCH.with(|cell| {
                let Ok(mut list) = cell.try_borrow_mut() else { return true };
                let at = objc2_app_kit::NSEvent::mouseLocation();
                let mut any = false;
                for c in list.iter_mut().filter(|c| c.inside) {
                    let on = c.wins.iter().any(|w| {
                        let f = w.frame();
                        w.isVisible() && at.x >= f.origin.x && at.x < f.origin.x + f.size.width && at.y >= f.origin.y && at.y < f.origin.y + f.size.height
                    });
                    if on {
                        any = true;
                        continue;
                    }
                    c.inside = false;
                    catch_tell_left(c, at);
                }
                any
            });
            let _ = tx.send(still);
        };
        if !main_run(job) {
            LEAVE_WATCH.store(false, Ordering::SeqCst);
            return;
        }
        if !rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap_or(false) {
            LEAVE_WATCH.store(false, Ordering::SeqCst);
            return;
        }
    });
}

/// Runs `f` on the main thread (any bar window's handle will do: they share the app's main thread).
fn main_run(f: impl FnOnce() + Send + 'static) -> bool {
    let w = CATCH_WIN.lock().ok().and_then(|g| g.clone());
    match w {
        Some(w) => w.run_on_main_thread(f).is_ok(),
        None => false,
    }
}
static CATCH_WIN: std::sync::Mutex<Option<tauri::WebviewWindow>> = std::sync::Mutex::new(None);

/// Main thread: tells the bar's web view the pointer is outside it (its hover ends).
fn catch_tell_left(c: &Catch, at: objc2_foundation::NSPoint) {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSEvent, NSEventType};
    let bf = c.bar.frame();
    let loc = objc2_foundation::NSPoint::new(at.x - bf.origin.x, at.y - bf.origin.y);
    let Some(ev) = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
        NSEventType::MouseMoved, loc, objc2_app_kit::NSEventModifierFlags::empty(), 0.0, c.bar.windowNumber(), None, 0, 0, 0.0,
    ) else { return };
    // SAFETY: AppKit view calls on the bar window's live views, on the main thread.
    unsafe {
        let content: *mut AnyObject = objc2::msg_send![&*c.bar, contentView];
        let view = CAPTURE.with(|x| x.get()).map(|v| v as *mut AnyObject).or_else(|| {
            let mid = objc2_foundation::NSPoint::new(bf.size.width / 2.0, 4.0);
            let v: *mut AnyObject = if content.is_null() { std::ptr::null_mut() } else { objc2::msg_send![content, hitTest: mid] };
            (!v.is_null()).then_some(v)
        });
        match view {
            Some(v) => { let _: () = objc2::msg_send![v, mouseMoved: &*ev]; }
            None => c.bar.sendEvent(&ev),
        }
    }
    // the web view ends its hover only on a real exit: tell the bar screen itself
    if let Ok(g) = CATCH_WIN.lock() {
        if let Some(w) = g.as_ref() {
            use tauri::Emitter;
            let _ = w.emit_to(c.label.as_str(), "bar:left", ());
        }
    }
    super::manager::debug(|| format!("{} pointer left its pieces (seen by the look)", c.label));
}

/// The monitors (main thread, once): this app's events on a catcher go to its bar; moves over other apps tell a bar
/// once that the pointer left its pieces (its hover ends).
fn catch_watch() {
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventType};
    let local_mask = NSEventMask::LeftMouseDown
        | NSEventMask::LeftMouseUp
        | NSEventMask::LeftMouseDragged
        | NSEventMask::RightMouseDown
        | NSEventMask::RightMouseUp
        | NSEventMask::RightMouseDragged
        | NSEventMask::OtherMouseDown
        | NSEventMask::OtherMouseUp
        | NSEventMask::OtherMouseDragged
        | NSEventMask::MouseMoved
        | NSEventMask::ScrollWheel;
    let local = block2::RcBlock::new(move |e: std::ptr::NonNull<NSEvent>| -> *mut NSEvent {
        let Some(mtm) = objc2::MainThreadMarker::new() else { return e.as_ptr() };
        // SAFETY: the event the monitor was given.
        let ev = unsafe { e.as_ref() };
        let Some(w) = ev.window(mtm) else { return e.as_ptr() };
        let n = w.windowNumber();
        let took = CATCH.with_borrow_mut(|list| {
            for c in list.iter_mut() {
                if c.wins.iter().any(|x| x.windowNumber() == n) {
                    // a catcher must never stay where its bar is gone (it would eat the page's clicks unseen)
                    if !c.bar.isVisible() {
                        for x in c.wins.drain(..) {
                            x.orderOut(None);
                        }
                        super::manager::debug(|| format!("{} catchers removed: the bar is not on screen", c.label));
                        return false;
                    }
                    if matches!(ev.r#type(), NSEventType::MouseMoved | NSEventType::LeftMouseDown | NSEventType::RightMouseDown | NSEventType::OtherMouseDown) {
                        c.inside = true;
                        catch_watch_leave(&c.bar);
                    }
                    if ev.r#type() == NSEventType::LeftMouseDown {
                        super::manager::debug(|| format!("{} catcher press", c.label));
                    }
                    return catch_forward(&c.bar, &w, ev);
                }
            }
            false
        });
        if took {
            std::ptr::null_mut()
        } else {
            e.as_ptr()
        }
    });
    // SAFETY: the block returns the event it was given or null (swallowed).
    if let Some(token) = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(local_mask, &local) } {
        std::mem::forget(token);
    }
    let global = block2::RcBlock::new(move |_e: std::ptr::NonNull<NSEvent>| {
        let Some(_mtm) = objc2::MainThreadMarker::new() else { return };
        let at = NSEvent::mouseLocation();
        CATCH.with_borrow_mut(|list| {
            for c in list.iter_mut().filter(|c| c.inside) {
                c.inside = false;
                let bf = c.bar.frame();
                let loc = objc2_foundation::NSPoint::new(at.x - bf.origin.x, at.y - bf.origin.y);
                if let Some(ev) = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                    NSEventType::MouseMoved,
                    loc,
                    objc2_app_kit::NSEventModifierFlags::empty(),
                    0.0,
                    c.bar.windowNumber(),
                    None,
                    0,
                    0,
                    0.0,
                ) {
                    c.bar.sendEvent(&ev);
                }
            }
        });
    });
    if let Some(token) = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::MouseMoved | NSEventMask::LeftMouseDragged, &global) {
        std::mem::forget(token);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(number: i64, pid: u32, layer: i64, x: f64, y: f64, ww: f64, h: f64) -> CgWindow {
        CgWindow { number, pid, layer, bounds: Rect { x, y, w: ww, h } }
    }

    #[test]
    fn finds_the_chrome_window_by_pid_and_bounds() {
        let list = [w(1, 9, 25, 0.0, 0.0, 1920.0, 25.0), w(2, 7, 0, 100.0, 100.0, 1100.0, 800.0), w(3, 7, 0, 300.0, 300.0, 900.0, 700.0), w(4, 8, 0, 300.0, 300.0, 900.0, 700.0)];
        assert_eq!(find_chrome(&list, 7, Rect { x: 301.0, y: 302.0, w: 900.0, h: 700.0 }).unwrap().number, 3);
        assert!(find_chrome(&list, 7, Rect { x: 0.0, y: 0.0, w: 10.0, h: 10.0 }).is_none(), "no match among several: none yet");
        let one = [w(2, 7, 0, 100.0, 100.0, 1100.0, 800.0)];
        assert_eq!(find_chrome(&one, 7, Rect { x: 0.0, y: 0.0, w: 10.0, h: 10.0 }).unwrap().number, 2, "the only window of the pid");
        assert!(find_chrome(&list, 5, Rect { x: 0.0, y: 0.0, w: 10.0, h: 10.0 }).is_none());
    }

    /// Real Chrome windows (a real-Chrome test sets `WWT_BAR_REATTACH_CASE`): each space's daemon
    /// bounds choose that space's own window, and no two spaces share one.
    #[test]
    #[ignore]
    fn real_chrome_windows_each_get_their_own_bar() {
        let path = std::env::var("WWT_BAR_REATTACH_CASE").expect("WWT_BAR_REATTACH_CASE");
        let case: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let pid = case["pid"].as_u64().unwrap() as u32;
        let list = on_screen();
        let mut chosen = Vec::new();
        let spaces = case["spaces"].as_array().unwrap();
        let daemon: Vec<Rect> = spaces
            .iter()
            .map(|s| {
                let w = &s["window"];
                Rect { x: w["left"].as_f64().unwrap(), y: w["top"].as_f64().unwrap(), w: w["width"].as_f64().unwrap(), h: w["height"].as_f64().unwrap() }
            })
            .collect();
        // as the manager does: the daemon's bounds in screen coordinates (super::screen_bounds)
        let fitted = super::super::screen_bounds(pid, &daemon);
        eprintln!("fit {:?}", fit_for(pid, &daemon));
        for (s, r) in spaces.iter().zip(fitted) {
            let r = r.expect("a window of that Chrome on screen");
            let n = rechoose(&list, pid, r, None).unwrap_or_else(|| panic!("no window of pid {pid} at {r:?}"));
            let cg = list.iter().find(|x| x.number == n).unwrap().bounds;
            eprintln!("space {} daemon {:?} → window {} {:?}", s["id"], r, n, cg);
            chosen.push(n);
        }
        let mut uniq = chosen.clone();
        uniq.sort();
        uniq.dedup();
        assert_eq!(uniq.len(), chosen.len(), "two spaces chose the same window: {chosen:?}");
    }

    /// What one look costs: `cargo test --offline window_list_cost -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn window_list_cost() {
        let n = 200;
        let time = |f: &dyn Fn() -> usize| {
            let t = std::time::Instant::now();
            let mut c = 0;
            for _ in 0..n {
                c += f();
            }
            (t.elapsed().as_secs_f64() * 1000.0 / n as f64, c / n)
        };
        let (full, count) = time(&|| on_screen().len());
        let (ids, _) = time(&|| order().len());
        let first = order().into_iter().find(|w| bounds_of(*w).is_some_and(|b| b.w > 200.0)).unwrap_or(0);
        let (one, _) = time(&|| bounds_of(first).map_or(0, |_| 1));
        eprintln!("full list {full:.3} ms ({count} windows); numbers only {ids:.3} ms; one window's bounds {one:.3} ms");
    }

    #[test]
    fn floats_only_over_the_front_window_with_no_chrome_bubble_open() {
        let menu_bar = w(1, 50, 25, 0.0, 0.0, 1920.0, 25.0);
        let bar = w(9, 77, 0, 400.0, 700.0, 316.0, 52.0);
        let a = w(2, 7, 0, 100.0, 100.0, 900.0, 700.0);
        let b = w(3, 7, 0, 300.0, 200.0, 900.0, 700.0);
        let other = w(4, 8, 0, 0.0, 0.0, 500.0, 500.0);
        assert!(float_ok(&[menu_bar, bar, a, b, other], &[9], 2, 7), "front window, nothing open");
        assert!(!float_ok(&[menu_bar, b, bar, a, other], &[9], 2, 7), "another Chrome window in front");
        assert!(!float_ok(&[other, bar, a], &[9], 2, 7), "another app's window in front");
        let panel = w(5, 8, 3, 0.0, 0.0, 200.0, 200.0);
        assert!(!float_ok(&[panel, bar, a], &[9], 2, 7), "another app's floating panel in front");
        let suggest = w(6, 7, 0, 150.0, 140.0, 600.0, 300.0);
        assert!(!float_ok(&[suggest, bar, a], &[9], 2, 7), "the address bar's suggestions are open");
        let bubble = w(6, 7, 0, 600.0, 100.0, 320.0, 160.0);
        assert!(!float_ok(&[bar, a, bubble], &[9], 2, 7), "a permission bubble, even behind in the list");
        let menu = w(6, 7, 101, 200.0, 120.0, 220.0, 300.0);
        assert!(!float_ok(&[menu, bar, a], &[9], 2, 7), "a Chrome menu is open");
        assert!(!float_ok(&[bar, b], &[9], 2, 7), "its window is not on screen");
    }

    #[test]
    fn the_link_address_line_is_not_a_bubble() {
        let a = w(2, 7, 0, 100.0, 100.0, 900.0, 700.0);
        let status = w(6, 7, 0, 100.0, 776.0, 500.0, 24.0);
        assert!(!is_small_of(&status, 7, a.bounds), "thin: the link address at the bottom");
        let bubble = w(6, 7, 0, 241.0, 200.0, 320.0, 266.0);
        assert!(is_small_of(&bubble, 7, a.bounds));
        assert!(!is_small_of(&bubble, 8, a.bounds), "another app's");
        let bar = w(9, 77, 0, 400.0, 700.0, 316.0, 52.0);
        assert!(float_ok(&[bar, a, status], &[9], 2, 7), "floats while the link address shows");
    }

    #[test]
    fn floats_at_once_when_its_chrome_comes_forward() {
        let bar = w(9, 77, 0, 400.0, 700.0, 316.0, 52.0);
        let a = w(2, 7, 0, 100.0, 100.0, 900.0, 700.0);
        let b = w(3, 7, 0, 300.0, 200.0, 900.0, 700.0);
        let other = w(4, 8, 0, 0.0, 0.0, 1500.0, 1000.0);
        assert!(float_ok_on_activation(&[other, bar, a, b], &[9], 2, 7), "another app in front (it goes behind): its front window");
        assert!(!float_ok_on_activation(&[other, b, bar, a], &[9], 2, 7), "another Chrome window is Chrome's front one");
        let panel = w(5, 8, 3, 0.0, 0.0, 200.0, 200.0);
        assert!(!float_ok_on_activation(&[panel, other, bar, a], &[9], 2, 7), "another app's floating panel");
        let bubble = w(6, 7, 0, 600.0, 100.0, 320.0, 160.0);
        assert!(!float_ok_on_activation(&[other, bar, a, bubble], &[9], 2, 7), "a bubble of that Chrome");
    }

    #[test]
    fn directly_above_by_numbers_skips_our_own_windows() {
        let order = [5, 10, 11, 2, 7];
        assert!(directly_above_ids(&order, 10, 2, &[10, 11]), "our strip between bar and window is fine");
        assert!(!directly_above_ids(&order, 5, 2, &[5]), "another window between");
        assert!(!directly_above_ids(&order, 7, 2, &[7]), "below its window");
    }

    #[test]
    fn reads_the_real_window_list_without_a_permission_prompt() {
        // owner pid, number, layer and bounds need no screen-recording permission; a locked screen may list nothing
        let list = on_screen();
        let all = windows(kCGWindowListOptionAll);
        assert!(all.len() >= list.len());
        eprintln!("on screen {}, all {}", list.len(), all.len());
        if let Some(w) = all.first() {
            assert!(exists(w.number));
        }
        assert!(!exists(-1));
    }

    #[test]
    fn fit_finds_the_scale_and_offset_between_cdp_and_the_window_list() {
        // measured on a Mac with three displays (real-Chrome test)
        let daemon = [Rect { x: 60.0, y: 80.0, w: 700.0, h: 500.0 }, Rect { x: 480.0, y: 120.0, w: 700.0, h: 500.0 }, Rect { x: 900.0, y: 160.0, w: 700.0, h: 500.0 }];
        let screen = [Rect { x: 1002.0, y: 224.0, w: 630.0, h: 450.0 }, Rect { x: 624.0, y: 188.0, w: 630.0, h: 450.0 }, Rect { x: 246.0, y: 152.0, w: 630.0, h: 450.0 }];
        let f = fit(&daemon, &screen).unwrap();
        assert!((f.s - 0.9).abs() < 1e-9 && (f.ox - 192.0).abs() < 1e-9 && (f.oy - 80.0).abs() < 1e-9, "{f:?}");
        let cg: Vec<CgWindow> = screen.iter().enumerate().map(|(i, r)| CgWindow { number: 10 + i as i64, pid: 7, layer: 0, bounds: *r }).collect();
        let chosen: Vec<i64> = daemon.iter().map(|d| rechoose(&cg, 7, f.apply(*d), None).unwrap()).collect();
        assert_eq!(chosen, vec![12, 11, 10], "each space its own window");
        // same coordinates (the usual case): the identity
        assert_eq!(fit(&daemon, &daemon), Some(Fit::IDENTITY));
        assert_eq!(fit(&daemon, &[]), None);
        // one agent window among other windows of the same size: no shift is read into it
        let one = [Rect { x: 300.0, y: 200.0, w: 800.0, h: 600.0 }];
        let others = [Rect { x: 0.0, y: 30.0, w: 800.0, h: 600.0 }, Rect { x: 300.0, y: 200.0, w: 800.0, h: 600.0 }];
        assert_eq!(fit(&one, &others), Some(Fit::IDENTITY));
    }

    #[test]
    fn rechoose_moves_a_bar_to_its_own_window_once_the_windows_part() {
        // three spaces opened at the same default place: every bar took window 2 first
        let a = w(2, 7, 0, 100.0, 100.0, 900.0, 700.0);
        let b = w(3, 7, 0, 100.0, 100.0, 900.0, 700.0);
        assert_eq!(rechoose(&[a, b], 7, a.bounds, Some(2)), Some(2), "still stacked: keep the current one");
        // window 3 was moved aside; the daemon reports space B's window there
        let b2 = w(3, 7, 0, 1000.0, 120.0, 900.0, 700.0);
        assert_eq!(rechoose(&[a, b2], 7, b2.bounds, Some(2)), Some(3));
        // no window matches (moving right now): keep what is
        assert_eq!(rechoose(&[a, b2], 7, Rect { x: 500.0, y: 500.0, w: 900.0, h: 700.0 }, Some(2)), None);
        // another Chrome's window at the same place is never chosen
        let other = w(9, 8, 0, 1000.0, 120.0, 900.0, 700.0);
        assert_eq!(rechoose(&[other, a], 7, b2.bounds, Some(2)), None);
    }

}
