/**
 * Layers over the page: `page.layers()` and the summary at the top of `page.snapshot({ layers: true })`.
 * Read only, in the daemon's isolated world (`layers` page probe). **Nothing is ever closed**: whether to close a
 * popup is the agent's decision; a protected layer (password, payment, login, confirm) is the person's.
 * Off by default for the snapshot text (its format stays the SDK's); `WWT_SNAPSHOT_LAYERS=1` turns it on for every
 * tree snapshot of the script.
 * @module
 */

import { escapeFact } from "./action-diff.js";

/** One layer as the probe reads it. */
export interface PageLayer {
  kind: "dialog" | "cookie" | "backdrop" | "popup";
  title: string;
  /** Percent of the viewport it covers. */
  covers: number;
  z: number;
  /** `<div id="…">`-style tag. */
  tag: string;
  /** Close buttons, best first: selector, visible label, centre point. */
  close: Array<{ sel: string; label: string; x: number; y: number }>;
  /** Why it must not be closed without the person, or null. */
  protect: null | "password" | "payment" | "login" | "confirm";
  /** Grid points (of 11) where it is the top layer. */
  points: number;
  /** A "don't show again today" control, when there is one. */
  dontShow?: { sel: string | null; label: string };
}

/** What `page.layers()` resolves. */
export interface PageLayers {
  url: string;
  viewport: string;
  /** Top first (z-index, then size). Empty when nothing covers the page. */
  layers: PageLayer[];
  /** Windows and tabs this page opened (window.open, target=_blank) that are still open; `newWindow` = in a window of its own. */
  windows?: Array<{ url: string; title: string; newWindow: boolean }>;
}

/** First line of the summary (stable prefix). */
export const LAYERS_HEAD = "[btwin] layers over the page";

type Probe = (page: unknown) => Promise<unknown>;
let source: Probe | undefined;

/** Installs the probe runner (action-diff's probe source, `layers`). */
export function setLayersProbe(p: Probe | undefined): void {
  source = p;
}

/** Reads the layers; `undefined` without the daemon or on any failure. */
export async function readLayers(page: unknown): Promise<PageLayers | undefined> {
  if (!source) return undefined;
  try {
    const v = (await source(page)) as PageLayers | undefined;
    return v && Array.isArray(v.layers) && typeof v.url === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

const q = (s: unknown) => escapeFact(JSON.stringify(String(s ?? "")));

/** The summary lines (empty string when nothing covers the page). Page text is quoted and escaped. */
export function formatLayers(v: PageLayers | undefined): string {
  const wins = v?.windows ?? [];
  if (!v || (!v.layers.length && !wins.length)) return "";
  const winLine = wins.length
    ? `${LAYERS_HEAD.replace("layers over the page", "windows this page opened")}: ${wins.length} still open (${wins
        .slice(0, 3)
        .map((w) => `${w.newWindow ? "window" : "tab"} ${q(w.title || w.url)}`)
        .join(", ")}${wins.length > 3 ? ", …" : ""}); nothing was closed`
    : "";
  if (!v.layers.length) return winLine;
  const lines = [`${LAYERS_HEAD} (top first; nothing was closed, closing is your decision):`];
  for (const [i, l] of v.layers.entries()) {
    let s = `${i + 1}. ${l.kind}${l.title ? ` ${q(l.title)}` : ""} covers ${l.covers}%, z ${l.z}`;
    if (l.protect) s += `; protected (${l.protect}): do not close it unless the task is about it; it may need the person`;
    if (l.close.length) s += `; close: ${l.close.map((c) => `${q(c.label)} page.click(${q(c.sel)}) at ${c.x},${c.y}`).join(" or ")}`;
    else if (!l.protect) s += "; no close button found (Escape may close it)";
    if (l.dontShow) s += `; ${q(l.dontShow.label)}${l.dontShow.sel ? ` at ${q(l.dontShow.sel)}` : ""}`;
    lines.push(s);
  }
  if (winLine) lines.push(winLine);
  return lines.join("\n");
}

/** True when `WWT_SNAPSHOT_LAYERS=1` asks for the summary on every tree snapshot. */
export function layersByDefault(): boolean {
  const v = process.env.WWT_SNAPSHOT_LAYERS ?? process.env.BTWIN_SNAPSHOT_LAYERS;
  return v === "1" || v === "on" || v === "true";
}
