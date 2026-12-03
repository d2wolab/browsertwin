//! Where the floating bar sits over its Chrome window. Pure, shared by macOS and Windows.
//!
//! All values are logical (DIP) screen coordinates with the origin at the top left of the main display, as Chrome's
//! `Browser.getWindowForTarget` reports them.

use serde::{Deserialize, Serialize};

/// A rectangle in logical screen coordinates.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// The Chrome window edge the bar keeps its distance from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Anchor {
    BottomCenter,
    TopCenter,
}

/// A place the person dragged the bar to: the bar's centre is `dx` right of the anchor, its near edge `dy` from it
/// (always ≥ 0, measured into the window).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Saved {
    pub anchor: Anchor,
    pub dx: f64,
    pub dy: f64,
}

/// Gap between the bar and the window's bottom edge by default (same as the in-page bar).
pub const BOTTOM_GAP: f64 = 18.0;
/// The bar never comes closer than this to the window's edges.
pub const EDGE: f64 = 4.0;

/// Top left of the bar. `inset_top` is the height of Chrome's own tab strip and toolbar: the bar stays below it.
pub fn place(chrome: Rect, inset_top: f64, bar: (f64, f64), saved: Option<&Saved>, work: Rect) -> (f64, f64) {
    let (w, h) = bar;
    let cx = chrome.x + chrome.w / 2.0;
    let (x, y) = match saved {
        None => (cx - w / 2.0, chrome.y + chrome.h - h - BOTTOM_GAP),
        Some(s) => match s.anchor {
            Anchor::BottomCenter => (cx + s.dx - w / 2.0, chrome.y + chrome.h - s.dy - h),
            Anchor::TopCenter => (cx + s.dx - w / 2.0, chrome.y + inset_top + s.dy),
        },
    };
    // inside the window (below its toolbar) and on its monitor's work area at once: the part of the window on that
    // monitor (a window over two monitors: macOS shows it on one only, and the bar pushed onto the work area
    // alone stayed on the other, over the desktop). Only when the bar does not fit there: inside the window, then on
    // the work area (the window hangs off the screen).
    let seen = intersect(content(chrome, inset_top), work);
    if seen.w >= w && seen.h >= h {
        return clamp((x, y), (w, h), seen);
    }
    let (x, y) = clamp((x, y), (w, h), content(chrome, inset_top));
    clamp((x, y), (w, h), work)
}

/// The monitor a Chrome window shows on: the one with the largest part of the window (macOS shows a window over two
/// monitors on that one only, when each display has its own Spaces), the one with its centre on a tie. `monitors`:
/// (the monitor's whole frame, its work area). `None`: on no monitor.
pub fn monitor_for(chrome: Rect, monitors: &[(Rect, Rect)]) -> Option<Rect> {
    let (cx, cy) = (chrome.x + chrome.w / 2.0, chrome.y + chrome.h / 2.0);
    let has_centre = |r: &Rect| cx >= r.x && cx < r.x + r.w && cy >= r.y && cy < r.y + r.h;
    let area = |r: &Rect| { let i = intersect(chrome, *r); i.w * i.h };
    monitors
        .iter()
        .filter(|(f, _)| area(f) > 0.0 || has_centre(f))
        .max_by(|(a, _), (b, _)| area(a).total_cmp(&area(b)).then(has_centre(a).cmp(&has_centre(b))))
        .map(|(_, work)| *work)
}

/// Where the whole bar window goes when it holds more than the bar row: the row is placed by
/// [`place`] as if it were alone, and what else the window holds (the open message card, a notice line, a hand-off
/// note) grows upwards from it, or downwards when `down`. The row never moves when the card opens or closes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    /// Top left of the bar window.
    pub x: f64,
    pub y: f64,
    /// Top of the bar row (the part that stays put).
    pub row_y: f64,
    /// Room for a card above and below the row, inside the window's content area and the work area (≥ 0).
    pub above: f64,
    pub below: f64,
}

/// See [`Frame`]. `size` is the whole bar window, `row` the height of its bar row (the bottom of the window when it
/// opens upwards, the top when `down`).
pub fn frame(chrome: Rect, inset_top: f64, size: (f64, f64), row: f64, down: bool, saved: Option<&Saved>, work: Rect) -> Frame {
    let (w, h) = size;
    let row = row.clamp(0.0, h);
    let (x, row_y) = place(chrome, inset_top, (w, row), saved, work);
    let area = intersect(content(chrome, inset_top), work);
    let above = (row_y - area.y).max(0.0);
    let below = (area.y + area.h - (row_y + row)).max(0.0);
    let y = if down { row_y } else { row_y - (h - row) };
    // never outside: only when the card is taller than the room (the screen fits it to the room it is told)
    let y = y.min(area.y + area.h - h).max(area.y);
    Frame { x, y, row_y, above, below }
}

/// The part of `a` inside `b` (empty: 0 wide or tall).
pub fn intersect(a: Rect, b: Rect) -> Rect {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    Rect { x, y, w: ((a.x + a.w).min(b.x + b.w) - x).max(0.0), h: ((a.y + a.h).min(b.y + b.h) - y).max(0.0) }
}

/// What to remember after the person dropped the bar at `bar_at` (top left): distance from the nearer edge.
pub fn save_after_drag(chrome: Rect, inset_top: f64, bar_at: (f64, f64), bar: (f64, f64)) -> Saved {
    let (w, h) = bar;
    // a drop outside the window counts as the nearest place inside its content area
    let bar_at = clamp(bar_at, bar, content(chrome, inset_top));
    let cx = chrome.x + chrome.w / 2.0;
    let dx = bar_at.0 + w / 2.0 - cx;
    let top = bar_at.1 - (chrome.y + inset_top);
    let bottom = chrome.y + chrome.h - (bar_at.1 + h);
    if top < bottom {
        Saved { anchor: Anchor::TopCenter, dx, dy: top.max(0.0) }
    } else {
        Saved { anchor: Anchor::BottomCenter, dx, dy: bottom.max(0.0) }
    }
}

/// The window's content area (below Chrome's toolbar) less [`EDGE`]: where the bar may be.
pub fn content(chrome: Rect, inset_top: f64) -> Rect {
    Rect { x: chrome.x + EDGE, y: chrome.y + inset_top + EDGE, w: chrome.w - 2.0 * EDGE, h: chrome.h - inset_top - 2.0 * EDGE }
}

/// Where a bar row of `size` dragged to `at` (top left) may be while the drag goes on: inside the window's content area
/// ([`content`]), as a drop there would be kept ([`save_after_drag`]). macOS drags the bar itself with this (the
/// native drag cannot be held inside a window; Windows holds it in WM_MOVING, attach_win).
pub fn drag_inside(chrome: Rect, inset_top: f64, at: (f64, f64), size: (f64, f64)) -> (f64, f64) {
    clamp(at, size, content(chrome, inset_top))
}

/// Pushes a `size` box at `at` into `area` (left/top win when it does not fit).
fn clamp(at: (f64, f64), size: (f64, f64), area: Rect) -> (f64, f64) {
    let x = at.0.min(area.x + area.w - size.0).max(area.x);
    let y = at.1.min(area.y + area.h - size.1).max(area.y);
    (x, y)
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORK: Rect = Rect { x: 0.0, y: 25.0, w: 1920.0, h: 1055.0 };
    const CHROME: Rect = Rect { x: 100.0, y: 100.0, w: 1100.0, h: 800.0 };
    const BAR: (f64, f64) = (360.0, 44.0);

    #[test]
    fn a_dragged_bar_is_held_inside_the_content_area() {
        let c = content(CHROME, 80.0);
        // far outside every edge: pressed to the nearest place inside
        assert_eq!(drag_inside(CHROME, 80.0, (-500.0, -500.0), BAR), (c.x, c.y));
        assert_eq!(drag_inside(CHROME, 80.0, (5000.0, 5000.0), BAR), (c.x + c.w - BAR.0, c.y + c.h - BAR.1));
        // inside: where it was dragged
        assert_eq!(drag_inside(CHROME, 80.0, (400.0, 500.0), BAR), (400.0, 500.0));
        // never over Chrome's toolbar
        assert_eq!(drag_inside(CHROME, 80.0, (400.0, 120.0), BAR).1, CHROME.y + 80.0 + EDGE);
    }

    #[test]
    fn default_is_bottom_centre_of_the_window() {
        assert_eq!(place(CHROME, 80.0, BAR, None, WORK), (100.0 + 550.0 - 180.0, 900.0 - 44.0 - BOTTOM_GAP));
    }

    #[test]
    fn a_dragged_place_comes_back_and_follows_the_window() {
        let at = (300.0, 700.0);
        let s = save_after_drag(CHROME, 80.0, at, BAR);
        assert_eq!(s.anchor, Anchor::BottomCenter);
        assert_eq!(place(CHROME, 80.0, BAR, Some(&s), WORK), at);
        // the window moves: the bar moves with it
        let moved = Rect { x: 400.0, y: 200.0, ..CHROME };
        assert_eq!(place(moved, 80.0, BAR, Some(&s), WORK), (600.0, 800.0));
    }

    #[test]
    fn near_the_top_it_keeps_its_distance_from_the_toolbar_when_the_window_grows() {
        let s = save_after_drag(CHROME, 80.0, (500.0, 200.0), BAR);
        assert_eq!(s.anchor, Anchor::TopCenter);
        assert_eq!(s.dy, 20.0);
        let taller = Rect { h: 1000.0, ..CHROME };
        assert_eq!(place(taller, 80.0, BAR, Some(&s), WORK).1, 200.0);
    }

    #[test]
    fn stays_inside_the_window_below_its_toolbar() {
        let s = Saved { anchor: Anchor::BottomCenter, dx: 5000.0, dy: 5000.0 };
        let (x, y) = place(CHROME, 80.0, BAR, Some(&s), WORK);
        assert_eq!(x, CHROME.x + CHROME.w - EDGE - BAR.0);
        assert_eq!(y, CHROME.y + 80.0 + EDGE);
    }

    #[test]
    fn stays_on_screen_when_the_window_hangs_off_it() {
        let off = Rect { x: -500.0, y: 600.0, w: 900.0, h: 800.0 };
        let (x, y) = place(off, 80.0, BAR, None, WORK);
        assert!(x >= 0.0 && y + BAR.1 <= WORK.y + WORK.h, "{x},{y}");
    }

    #[test]
    fn a_drop_outside_the_window_is_kept_as_the_nearest_place_inside() {
        let s = save_after_drag(CHROME, 80.0, (1500.0, 1000.0), BAR);
        assert_eq!(place(CHROME, 80.0, BAR, Some(&s), WORK), (CHROME.x + CHROME.w - EDGE - BAR.0, CHROME.y + CHROME.h - EDGE - BAR.1));
        // and it stays at that edge when the window moves
        let moved = Rect { x: 300.0, ..CHROME };
        assert_eq!(place(moved, 80.0, BAR, Some(&s), WORK).0, 300.0 + CHROME.w - EDGE - BAR.0);
    }

    /// Two monitors side by side (left 0..1920, right 1920..3840); a window over both.
    const LEFT: (Rect, Rect) = (Rect { x: 0.0, y: 0.0, w: 1920.0, h: 1080.0 }, Rect { x: 0.0, y: 25.0, w: 1920.0, h: 1055.0 });
    const RIGHT: (Rect, Rect) = (Rect { x: 1920.0, y: 0.0, w: 1920.0, h: 1080.0 }, Rect { x: 1920.0, y: 25.0, w: 1920.0, h: 1015.0 });

    #[test]
    fn a_window_over_two_monitors_belongs_to_the_one_with_more_of_it() {
        // more of it on the right (its centre too)
        let w = Rect { x: 1500.0, y: 100.0, w: 1200.0, h: 800.0 };
        assert_eq!(monitor_for(w, &[LEFT, RIGHT]), Some(RIGHT.1));
        // more of it on the left
        let w = Rect { x: 1000.0, y: 100.0, w: 1200.0, h: 800.0 };
        assert_eq!(monitor_for(w, &[LEFT, RIGHT]), Some(LEFT.1));
        // more on the right though the centre is on the left: the right one (the right monitor is taller here)
        let tall = (Rect { x: 1920.0, y: -600.0, w: 1920.0, h: 2400.0 }, Rect { x: 1920.0, y: -600.0, w: 1920.0, h: 2400.0 });
        let w = Rect { x: 1100.0, y: -500.0, w: 1600.0, h: 2200.0 };
        assert_eq!(monitor_for(w, &[LEFT, tall]), Some(tall.1));
        // half and half: the centre's
        let w = Rect { x: 1320.0, y: 100.0, w: 1200.0, h: 800.0 };
        assert_eq!(monitor_for(w, &[LEFT, RIGHT]), Some(RIGHT.1));
        // on no monitor
        assert_eq!(monitor_for(Rect { x: 9000.0, y: 0.0, w: 100.0, h: 100.0 }, &[LEFT, RIGHT]), None);
    }

    #[test]
    fn over_two_monitors_the_bar_stays_on_the_part_of_the_window_that_shows() {
        // centred on the window, the bar would sit across the edge; pushed onto the left work area alone it was over the
        // desktop (macOS shows the window on the right only). Now: inside the window's part on the right monitor.
        let w = Rect { x: 1500.0, y: 100.0, w: 900.0, h: 800.0 };
        let work = monitor_for(w, &[LEFT, RIGHT]).unwrap();
        for saved in [None, Some(Saved { anchor: Anchor::BottomCenter, dx: -400.0, dy: 30.0 })] {
            let (x, y) = place(w, 80.0, BAR, saved.as_ref(), work);
            assert!(x >= 1920.0 && x + BAR.0 <= w.x + w.w - EDGE, "{x}");
            assert!(y >= w.y + 80.0 && y + BAR.1 <= w.y + w.h, "{y}");
        }
        // the same with the window mostly on the left: on its left part
        let w = Rect { x: 1000.0, y: 100.0, w: 1200.0, h: 800.0 };
        let work = monitor_for(w, &[LEFT, RIGHT]).unwrap();
        let (x, _) = place(w, 80.0, BAR, Some(&Saved { anchor: Anchor::BottomCenter, dx: 500.0, dy: 30.0 }), work);
        assert!(x >= w.x + EDGE && x + BAR.0 <= 1920.0, "{x}");
        // and the room for the card is that part's too
        let f = frame(w, 80.0, (BAR.0, 300.0), BAR.1, false, None, work);
        assert!(f.x + BAR.0 <= 1920.0 && f.y >= w.y + 80.0, "{f:?}");
    }

    #[test]
    fn a_folded_bar_follows_the_same_rules() {
        let (x, y) = place(CHROME, 80.0, (44.0, 44.0), None, WORK);
        assert_eq!((x, y), (100.0 + 550.0 - 22.0, 900.0 - 44.0 - BOTTOM_GAP));
    }

    #[test]
    fn an_open_card_grows_up_from_the_row_and_the_row_stays() {
        let closed = frame(CHROME, 80.0, (360.0, 52.0), 52.0, false, None, WORK);
        let open = frame(CHROME, 80.0, (360.0, 300.0), 52.0, false, None, WORK);
        assert_eq!(open.row_y, closed.row_y);
        assert_eq!(open.y + 300.0 - 52.0, open.row_y);
        assert_eq!(open.x, closed.x);
        // room: from the content top (below the toolbar, EDGE in) to the row, and from the row to the bottom edge
        assert_eq!(closed.above, closed.row_y - (CHROME.y + 80.0 + EDGE));
        assert_eq!(closed.below, BOTTOM_GAP - EDGE);
    }

    #[test]
    fn a_card_opened_downwards_keeps_the_row_on_top() {
        let s = save_after_drag(CHROME, 80.0, (500.0, 200.0), (360.0, 52.0));
        let closed = frame(CHROME, 80.0, (360.0, 52.0), 52.0, false, Some(&s), WORK);
        let open = frame(CHROME, 80.0, (360.0, 300.0), 52.0, true, Some(&s), WORK);
        assert_eq!((open.y, open.row_y), (200.0, 200.0));
        assert_eq!(open.row_y, closed.row_y);
        assert_eq!(closed.above, 200.0 - (CHROME.y + 80.0 + EDGE));
    }

    #[test]
    fn a_card_taller_than_the_room_stays_inside_the_window() {
        let small = Rect { h: 400.0, ..CHROME };
        let f = frame(small, 80.0, (360.0, 500.0), 52.0, false, None, WORK);
        assert_eq!(f.y, small.y + 80.0 + EDGE);
    }

    #[test]
    fn room_is_cut_by_the_work_area() {
        let low = Rect { y: 700.0, ..CHROME };
        let f = frame(low, 80.0, (360.0, 52.0), 52.0, false, None, WORK);
        assert_eq!(f.row_y + 52.0 + f.below, WORK.y + WORK.h);
    }

    #[test]
    fn a_window_smaller_than_the_bar_keeps_the_bar_at_its_left() {
        let tiny = Rect { x: 100.0, y: 100.0, w: 200.0, h: 200.0 };
        assert_eq!(place(tiny, 80.0, BAR, None, WORK).0, 100.0 + EDGE);
    }
}
