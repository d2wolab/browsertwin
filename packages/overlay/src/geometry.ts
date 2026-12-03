/**
 * Pure geometry and colours of the in-window status.
 *
 * Measured on Chrome 157 (probe): `Overlay.highlightQuad` has a
 * single slot (a second call replaces the first), its outline is 1 CSS px,
 * it does not block input, it is cleared by navigation, and it appears in
 * `Page.captureScreenshot`. `Overlay.setShowHinge` is an independent layer that
 * coexists with the highlight and changed none of the page-visible values we
 * checked (inner/outer size, viewport-segments media queries,
 * `window.viewport.segments`). So the status is drawn as a hinge top bar plus
 * either the viewport outline or the virtual cursor in the highlight slot.
 *
 * @module
 */

import type { OverlayState } from "@wwt/protocol";

/** CDP RGBA. */
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/**
 * Colour of each drawn state (`user`/`idle` draw nothing). Representative colours of our
 * palette (`packages/extension/scripts/palette.mjs` `EFFECT.overlay`; a test keeps them
 * equal): brand blue while the agent is in control, neutral grey while it waits for the user.
 * Both keep ≥ 3:1 contrast on white and on black pages (Overlay can only draw solid colours).
 */
export const STATE_COLORS: Readonly<Record<"agent" | "delegated", Rgba>> = {
  agent: { r: 47, g: 103, b: 204, a: 1 },
  delegated: { r: 118, g: 118, b: 118, a: 1 },
};

/** CSS hex of the state colours (badge). */
export const STATE_HEX: Readonly<Record<OverlayState, string>> = {
  agent: "#2F67CC",
  delegated: "#767676",
  user: "#868E96",
  idle: "#868E96",
};

/**
 * Height of the top bar in CSS px per state: thick while the agent is in control, thin while
 * it waits for the user. (The side outline stays 1 CSS px: `Overlay.highlightQuad` has no width.)
 */
export const BAR_HEIGHTS: Readonly<Record<"agent" | "delegated", number>> = { agent: 6, delegated: 2 };

/** Previous fixed bar height (kept for callers; the controller uses {@link BAR_HEIGHTS}). */
export const BAR_HEIGHT = 4;

/** Transparent fill. */
export const TRANSPARENT: Rgba = { r: 0, g: 0, b: 0, a: 0 };
/** White. */
export const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };

/** Quad as CDP wants it: 8 numbers, clockwise from top-left. */
export type Quad = [number, number, number, number, number, number, number, number];

/** Whole-viewport quad (outline = border). */
export function viewportQuad(width: number, height: number): Quad {
  return [0, 0, width, 0, width, height, 0, height];
}

/** Arrow-pointer shaped quad with its tip at (x, y). */
export function cursorQuad(x: number, y: number, scale = 1): Quad {
  const s = scale;
  return [x, y, x + 12 * s, y + 12.5 * s, x + 4.5 * s, y + 12.5 * s, x, y + 17 * s];
}

/** Whether a state draws anything. */
export function drawsState(state: OverlayState): state is "agent" | "delegated" {
  return state === "agent" || state === "delegated";
}

/**
 * Cursor animation points from `from` to `to` (linear with smoothstep easing),
 * one per `stepMs`, total time proportional to distance but at most `maxMs`.
 * The last point is exactly `to`. Same point → one point.
 */
export function cursorPath(
  from: { x: number; y: number } | undefined,
  to: { x: number; y: number },
  opts: { stepMs: number; maxMs: number; pxPerMs?: number },
): Array<{ x: number; y: number }> {
  if (!from) return [{ x: to.x, y: to.y }];
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  if (dist < 0.5) return [{ x: to.x, y: to.y }];
  const pxPerMs = opts.pxPerMs ?? 3;
  const total = Math.min(opts.maxMs, Math.max(opts.stepMs, dist / pxPerMs));
  const n = Math.max(1, Math.round(total / opts.stepMs));
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 1; i <= n; i++) {
    let t = i / n;
    t = t * t * (3 - 2 * t);
    pts.push(i === n ? { x: to.x, y: to.y } : { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t });
  }
  return pts;
}

/** Fill of the arrow while a mouse button is held: red, clearly different from the orange arrow. */
export const PRESSED_COLOR: Rgba = { r: 224, g: 49, b: 49, a: 1 };

/** Dark outline of the arrow (contrast on light pages; the orange fill carries it on dark ones). */
export const CURSOR_OUTLINE: Rgba = { r: 20, g: 20, b: 20, a: 1 };

/** Arrow size: 1.5 × 17 px ≈ 26 CSS px tall (visible at a glance, like a large system pointer). */
export const CURSOR_SCALE = 1.5;

/** The pressed arrow shrinks to this fraction (a "pushed in" cue besides the colour). */
export const CURSOR_PRESSED_SCALE = 0.9;
