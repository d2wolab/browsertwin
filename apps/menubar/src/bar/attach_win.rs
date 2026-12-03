//! Floating bar, Windows side.
//!
//! The bar window is owned by the Space Chrome's top-level window (`GWLP_HWNDPARENT`): Windows then keeps it just
//! above that window in the z-order, hides it when Chrome is minimized and shows it again on restore, and lets other
//! apps' windows cover both. With `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW` a press on the bar never takes the keyboard
//! focus from the app the person is typing in, and the bar has no taskbar button.
//!
//! Checked with a stand-alone prototype on Windows 11 / Chrome 158 (1920x1080, 100 %): owner, both styles, the bar
//! follows a moved Chrome window, and presses on the bar took control over and gave it back on an ordinary page and on
//! a page that stops every click at its window, with the foreground window unchanged.
//!
//! Raw `user32` / `dwmapi` declarations: no new crate. Everything here works on window handles as `isize` and physical
//! pixels; the `Attach` impl at the end is a thin wrapper that takes the handle from the Tauri window and reports the
//! Chrome window's rectangle in DIP, the unit of the bounds the daemon sends.
#![cfg(windows)]

use std::ffi::c_void;

type Hwnd = *mut c_void;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct RawRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[link(name = "user32")]
extern "system" {
    fn EnumWindows(cb: extern "system" fn(Hwnd, isize) -> i32, lparam: isize) -> i32;
    fn GetWindowThreadProcessId(hwnd: Hwnd, pid: *mut u32) -> u32;
    fn IsWindowVisible(hwnd: Hwnd) -> i32;
    fn IsIconic(hwnd: Hwnd) -> i32;
    fn IsWindow(hwnd: Hwnd) -> i32;
    fn GetClassNameW(hwnd: Hwnd, buf: *mut u16, len: i32) -> i32;
    fn GetWindowRect(hwnd: Hwnd, rect: *mut RawRect) -> i32;
    fn GetClientRect(hwnd: Hwnd, rect: *mut RawRect) -> i32;
    fn GetWindowRgnBox(hwnd: Hwnd, rect: *mut RawRect) -> i32;
    fn GetWindowLongPtrW(hwnd: Hwnd, index: i32) -> isize;
    fn SetWindowLongPtrW(hwnd: Hwnd, index: i32, value: isize) -> isize;
    fn SetWindowPos(hwnd: Hwnd, after: Hwnd, x: i32, y: i32, w: i32, h: i32, flags: u32) -> i32;
    fn GetDpiForWindow(hwnd: Hwnd) -> u32;
    fn GetForegroundWindow() -> Hwnd;
    fn SetForegroundWindow(hwnd: Hwnd) -> i32;
    fn GetWindow(hwnd: Hwnd, cmd: u32) -> Hwnd;
}

type WinEventProc = extern "system" fn(isize, u32, Hwnd, i32, i32, u32, u32);
#[repr(C)]
struct Msg {
    hwnd: Hwnd,
    message: u32,
    wparam: usize,
    lparam: isize,
    time: u32,
    pt: (i32, i32),
    private: u32,
}
#[link(name = "user32")]
extern "system" {
    fn SetWinEventHook(min: u32, max: u32, module: isize, proc_: WinEventProc, pid: u32, tid: u32, flags: u32) -> isize;
    fn GetMessageW(msg: *mut Msg, hwnd: Hwnd, min: u32, max: u32) -> i32;
    fn TranslateMessage(msg: *const Msg) -> i32;
    fn DispatchMessageW(msg: *const Msg) -> isize;
}
#[link(name = "comctl32")]
extern "system" {
    fn SetWindowSubclass(hwnd: Hwnd, proc_: extern "system" fn(Hwnd, u32, usize, isize, usize, usize) -> isize, id: usize, data: usize) -> i32;
    fn DefSubclassProc(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize;
}

#[link(name = "gdi32")]
extern "system" {
    fn CreateRectRgn(l: i32, t: i32, r: i32, b: i32) -> *mut std::ffi::c_void;
    fn CombineRgn(dst: *mut std::ffi::c_void, a: *mut std::ffi::c_void, b: *mut std::ffi::c_void, mode: i32) -> i32;
    fn DeleteObject(obj: *mut std::ffi::c_void) -> i32;
}
/// CombineRgn: the union of the two regions.
const RGN_OR: i32 = 2;
#[link(name = "user32")]
extern "system" {
    fn SetWindowRgn(hwnd: Hwnd, rgn: *mut std::ffi::c_void, redraw: i32) -> i32;
}
#[link(name = "dwmapi")]
extern "system" {
    fn DwmGetWindowAttribute(hwnd: Hwnd, attr: u32, out: *mut c_void, size: u32) -> i32;
}

const GWL_EXSTYLE: i32 = -20;
const GWL_STYLE: i32 = -16;
/// Frame parts the window toolkit leaves on an undecorated window (caption, system menu, sizing border, min/max).
const FRAME_STYLES: isize = 0x00C0_0000 | 0x0008_0000 | 0x0004_0000 | 0x0002_0000 | 0x0001_0000;
const WS_POPUP: isize = 0x8000_0000u32 as i32 as isize;
const GW_OWNER: u32 = 4;
const GW_HWNDPREV: u32 = 3;
const WM_MOVING: u32 = 0x0216;
const WM_NCPAINT: u32 = 0x0085;
const WM_NCACTIVATE: u32 = 0x0086;
/// Undocumented: the themed caption and frame drawing of DefWindowProc (sent on activation and on SetWindowText).
const WM_NCUAHDRAWCAPTION: u32 = 0x00AE;
const WM_NCUAHDRAWFRAME: u32 = 0x00AF;
/// Height of Chrome's tab strip and toolbar (DIP): a dragged bar stays below it (manager.rs `CHROME_TOP`).
const CHROME_TOP_DIP: f64 = 88.0;
const SUBCLASS_ID: usize = 0x5757_4252;
const SWP_ASYNCWINDOWPOS: u32 = 0x4000;
/// How long another window must stay the better match for the daemon's bounds before the bar moves to it (ms).
const SWITCH_AFTER_MS: u64 = 700;
const GWLP_HWNDPARENT: i32 = -8;
const WS_EX_TOOLWINDOW: isize = 0x0000_0080;
const WS_EX_NOACTIVATE: isize = 0x0800_0000;
const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
const SWP_NOSIZE: u32 = 0x0001;
const SWP_NOMOVE: u32 = 0x0002;
const SWP_NOZORDER: u32 = 0x0004;
const SWP_NOACTIVATE: u32 = 0x0010;
const SWP_FRAMECHANGED: u32 = 0x0020;
const SWP_NOOWNERZORDER: u32 = 0x0200;
const CHROME_CLASS: &str = "Chrome_WidgetWin_1";

/// A rectangle in physical pixels (screen coordinates).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct RectPx {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// One top-level Chrome window of the Space Chrome's process.
#[derive(Clone, Copy, Debug)]
pub struct Candidate {
    pub hwnd: isize,
    /// `GetWindowRect` (includes the invisible resize border, like the bounds Chrome reports over CDP).
    pub rect: RectPx,
    pub minimized: bool,
    /// Pixels per DIP of that window (1.0 at 100 %).
    pub scale: f64,
}

/// What `track` saw.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum TrackedPx {
    /// The Chrome window's visible frame, in physical pixels.
    Moved(RectPx),
    /// Minimized or gone: the bar is not to be shown.
    Hidden,
    Same,
}

/// Picks the Chrome window that the daemon's bounds (CDP, in DIP) describe: the candidate whose rectangle, turned
/// into DIP with its own scale, is closest; a minimized window cannot be compared and is taken only when it is the
/// only one. Without bounds: the largest visible one.
pub fn pick_window(candidates: &[Candidate], want_dip: Option<(f64, f64, f64, f64)>) -> Option<isize> {
    let shown: Vec<&Candidate> = candidates.iter().filter(|c| !c.minimized).collect();
    if shown.is_empty() {
        return if candidates.len() == 1 { Some(candidates[0].hwnd) } else { None };
    }
    match want_dip {
        Some((x, y, w, h)) => shown
            .iter()
            .map(|c| {
                let s = if c.scale > 0.0 { c.scale } else { 1.0 };
                let d = (c.rect.x as f64 / s - x).abs() + (c.rect.y as f64 / s - y).abs() + (c.rect.w as f64 / s - w).abs() + (c.rect.h as f64 / s - h).abs();
                (d, c.hwnd)
            })
            .min_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))
            .map(|m| m.1),
        None => shown.iter().max_by_key(|c| c.rect.w as i64 * c.rect.h as i64).map(|c| c.hwnd),
    }
}

/// Like [`pick_window`], but the current owner stays when it matches as well as the best one (within 2 DIP): two
/// windows exactly on top of each other match the same bounds, and the bar must not switch between them (seen: a
/// space's strip moving to the other window under it and back, showing below its own window meanwhile).
pub fn pick_keeping(candidates: &[Candidate], want: Option<(f64, f64, f64, f64)>, current: isize) -> Option<isize> {
    let best = pick_window(candidates, want)?;
    let (Some((x, y, w, h)), Some(cur)) = (want, candidates.iter().find(|c| c.hwnd == current && !c.minimized)) else { return Some(best) };
    let dist = |c: &Candidate| {
        let s = if c.scale > 0.0 { c.scale } else { 1.0 };
        (c.rect.x as f64 / s - x).abs() + (c.rect.y as f64 / s - y).abs() + (c.rect.w as f64 / s - w).abs() + (c.rect.h as f64 / s - h).abs()
    };
    let b = candidates.iter().find(|c| c.hwnd == best)?;
    Some(if dist(cur) <= dist(b) + 2.0 { current } else { best })
}
struct Collect {
    pid: u32,
    out: Vec<Candidate>,
}

extern "system" fn collect(hwnd: Hwnd, lparam: isize) -> i32 {
    // SAFETY: `lparam` is the `Collect` passed to EnumWindows below, alive for the whole call.
    let c = unsafe { &mut *(lparam as *mut Collect) };
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    if pid != c.pid || unsafe { IsWindowVisible(hwnd) } == 0 {
        return 1;
    }
    let mut name = [0u16; 64];
    let n = unsafe { GetClassNameW(hwnd, name.as_mut_ptr(), name.len() as i32) };
    if String::from_utf16_lossy(&name[..n.max(0) as usize]) != CHROME_CLASS {
        return 1;
    }
    let mut r = RawRect::default();
    unsafe { GetWindowRect(hwnd, &mut r) };
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    c.out.push(Candidate {
        hwnd: hwnd as isize,
        rect: RectPx { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top },
        minimized: unsafe { IsIconic(hwnd) } != 0,
        scale: if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 },
    });
    1
}

/// The visible top-level Chrome windows of process `pid`.
pub fn chrome_windows(pid: u32) -> Vec<Candidate> {
    let mut c = Collect { pid, out: Vec::new() };
    unsafe { EnumWindows(collect, &mut c as *mut Collect as isize) };
    c.out
}

/// The window's visible frame (without the invisible resize border), in physical pixels.
pub fn frame(hwnd: isize) -> Option<RectPx> {
    let h = hwnd as Hwnd;
    if unsafe { IsWindow(h) } == 0 {
        return None;
    }
    let mut r = RawRect::default();
    let ok = unsafe { DwmGetWindowAttribute(h, DWMWA_EXTENDED_FRAME_BOUNDS, &mut r as *mut RawRect as *mut c_void, std::mem::size_of::<RawRect>() as u32) } == 0;
    if !ok && unsafe { GetWindowRect(h, &mut r) } == 0 {
        return None;
    }
    Some(RectPx { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top })
}

/// The bar never takes the focus and has no taskbar button.
pub fn make_quiet(bar: isize) {
    let h = bar as Hwnd;
    unsafe {
        let st = GetWindowLongPtrW(h, GWL_STYLE);
        SetWindowLongPtrW(h, GWL_STYLE, (st & !FRAME_STYLES) | WS_POPUP);
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        SetWindowLongPtrW(h, GWL_EXSTYLE, ex | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW);
        SetWindowPos(h, std::ptr::null_mut(), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    }
}

/// Makes `chrome` the owner of `bar` (0 removes the owner).
pub fn set_owner(bar: isize, chrome: isize) {
    unsafe { SetWindowLongPtrW(bar as Hwnd, GWLP_HWNDPARENT, chrome) };
}

/// Moves the bar without activating it or changing the z-order its owner gives it.
pub fn move_to(bar: isize, x: i32, y: i32) {
    unsafe { SetWindowPos(bar as Hwnd, std::ptr::null_mut(), x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER) };
}

/// Keeps a window rectangle (`l, t, r, b`) inside `area`, size unchanged; a window larger than the area is pinned to
/// its top left corner.
pub fn clamp_into(r: (i32, i32, i32, i32), area: (i32, i32, i32, i32)) -> (i32, i32, i32, i32) {
    let (w, h) = (r.2 - r.0, r.3 - r.1);
    let x = r.0.min(area.2 - w).max(area.0);
    let y = r.1.min(area.3 - h).max(area.1);
    (x, y, x + w, y + h)
}

/// The owner Chrome window's content area (below its tab strip and toolbar), in physical pixels.
fn content_area(owner: isize) -> Option<(i32, i32, i32, i32)> {
    let f = frame(owner)?;
    let dpi = unsafe { GetDpiForWindow(owner as Hwnd) };
    let top = (CHROME_TOP_DIP * if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 }).round() as i32;
    Some((f.x, f.y + top.min(f.h), f.x + f.w, f.y + f.h))
}

/// While the person drags the bar (the system's move loop sends WM_MOVING with the proposed rectangle), the
/// rectangle is pressed into the owner Chrome window's content area: the bar never leaves the window during the drag
/// (before: it followed the pointer anywhere and jumped back into the window on release).
extern "system" fn bar_proc(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize, _id: usize, _data: usize) -> isize {
    // No title bar, ever. When the bar or strip is activated (a click, the start of a drag), the default handling of
    // these messages paints an old-style caption, a pale box with "BrowserTwin" in it, onto the window's surface under the
    // web content: the person saw a square behind the bar each time they clicked or dragged it. The window has no
    // non-client area to paint; activation itself still goes through (WM_NCACTIVATE with lParam -1 = do not repaint).
    match msg {
        WM_NCACTIVATE => return unsafe { DefSubclassProc(hwnd, msg, wparam, -1) },
        WM_NCPAINT | WM_NCUAHDRAWCAPTION | WM_NCUAHDRAWFRAME => return 0,
        _ => {}
    }
    if msg == WM_MOVING && lparam != 0 {
        let owner = unsafe { GetWindow(hwnd, GW_OWNER) } as isize;
        if owner != 0 {
            if let Some(area) = content_area(owner) {
                // SAFETY: for WM_MOVING, lParam points to the RECT of the proposed window position (screen coordinates).
                let r = unsafe { &mut *(lparam as *mut RawRect) };
                // canvas: what is pressed inside is the shown part (the window region), not
                // the whole canvas window, which is taller than most windows and would push the bar off its place
                let mut part = RawRect::default();
                let shown = if unsafe { GetWindowRgnBox(hwnd, &mut part) } >= 2 {
                    (r.left + part.left, r.top + part.top, r.left + part.right, r.top + part.bottom)
                } else {
                    (r.left, r.top, r.right, r.bottom)
                };
                let (l, t, _, _) = clamp_into(shown, area);
                let (dx, dy) = (l - shown.0, t - shown.1);
                r.left += dx;
                r.top += dy;
                r.right += dx;
                r.bottom += dy;
                return 1;
            }
        }
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

/// Installs the drag limit (must run on the thread that created the window: the app's main thread).
pub fn limit_drag(bar: isize) -> bool {
    unsafe { SetWindowSubclass(bar as Hwnd, bar_proc, SUBCLASS_ID, 0) != 0 }
}
// ---------------------------------------------------------------- OS window events (no wait for the next tick)

/// Chrome processes with an attached bar: their window events wake the tracking thread.
static WATCHED: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());
/// Chrome windows the person is moving or resizing right now (between MOVESIZESTART and MOVESIZEEND).
static MOVING: std::sync::Mutex<Vec<isize>> = std::sync::Mutex::new(Vec::new());
static HOOK: std::sync::Once = std::sync::Once::new();

const EVENT_SYSTEM_FOREGROUND: u32 = 0x0003;
const EVENT_SYSTEM_MOVESIZESTART: u32 = 0x000A;
const EVENT_SYSTEM_MOVESIZEEND: u32 = 0x000B;
const EVENT_SYSTEM_MINIMIZESTART: u32 = 0x0016;
const EVENT_SYSTEM_MINIMIZEEND: u32 = 0x0017;
const EVENT_OBJECT_DESTROY: u32 = 0x8001;
const EVENT_OBJECT_REORDER: u32 = 0x8004;
const EVENT_OBJECT_LOCATIONCHANGE: u32 = 0x800B;
const WINEVENT_OUTOFCONTEXT: u32 = 0x0000;
const WINEVENT_SKIPOWNPROCESS: u32 = 0x0002;

fn watched(hwnd: Hwnd) -> bool {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    WATCHED.lock().map(|v| v.contains(&pid)).unwrap_or(false)
}

extern "system" fn on_event(_hook: isize, event: u32, hwnd: Hwnd, id_object: i32, id_child: i32, _thread: u32, _time: u32) {
    match event {
        // anything that can change which window is on top: always worth a look
        EVENT_SYSTEM_FOREGROUND | EVENT_OBJECT_REORDER => super::nudge(),
        EVENT_SYSTEM_MOVESIZESTART | EVENT_SYSTEM_MOVESIZEEND => {
            if !hwnd.is_null() && watched(hwnd) {
                if let Ok(mut m) = MOVING.lock() {
                    m.retain(|h| *h != hwnd as isize);
                    if event == EVENT_SYSTEM_MOVESIZESTART {
                        m.push(hwnd as isize);
                    }
                }
                super::nudge();
            }
        }
        // the window itself (not a caret, a cursor or a child object) of a watched Chrome
        _ => {
            if id_object == 0 && id_child == 0 && !hwnd.is_null() && watched(hwnd) {
                super::nudge();
            }
        }
    }
}

/// Starts the event hook once: a thread of its own with a message loop (out-of-context hooks are called there).
/// Our own process's events are skipped (the bar's own moves must not wake the tracker again).
fn start_hook() {
    HOOK.call_once(|| {
        std::thread::spawn(|| unsafe {
            let flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
            SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, 0, on_event, 0, 0, flags);
            SetWinEventHook(EVENT_SYSTEM_MOVESIZESTART, EVENT_SYSTEM_MOVESIZEEND, 0, on_event, 0, 0, flags);
            SetWinEventHook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, 0, on_event, 0, 0, flags);
            SetWinEventHook(EVENT_OBJECT_DESTROY, EVENT_OBJECT_REORDER, 0, on_event, 0, 0, flags); // destroy, show, hide, reorder
            SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, 0, on_event, 0, 0, flags);
            let mut msg: Msg = std::mem::zeroed();
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        });
    });
}

fn watch(pid: u32) {
    if let Ok(mut v) = WATCHED.lock() {
        if !v.contains(&pid) {
            v.push(pid);
        }
    }
    start_hook();
}

fn is_moving(chrome: isize) -> bool {
    MOVING.lock().map(|m| m.contains(&chrome)).unwrap_or(false)
}

/// The window the bar has to be right below to sit directly above `owner` (see `keep_above_owner`): `None` when the bar
/// is already in place, `Some(null)` for the top of the z-order.
fn insert_after(bar: isize, owner: isize) -> Option<Hwnd> {
    let (b, o) = (bar as Hwnd, owner as Hwnd);
    unsafe {
        let mut w = GetWindow(o, GW_HWNDPREV);
        let mut guard = 0;
        while !w.is_null() && guard < 16 {
            if w == b {
                return None;
            }
            if GetWindow(w, GW_OWNER) != o {
                break;
            }
            w = GetWindow(w, GW_HWNDPREV);
            guard += 1;
        }
        Some(w)
    }
}
/// The bar's attachment to one Chrome window.
#[derive(Default)]
pub struct WinAttach {
    chrome: isize,
    last: Option<RectPx>,
    /// The Chrome window was out of sight at the last look (minimized, closed).
    hidden: bool,
    /// The Chrome process and the bounds (DIP) the daemon last reported for this space's window: the owner is checked
    /// against them on every look, because several spaces' windows of one Chrome can be anywhere, also on top of each
    /// other, and an owner picked at one moment can be another space's window a moment later.
    pid: u32,
    want: Option<(f64, f64, f64, f64)>,
    /// When the owner was last checked against `want`.
    repicked: Option<std::time::Instant>,
    /// Another window that matches `want` better, and since when (see `SWITCH_AFTER_MS`).
    pending: Option<(isize, std::time::Instant)>,
    /// The person is moving or resizing the owner (MoveStart was reported, MoveEnd not yet).
    moving: bool,
    /// The window region last set (canvas mode, physical px): set again only when it changes.
    part: Option<Vec<(i32, i32, i32, i32)>>,
}

impl WinAttach {
    pub fn new() -> Self {
        Self::default()
    }

    /// The Chrome window the bar is attached to (0: none).
    pub fn chrome(&self) -> isize {
        self.chrome
    }

    /// Finds the Chrome window of `pid` that `bounds_dip` describes and attaches the bar to it.
    pub fn attach_hwnd(&mut self, bar: isize, pid: u32, bounds_dip: Option<(f64, f64, f64, f64)>) -> Result<(), String> {
        let chrome = pick_window(&chrome_windows(pid), bounds_dip).ok_or_else(|| format!("no Chrome window of process {pid} matches"))?;
        make_quiet(bar);
        set_owner(bar, chrome);
        self.chrome = chrome;
        self.last = None;
        Ok(())
    }

    /// Where the Chrome window is now. The caller (every 100-250 ms) places the bar from the frame it gets.
    pub fn track_hwnd(&mut self) -> TrackedPx {
        if self.chrome == 0 || unsafe { IsWindow(self.chrome as Hwnd) } == 0 || unsafe { IsWindowVisible(self.chrome as Hwnd) } == 0 || unsafe { IsIconic(self.chrome as Hwnd) } != 0 {
            let was = self.last.take();
            return if was.is_some() || self.chrome == 0 { TrackedPx::Hidden } else { TrackedPx::Same };
        }
        match frame(self.chrome) {
            Some(f) if self.last != Some(f) => {
                self.last = Some(f);
                TrackedPx::Moved(f)
            }
            Some(_) => TrackedPx::Same,
            None => TrackedPx::Hidden,
        }
    }

    pub fn detach_hwnd(&mut self, bar: isize) {
        set_owner(bar, 0);
        self.chrome = 0;
        self.last = None;
    }
}

/// What `track_dip` saw, in DIP (the unit of the bounds the daemon reports).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum TrackedDip {
    Same,
    Moved((f64, f64, f64, f64)),
    Hidden,
    Shown((f64, f64, f64, f64)),
}

impl WinAttach {
    /// The Chrome window's rectangle as Chrome itself reports it over CDP (`GetWindowRect`, which includes the
    /// invisible resize border), in DIP with that window's scale; and whether it went out of sight or came back.
    pub fn track_dip(&mut self) -> TrackedDip {
        let h = self.chrome as Hwnd;
        if self.chrome == 0 || unsafe { IsWindow(h) } == 0 || unsafe { IsWindowVisible(h) } == 0 || unsafe { IsIconic(h) } != 0 {
            let was_shown = !self.hidden;
            self.hidden = true;
            self.last = None;
            return if was_shown { TrackedDip::Hidden } else { TrackedDip::Same };
        }
        let mut r = RawRect::default();
        if unsafe { GetWindowRect(h, &mut r) } == 0 {
            return TrackedDip::Same;
        }
        let px = RectPx { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top };
        let dpi = unsafe { GetDpiForWindow(h) };
        let s = if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 };
        let dip = (px.x as f64 / s, px.y as f64 / s, px.w as f64 / s, px.h as f64 / s);
        if self.hidden {
            self.hidden = false;
            self.last = Some(px);
            return TrackedDip::Shown(dip);
        }
        if self.last == Some(px) {
            return TrackedDip::Same;
        }
        self.last = Some(px);
        TrackedDip::Moved(dip)
    }
}

/// Bars whose message box is open (the person types into the bar): they may take the keyboard, so they are neither
/// made non-activating again nor give the foreground back to Chrome (see `keep_quiet`).
static INPUT: std::sync::Mutex<Vec<isize>> = std::sync::Mutex::new(Vec::new());

/// The message box of `bar` opened (`on`) or closed. Opening lets the window be activated; closing makes it quiet again.
pub fn set_input_mode(bar: isize, on: bool) {
    if let Ok(mut v) = INPUT.lock() {
        v.retain(|h| *h != bar);
        if on {
            v.push(bar);
        }
    }
    let h = bar as Hwnd;
    unsafe {
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        let next = if on { ex & !WS_EX_NOACTIVATE } else { ex | WS_EX_NOACTIVATE };
        if next != ex {
            SetWindowLongPtrW(h, GWL_EXSTYLE, next);
        }
    }
}

fn in_input_mode(bar: isize) -> bool {
    INPUT.lock().map(|v| v.contains(&bar)).unwrap_or(false)
}
impl WinAttach {
    /// Two things that do not stay as `attach` left them:
    /// - the window toolkit rewrites the extended style (the tool-window bit was gone after the first show);
    /// - when Windows restores or activates the owner, it can hand the activation to the owned bar, which then holds
    ///   the keyboard although it never takes it on a press (seen when a minimized Space window came back: the bar was
    ///   the foreground window). The bar gives it to its Chrome window at once.
    pub fn keep_quiet(&self, bar: isize) {
        let h = bar as Hwnd;
        let typing = in_input_mode(bar);
        unsafe {
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            let quiet = if typing { WS_EX_TOOLWINDOW } else { WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW };
            if ex & quiet != quiet {
                SetWindowLongPtrW(h, GWL_EXSTYLE, ex | quiet);
            }
            // The toolkit keeps caption, system menu and sizing border on an undecorated window (it only hides them by its
            // non-client sizing). A window picture (PrintWindow) and some redraws then show a title bar with an X on the
            // activity strip. Taken off for good.
            let st = GetWindowLongPtrW(h, GWL_STYLE);
            if st & FRAME_STYLES != 0 {
                SetWindowLongPtrW(h, GWL_STYLE, (st & !FRAME_STYLES) | WS_POPUP);
                SetWindowPos(h, std::ptr::null_mut(), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
            }
            if !typing && self.chrome != 0 && GetForegroundWindow() == h {
                SetForegroundWindow(self.chrome as Hwnd);
            }
        }
    }
}
/// Keeps `bar` directly above its owner in the z-order: between the owner and the first window above it that is not one
/// of the owner's own (bar or strip). Windows keeps owned windows above their owner when the owner is activated, but
/// not when windows are restacked without activation (seen: one space's Chrome window brought over another's left
/// the other space's bar showing on top of it; a person's own window over a space window had that space's bar on it).
/// Returns whether the bar was moved.
pub fn keep_above_owner(bar: isize, owner: isize) -> bool {
    if owner == 0 {
        return false;
    }
    match insert_after(bar, owner) {
        None => false,
        Some(after) => {
            unsafe { SetWindowPos(bar as Hwnd, after, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS) };
            true
        }
    }
}
impl super::Attach for WinAttach {
    fn attach(&mut self, bar: &tauri::WebviewWindow, chrome: &super::ChromeWindowRef) -> Result<(), String> {
        let debug = std::env::var("WWT_MENUBAR_DEBUG").as_deref() == Ok("1");
        if debug {
            eprintln!("bar attach (windows): called for pid {} bounds {:?}", chrome.pid, chrome.bounds);
        }
        let hwnd = match bar.hwnd() {
            Ok(h) => h.0 as isize,
            Err(e) => {
                if debug {
                    eprintln!("bar attach (windows): no window handle: {e}");
                }
                return Err(e.to_string());
            }
        };
        let b = chrome.bounds;
        let want = if chrome.state == super::WindowState::Minimized { None } else { Some((b.x, b.y, b.w, b.h)) };
        self.hidden = chrome.state == super::WindowState::Minimized;
        self.pid = chrome.pid;
        self.want = want;
        watch(chrome.pid);
        let r = self.attach_hwnd(hwnd, chrome.pid, want);
        let _ = bar.run_on_main_thread(move || {
            let _ = limit_drag(hwnd);
        });
        if std::env::var("WWT_MENUBAR_DEBUG").as_deref() == Ok("1") {
            eprintln!("bar attach (windows): pid {} bounds {:?} state {:?} candidates {:?} -> {:?} chrome hwnd {}", chrome.pid, want, chrome.state, chrome_windows(chrome.pid).iter().map(|c| (c.hwnd, c.rect, c.minimized)).collect::<Vec<_>>(), r, self.chrome);
        }
        r
    }

    fn track(&mut self, bar: &tauri::WebviewWindow) -> super::Tracked {
        if let Ok(h) = bar.hwnd() {
            let h = h.0 as isize;
            // still on the window the daemon's bounds describe? (see want)
            // (not while the owner is minimized: a minimized window cannot be compared, and the bar would move to another
            // space's window, then not come back on restore)
            let owner_minimized = self.chrome != 0 && unsafe { IsWindow(self.chrome as Hwnd) } != 0 && unsafe { IsIconic(self.chrome as Hwnd) } != 0;
            // (at most every 500 ms: listing all windows is the costly part, and events come in bursts while a window moves;
            // a switch waits SWITCH_AFTER_MS anyway, and new bounds from the daemon re-attach at once)
            let due = self.repicked.map_or(true, |t| t.elapsed() >= std::time::Duration::from_millis(500));
            if due && self.want.is_some() && self.pid != 0 && !owner_minimized {
                self.repicked = Some(std::time::Instant::now());
                if let Some(pick) = pick_keeping(&chrome_windows(self.pid), self.want, self.chrome) {
                    // The daemon's bounds trail a moved window by up to ~0.5 s; meanwhile another window (another space's,
                    // the person's) can be closer to them. So a different window is taken only when it has stayed the best
                    // match for longer than that (seen: a bar briefly on the person's own window after its window moved).
                    if pick == self.chrome {
                        self.pending = None;
                    } else {
                        match self.pending {
                            Some((p, since)) if p == pick && since.elapsed() >= std::time::Duration::from_millis(SWITCH_AFTER_MS) => {
                                self.pending = None;
                                if std::env::var("WWT_MENUBAR_DEBUG").as_deref() == Ok("1") {
                                    eprintln!("bar owner switch (windows): {} -> {} for bounds {:?}", self.chrome, pick, self.want);
                                }
                                set_owner(h, pick);
                                self.chrome = pick;
                                self.last = None;
                                // (`hidden` stays: a bar hidden with its old window comes back as Shown on the new one)
                            }
                            Some((p, _)) if p == pick => {}
                            _ => self.pending = Some((pick, std::time::Instant::now())),
                        }
                    }
                }
            }
            self.keep_quiet(h);
            if self.chrome != 0 && unsafe { IsIconic(self.chrome as Hwnd) } == 0 {
                keep_above_owner(h, self.chrome);
            }
        }        let rect = |(x, y, w, h): (f64, f64, f64, f64)| super::Rect { x, y, w, h };
        // the person drags or resizes the window (EVENT_SYSTEM_MOVESIZESTART .. END): MoveStart once (the bar and strip
        // hide), Moving meanwhile, MoveEnd where it stopped (placed there, fades in); minimize stays Hidden / Shown
        if self.chrome != 0 && is_moving(self.chrome) {
            if !self.moving {
                self.moving = true;
                return super::Tracked::MoveStart;
            }
            return super::Tracked::Moving;
        }
        if self.moving {
            self.moving = false;
            self.last = None;
            if let TrackedDip::Moved(r) | TrackedDip::Shown(r) = self.track_dip() {
                self.want = Some(r);
                return super::Tracked::MoveEnd(rect(r));
            }
        }        match self.track_dip() {
            TrackedDip::Same => super::Tracked::Same,
            // the window the bar is on moved: what to look for from now on is where it is (the daemon's bounds trail a
            // move by up to seconds; compared against them, another window that opened at the old place looked better
            // and the bar went over to it, e.g. to the person's own new window)
            TrackedDip::Moved(r) => {
                self.want = Some(r);
                super::Tracked::Moved(rect(r))
            }
            TrackedDip::Shown(r) => {
                self.want = Some(r);
                super::Tracked::Shown(rect(r))
            }
            TrackedDip::Hidden => {
                // an owned window is hidden with its owner by Windows; hidden here as well for a closed Chrome window
                let _ = bar.hide();
                super::Tracked::Hidden
            }
        }
    }

    fn place_at(&mut self, bar: &tauri::WebviewWindow, x: f64, y: f64, size: Option<(f64, f64)>) -> bool {
        let (Ok(h), Ok(scale)) = (bar.hwnd(), bar.scale_factor()) else { return false };
        let h = h.0 as isize;
        let (px, py) = ((x * scale).round() as i32, (y * scale).round() as i32);
        let after = if self.chrome != 0 { insert_after(h, self.chrome) } else { None };
        let mut now = RawRect::default();
        let have = unsafe { GetWindowRect(h as Hwnd, &mut now) } != 0;
        // the outer size for the inner (web view) size asked for: the bar has no frame, but measured, not assumed
        let outer = size.map(|(w, hh)| {
            let mut client = RawRect::default();
            let (fw, fh) = if have && unsafe { GetClientRect(h as Hwnd, &mut client) } != 0 {
                ((now.right - now.left) - (client.right - client.left), (now.bottom - now.top) - (client.bottom - client.top))
            } else {
                (0, 0)
            };
            ((w * scale).round() as i32 + fw.max(0), (hh * scale).round() as i32 + fh.max(0))
        });
        let same_size = outer.map_or(true, |(w, hh)| have && now.right - now.left == w && now.bottom - now.top == hh);
        // already there and in order: nothing to do (a moving window sends many events with the same result)
        if after.is_none() && have && now.left == px && now.top == py && same_size {
            return true;
        }
        // posted: the window's own thread runs it as one change (done synchronously from this thread, a resize showed one
        // in-between rect, moved but not yet grown: bartests 'open' with WWT_BAR_CANVAS=0)
        let mut flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS;
        if outer.is_none() || same_size {
            flags |= SWP_NOSIZE;
        }
        if after.is_none() {
            flags |= SWP_NOZORDER;
        }
        let (w, hh) = outer.unwrap_or((0, 0));
        // position, size and order in one call: no frame where the bar is at the new place but under another window, nor
        // one where the window has its new size but not yet its new place (the row would jump while the card opens)
        unsafe { SetWindowPos(h as Hwnd, after.unwrap_or(std::ptr::null_mut()), px, py, w, hh, flags) != 0 }
    }
    fn canvas(&self) -> bool {
        // WWT_BAR_CANVAS=0: sized to what it shows, as before (comparisons)
        std::env::var("WWT_BAR_CANVAS").map_or(true, |v| v != "0")
    }
    fn show_part(&mut self, bar: &tauri::WebviewWindow, part: super::place::Rect, pieces: &[super::place::Rect]) {
        let (Ok(h), Ok(scale)) = (bar.hwnd(), bar.scale_factor()) else { return };
        let px = |v: f64| (v * scale).round() as i32;
        let (l, t, r, b) = (px(part.x), px(part.y), px(part.x + part.w), px(part.y + part.h));
        // the vanishing chat: only its pieces (each cut to the part); a click between them reaches the page
        let rects: Vec<(i32, i32, i32, i32)> = if pieces.is_empty() {
            vec![(l, t, r.max(l), b.max(t))]
        } else {
            pieces
                .iter()
                .map(|p| (px(p.x).max(l), px(p.y).max(t), px(p.x + p.w).min(r), px(p.y + p.h).min(b)))
                .filter(|(a, c, d, e)| d > a && e > c)
                .collect()
        };
        if self.part.as_ref() == Some(&rects) {
            return;
        }
        self.part = Some(rects.clone());
        // the system owns the region after this call; outside it the window is not there (not drawn, no clicks)
        unsafe {
            let rgn = CreateRectRgn(0, 0, 0, 0);
            if rgn.is_null() {
                return;
            }
            for (a, c, d, e) in &rects {
                let one = CreateRectRgn(*a, *c, *d, *e);
                if !one.is_null() {
                    CombineRgn(rgn, rgn, one, RGN_OR);
                    DeleteObject(one);
                }
            }
            SetWindowRgn(h.0 as Hwnd, rgn, 1);
        }
    }
    fn inset(&self) -> (f64, f64, f64, f64) {
        if self.chrome == 0 {
            return (0.0, 0.0, 0.0, 0.0);
        }
        let h = self.chrome as Hwnd;
        let mut r = RawRect::default();
        if unsafe { GetWindowRect(h, &mut r) } == 0 {
            return (0.0, 0.0, 0.0, 0.0);
        }
        let Some(f) = frame(self.chrome) else { return (0.0, 0.0, 0.0, 0.0) };
        let dpi = unsafe { GetDpiForWindow(h) };
        let s = if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 };
        let side = |v: i32| (v.max(0) as f64) / s;
        (side(f.x - r.left), side(f.y - r.top), side(r.right - (f.x + f.w)), side(r.bottom - (f.y + f.h)))
    }
    fn reattach(&mut self, bar: &tauri::WebviewWindow, chrome: &super::ChromeWindowRef) {
        if chrome.state == super::WindowState::Minimized || (self.chrome != 0 && unsafe { IsWindow(self.chrome as Hwnd) } != 0 && unsafe { IsIconic(self.chrome as Hwnd) } != 0) {
            return;
        }
        let b = chrome.bounds;
        self.pid = chrome.pid;
        self.want = Some((b.x, b.y, b.w, b.h));
        self.pending = None;
        let Some(pick) = pick_keeping(&chrome_windows(chrome.pid), self.want, self.chrome) else { return };
        if pick == self.chrome {
            return;
        }
        if std::env::var("WWT_MENUBAR_DEBUG").as_deref() == Ok("1") {
            eprintln!("bar reattach (windows): {} -> {} for bounds {:?}; candidates {:?}", self.chrome, pick, self.want, chrome_windows(chrome.pid).iter().map(|c| (c.hwnd, c.rect)).collect::<Vec<_>>());
        }
        if let Ok(h) = bar.hwnd() {
            set_owner(h.0 as isize, pick);
            self.chrome = pick;
            self.last = None;
            // `hidden` stays: when the old window went away (merged, closed) the bar was hidden with it, and the next look
            // reports Shown on the new window so the manager shows it again (resetting it here left the bar hidden for good)
        }
    }
    fn detach(&mut self, bar: &tauri::WebviewWindow) {
        if let Ok(h) = bar.hwnd() {
            self.detach_hwnd(h.0 as isize);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    fn c(hwnd: isize, x: i32, y: i32, w: i32, h: i32, minimized: bool, scale: f64) -> Candidate {
        Candidate { hwnd, rect: RectPx { x, y, w, h }, minimized, scale }
    }

    #[test]
    fn picks_the_window_the_bounds_describe() {
        let all = [c(1, 16, 16, 1440, 908, false, 1.0), c(2, 300, 120, 1100, 800, false, 1.0)];
        assert_eq!(pick_window(&all, Some((300.0, 120.0, 1100.0, 800.0))), Some(2));
        assert_eq!(pick_window(&all, Some((18.0, 16.0, 1440.0, 900.0))), Some(1));
    }

    #[test]
    fn bounds_are_dip_and_windows_are_pixels() {
        // at 150 % a 1100x800 DIP window is 1650x1200 px
        let all = [c(1, 450, 180, 1650, 1200, false, 1.5), c(2, 300, 120, 1700, 1250, false, 1.0)];
        assert_eq!(pick_window(&all, Some((300.0, 120.0, 1100.0, 800.0))), Some(1));
    }

    #[test]
    fn minimized_windows_are_taken_only_when_alone() {
        assert_eq!(pick_window(&[c(7, -32000, -32000, 160, 28, true, 1.0)], Some((0.0, 0.0, 800.0, 600.0))), Some(7));
        let two = [c(7, -32000, -32000, 160, 28, true, 1.0), c(8, -32000, -32000, 160, 28, true, 1.0)];
        assert_eq!(pick_window(&two, None), None);
        let mixed = [c(7, -32000, -32000, 160, 28, true, 1.0), c(9, 10, 10, 900, 700, false, 1.0)];
        assert_eq!(pick_window(&mixed, Some((0.0, 0.0, 100.0, 100.0))), Some(9));
    }

    #[test]
    fn without_bounds_the_largest_shown_window() {
        let all = [c(1, 0, 0, 800, 600, false, 1.0), c(2, 0, 0, 1440, 908, false, 1.0)];
        assert_eq!(pick_window(&all, None), Some(2));
        assert_eq!(pick_window(&[], None), None);
    }

    #[test]
    fn a_dragged_bar_stays_inside_the_window_content() {
        let area = (100, 188, 1540, 1008); // a 1440x908 window at 100,100 with an 88 px toolbar
        assert_eq!(clamp_into((500, 600, 880, 652), area), (500, 600, 880, 652), "inside: unchanged");
        assert_eq!(clamp_into((1400, 990, 1780, 1042), area), (1160, 956, 1540, 1008), "past the right and bottom edges");
        assert_eq!(clamp_into((-50, 20, 330, 72), area), (100, 188, 480, 240), "past the left edge and over the toolbar");
        assert_eq!(clamp_into((0, 0, 2000, 52), area), (100, 188, 2100, 240), "wider than the window: pinned left");
    }

    #[test]
    fn two_windows_on_top_of_each_other_keep_their_bars() {
        let all = [c(1, 80, 40, 1100, 800, false, 1.0), c(2, 80, 40, 1100, 800, false, 1.0)];
        let want = Some((80.0, 40.0, 1100.0, 800.0));
        assert_eq!(pick_keeping(&all, want, 2), Some(2), "the current owner stays on a tie");
        assert_eq!(pick_keeping(&all, want, 1), Some(1));
        let moved = [c(1, 80, 40, 1100, 800, false, 1.0), c(2, 400, 200, 1100, 800, false, 1.0)];
        assert_eq!(pick_keeping(&moved, want, 2), Some(1), "a clearly better window still wins");
    }

    #[test]
    fn input_mode_is_per_bar() {
        assert!(!in_input_mode(1234));
        if let Ok(mut v) = INPUT.lock() {
            v.push(1234);
        }
        assert!(in_input_mode(1234));
        assert!(!in_input_mode(5678));
        if let Ok(mut v) = INPUT.lock() {
            v.retain(|h| *h != 1234);
        }
        assert!(!in_input_mode(1234));
    }

    #[test]
    fn nothing_attached_tracks_as_hidden() {
        let mut a = WinAttach::new();
        assert_eq!(a.track_hwnd(), TrackedPx::Hidden);
        assert_eq!(a.chrome(), 0);
    }
}
