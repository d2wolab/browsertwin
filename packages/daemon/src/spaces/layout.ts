/**
 * Window placement for new Space windows: always inside the
 * primary work area, cascaded from the other Space windows, never minimized,
 * never moved off-screen (pages read `window.screenX` and would see an unusual position).
 *
 * @module
 */

/** Screen rectangle in CSS/screen px. */
export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Cascade parameters. */
export interface CascadeOptions {
  /** Offset between consecutive windows (default 32). */
  step?: number;
  /** Number of positions before wrapping (default 8). */
  slots?: number;
  /** Margin kept from the work-area edges (default 16). */
  margin?: number;
  /** Preferred size; clamped to the work area (default: Chrome's own default size). */
  size?: { width: number; height: number };
}

/**
 * Bounds of the `index`-th Space window. The result always lies fully inside
 * `workArea` (size is shrunk if the work area is smaller than requested).
 *
 * @param workArea Primary work area (`screen.availLeft/Top/Width/Height`).
 * @param index 0-based position in the cascade (e.g. number of open Space windows).
 * @param base Chrome's default bounds of the new window (used for the size).
 */
export function cascadeBounds(workArea: Rect, index: number, base: { width: number; height: number }, options: CascadeOptions = {}): Rect {
  const step = options.step ?? 32;
  const slots = Math.max(1, options.slots ?? 8);
  const margin = options.margin ?? 16;
  const usableW = Math.max(200, workArea.width - 2 * margin);
  const usableH = Math.max(150, workArea.height - 2 * margin);
  const want = options.size ?? base;
  // Leave room for the whole cascade so the last slot still fits.
  const width = Math.max(200, Math.min(want.width, usableW - step * (slots - 1)));
  const height = Math.max(150, Math.min(want.height, usableH - step * (slots - 1)));
  const slot = ((index % slots) + slots) % slots;
  const maxLeft = workArea.left + workArea.width - margin - width;
  const maxTop = workArea.top + workArea.height - margin - height;
  const left = Math.min(maxLeft, workArea.left + margin + slot * step);
  const top = Math.min(maxTop, workArea.top + margin + slot * step);
  return {
    left: Math.max(workArea.left, Math.round(left)),
    top: Math.max(workArea.top, Math.round(top)),
    width: Math.round(Math.min(width, workArea.width)),
    height: Math.round(Math.min(height, workArea.height)),
  };
}

/** Widest default window: wide enough for the desktop layout of sites that switch to a mobile layout near 1000 px. */
export const DESKTOP_WINDOW_WIDTH = 1440;
/** Share of the work-area height used by a default window. */
export const DESKTOP_WINDOW_HEIGHT_RATIO = 0.88;

/**
 * Default size of a new Space window and how many cascade slots still fit with it.
 * Work-area values are CSS px (`screen.avail*`), already divided by the display scale, so a
 * 150 % Windows display or a Retina Mac gives the same layout width as a 100 % one of that
 * logical size. The width is {@link DESKTOP_WINDOW_WIDTH} or the work area minus margins when
 * that is smaller; the height is 88 % of the work area. A user's own window size is never
 * touched: this only sizes windows when they are created.
 */
export function desktopWindowPlan(workArea: Rect, options: { step?: number; slots?: number; margin?: number } = {}): { size: { width: number; height: number }; slots: number } {
  const step = options.step ?? 32;
  const margin = options.margin ?? 16;
  const maxSlots = Math.max(1, options.slots ?? 8);
  const usableW = Math.max(200, workArea.width - 2 * margin);
  const usableH = Math.max(150, workArea.height - 2 * margin);
  const width = Math.round(Math.min(DESKTOP_WINDOW_WIDTH, usableW));
  const height = Math.round(Math.max(150, Math.min(workArea.height * DESKTOP_WINDOW_HEIGHT_RATIO, usableH)));
  const slots = Math.max(1, Math.min(maxSlots, Math.floor((usableW - width) / step) + 1, Math.floor((usableH - height) / step) + 1));
  return { size: { width, height }, slots };
}

/** True when `r` lies fully inside `area`. */
export function insideArea(r: Rect, area: Rect): boolean {
  return r.left >= area.left && r.top >= area.top && r.left + r.width <= area.left + area.width && r.top + r.height <= area.top + area.height;
}

/** Expression evaluated in an isolated world to read the work area. */
export const WORK_AREA_EXPRESSION =
  "({left: screen.availLeft ?? 0, top: screen.availTop ?? 0, width: screen.availWidth, height: screen.availHeight})";

/** Validates a work-area value read from the page. */
export function parseWorkArea(value: unknown): Rect | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  const nums = ["left", "top", "width", "height"].map((k) => v[k]);
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
  const [left, top, width, height] = nums as number[];
  if (width < 200 || height < 150) return undefined;
  return { left, top, width, height };
}
