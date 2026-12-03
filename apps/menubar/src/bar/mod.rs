//! Floating bar window: a small window of this app that sits over the Chrome window of a task
//! space, above the input shield, always clickable and never taking the focus.
//!
//! - [`place`]: where the bar goes (shared).
//! - [`Attach`]: keeping the bar over its Chrome window (per OS: `attach_mac` here, `attach_win` on Windows).

pub mod chat;
pub mod manager;
pub mod place;
#[cfg(target_os = "macos")]
pub mod attach_mac;
#[cfg(windows)]
pub mod attach_win;

use serde::Deserialize;

pub use place::Rect;

/// Chrome's window state (`Browser.getWindowForTarget`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WindowState {
    Normal,
    Minimized,
    Maximized,
    Fullscreen,
}

/// The Chrome window a bar belongs to, as the daemon reports it (`HostSpace.window`, `window.changed`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ChromeWindowRef {
    /// Chrome's browser process (owner of its top-level windows on both OSes).
    pub pid: u32,
    /// CDP screen bounds (logical / DIP): the coordinates the bar window is placed in (Tauri logical units are the
    /// same space).
    pub bounds: Rect,
    /// The same window in the OS window list's coordinates (macOS CGWindowList, which can differ from logical by a
    /// scale and an offset: see [`screen_bounds`]); used only to find the window. Elsewhere equal to `bounds`.
    /// `None`: not known now (no window of that Chrome on screen to fit against, e.g. minimized): keep the last.
    pub screen: Option<Rect>,
    pub state: WindowState,
}

/// What [`Attach::track`] found.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Tracked {
    /// Nothing changed.
    Same,
    /// The Chrome window is now at these bounds (logical); the caller re-places the bar.
    Moved(Rect),
    /// The Chrome window is not visible (minimized, closed, other desktop): the bar is hidden.
    Hidden,
    /// Visible again after [`Tracked::Hidden`].
    Shown(Rect),
    /// The person started moving or resizing the Chrome window (macOS: bounds changing again and again; Windows:
    /// EVENT_SYSTEM_MOVESIZESTART). The bar and strip hide until [`Tracked::MoveEnd`] (not until a plain `Shown`).
    MoveStart,
    /// Still moving: nothing to do.
    Moving,
    /// The move or resize stopped at these bounds (logical; Windows: EVENT_SYSTEM_MOVESIZEEND): the bar is placed, shown
    /// and fades in (about 100 ms).
    MoveEnd(Rect),
    /// Another window had come between the bar and its Chrome window; the attacher has already put the bar back right
    /// above its window, without it showing over the other window meanwhile (macOS: ordered out and back in, in one
    /// main-thread step). For the log and the fast pace only.
    Covered,
}

impl Tracked {
    /// Anything but [`Tracked::Same`]: the tracking loop checks fast for a while (see `manager::FAST_MS`).
    pub fn busy(&self) -> bool {
        !matches!(self, Tracked::Same)
    }
}

/// Keeps a bar window over its Chrome window. The app calls `attach` once, then `track` — every 16 ms for a second after
/// anything changed, every 33 ms when quiet, and at once (at most once a frame) when an OS event calls [`nudge`] — and
/// `detach` when the space goes away. None of these may activate the bar or take the focus from Chrome.
pub trait Attach {
    /// Puts the bar right above the Chrome window in z-order (not above every app) and makes it non-activating.
    fn attach(&mut self, bar: &tauri::WebviewWindow, chrome: &ChromeWindowRef) -> Result<(), String>;
    /// Follows moves, z-order changes and minimize of the Chrome window.
    fn track(&mut self, bar: &tauri::WebviewWindow) -> Tracked;
    /// Lets the bar go (it is about to close).
    fn detach(&mut self, bar: &tauri::WebviewWindow);
    /// The daemon reports new bounds for the Chrome window: make sure the bar is on the window those bounds describe
    /// (it may have been attached to another space's window of the same Chrome). Default: nothing.
    fn reattach(&mut self, _bar: &tauri::WebviewWindow, _chrome: &ChromeWindowRef) {}
    /// How far the visible window lies inside the bounds the daemon reports (left, top, right, bottom; logical). Windows:
    /// Chrome's bounds include the invisible resize border (7 px each side at 100 %), so a bar placed against them could
    /// end up a few pixels outside the window you see. Default: none.
    fn inset(&self) -> (f64, f64, f64, f64) {
        (0.0, 0.0, 0.0, 0.0)
    }
    /// Moves the bar to (x, y) (logical), sizes it to `size` (logical, when given) and puts it in its place in the
    /// z-order in one step, without activating it: a card opening upwards moves the window's top and grows it at once,
    /// so the bar row at its bottom never shows anywhere else. `false`: not done here, the caller sizes and moves the
    /// window itself. Default: not done.
    fn place_at(&mut self, _bar: &tauri::WebviewWindow, _x: f64, _y: f64, _size: Option<(f64, f64)>) -> bool {
        false
    }
    /// The bar window keeps one fixed size (a transparent canvas, [`CANVAS`]) and shows only the part the screen draws
    /// ([`Attach::show_part`]), so it never resizes while visible. Windows: a WebView2 window
    /// that grows upwards shows its last frame at its new top left for a frame, so the bar row jumped up and back each
    /// time the card opened or closed, whatever order size and place were set in. Default: no (the window is sized to
    /// what it shows, macOS).
    fn canvas(&self) -> bool {
        false
    }
    /// Canvas mode: only this part of the window (logical, from its top left) is shown and takes clicks; the rest is not
    /// there at all (Windows: the window region). `pieces` (the vanishing chat): when not empty, only these pieces
    /// of the part are there (the bar row, each line's band, the request card), so a click between them reaches the
    /// page. Default: nothing.
    fn show_part(&mut self, _bar: &tauri::WebviewWindow, _part: place::Rect, _pieces: &[place::Rect]) {}
    /// Sized to what it shows (macOS): the window takes clicks only on these pieces (logical, from its top left) and
    /// lets the rest through to the page under it; `None`: everywhere, as before. Default: nothing.
    fn pass_through(&mut self, _bar: &tauri::WebviewWindow, _pieces: Option<&[place::Rect]>) {}
    /// Shows the bar (after Hidden / MoveEnd). Default: Tauri's show. macOS orders it in right above its window instead,
    /// so it never flashes over other windows first.
    fn show(&mut self, bar: &tauri::WebviewWindow) {
        let _ = bar.show();
    }
}

/// Wakes the tracking thread at once (an OS event said a Chrome window moved, changed order or was hidden) instead of
/// waiting for its next tick. Many nudges before it runs count as one.
pub fn nudge() {
    let (m, c) = &NUDGE;
    if let Ok(mut n) = m.lock() {
        *n = true;
        c.notify_one();
    }
}

/// Waits for a [`nudge`] or `timeout`, whichever comes first. Runs at most once a frame: a window being dragged sends
/// many events, and one look per frame is all the screen can show. Windows: 16 ms (the event hook fires for every
/// move, so a 60 Hz cap saves CPU); macOS: 8 ms (no move events there; 16 ms made same-Chrome restacking p95 265-478 ms).
pub fn wait_nudge(timeout: std::time::Duration) {
    static LAST: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
    #[cfg(windows)]
    const FRAME: std::time::Duration = std::time::Duration::from_millis(16);
    #[cfg(not(windows))]
    const FRAME: std::time::Duration = std::time::Duration::from_millis(8);
    let (m, c) = &NUDGE;
    if let Ok(n) = m.lock() {
        if let Ok((mut n, _)) = c.wait_timeout_while(n, timeout, |n| !*n) {
            *n = false;
        }
    }
    if let Ok(mut last) = LAST.lock() {
        if let Some(t) = *last {
            let gone = t.elapsed();
            if gone < FRAME {
                std::thread::sleep(FRAME - gone);
            }
        }
        *last = Some(std::time::Instant::now());
    }
}

static NUDGE: (std::sync::Mutex<bool>, std::sync::Condvar) = (std::sync::Mutex::new(false), std::sync::Condvar::new());

/// Daemon (CDP) window bounds → the OS window list's coordinates, for every window of one Chrome (`pid`). macOS:
/// fitted against the window list ([`attach_mac::Fit`]); elsewhere they are the same. Only for finding windows: bars are
/// placed in the daemon's (logical) coordinates.
pub fn screen_bounds(pid: u32, daemon: &[Rect]) -> Vec<Option<Rect>> {
    #[cfg(target_os = "macos")]
    {
        match attach_mac::fit_for(pid, daemon) {
            Some(f) => daemon.iter().map(|r| Some(f.apply(*r))).collect(),
            None => vec![None; daemon.len()],
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pid;
        daemon.iter().map(|r| Some(*r)).collect()
    }
}

/// The bar window's size in canvas mode ([`Attach::canvas`]; logical): wide enough for the widest bar (460 px) and its
/// margin, with room for the card above the bar row (`up`, the row's top is there) and as much below it.
///
/// The open card is up to 70 % of the Chrome window tall, so the canvas follows the monitor
/// the Chrome window is on ([`canvas_for`]): it is chosen once per monitor height and stays while the bar shows, so
/// opening, closing and resizing the card never resize the window. A new one is set only while nothing of the
/// window is shown (`manager.rs` `place_bar`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Canvas {
    pub w: f64,
    pub up: f64,
    pub h: f64,
}
/// The smallest canvas (the first, fixed size): also the one a bar starts with when the monitor is not known.
pub const CANVAS: Canvas = Canvas { w: 480.0, up: 380.0, h: 380.0 + CANVAS_ROW + 380.0 };
/// Room in the canvas for the bar row (the bar, its margin, a two-line name).
const CANVAS_ROW: f64 = 100.0;

/// The canvas for a monitor whose work area is `work_h` tall (logical): room above and below the row for the tallest
/// card (70 % of a window as tall as the work area) and the top line's margin, in steps of 64 px so that small changes
/// (a taskbar shown or hidden) keep the canvas.
pub fn canvas_for(work_h: f64) -> Canvas {
    let need = (work_h.max(0.0) * 0.7 + 60.0).min(4000.0);
    let up = ((need / 64.0).ceil() * 64.0).max(CANVAS.up);
    Canvas { w: CANVAS.w, up, h: up + CANVAS_ROW + up }
}

/// The attacher of this OS.
pub fn attacher() -> Box<dyn Attach + Send> {
    #[cfg(target_os = "macos")]
    {
        Box::new(attach_mac::MacAttach::default())
    }
    #[cfg(windows)]
    {
        Box::new(attach_win::WinAttach::new())
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        Box::new(NoAttach)
    }
}

/// Where there is no platform attacher, the bar is a plain always-on-top window placed by bounds.
#[cfg(not(any(target_os = "macos", windows)))]
pub struct NoAttach;
#[cfg(not(any(target_os = "macos", windows)))]
impl Attach for NoAttach {
    fn attach(&mut self, bar: &tauri::WebviewWindow, _chrome: &ChromeWindowRef) -> Result<(), String> {
        bar.set_always_on_top(true).map_err(|e| e.to_string())
    }
    fn track(&mut self, _bar: &tauri::WebviewWindow) -> Tracked {
        Tracked::Same
    }
    fn detach(&mut self, _bar: &tauri::WebviewWindow) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_canvas_holds_the_tallest_card_of_its_monitor() {
        for work_h in [700.0, 1040.0, 1392.0, 2100.0] {
            let c = canvas_for(work_h);
            // the card is at most 70 % of a window as tall as the work area, above or below the row
            assert!(c.up >= work_h * 0.7, "{work_h}: up {}", c.up);
            assert_eq!(c.h, c.up + CANVAS_ROW + c.up);
            assert_eq!(c.w, CANVAS.w);
            assert_eq!(c.up % 64.0, 0.0);
        }
    }

    #[test]
    fn the_canvas_never_shrinks_below_the_old_one_and_steps() {
        assert_eq!(canvas_for(0.0), CANVAS);
        assert!(canvas_for(300.0).up >= CANVAS.up);
        // a taskbar shown or hidden keeps the canvas
        assert_eq!(canvas_for(1040.0), canvas_for(1032.0));
    }
}
