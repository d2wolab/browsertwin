/**
 * Snapshot delta, opt-in: `page.snapshot({ delta: true })` returns only what changed since the last snapshot
 * of the same tab (same scope options), instead of the whole tree. Off by default; the plain `page.snapshot()` is
 * unchanged.
 *
 * Why it is safe: the SDK's public refs keep a node's number across snapshots (its page ref registry matches nodes,
 * and its ledger keeps them across scripts), so an unchanged line still holds and its ref still points to the same
 * node. Every snapshot in delta mode is still a real capture (the SDK's refs are refreshed); only the text that goes
 * back is shorter. The cheap "unchanged" answer (no capture at all) is given only inside one script, when the DOM
 * version (the daemon's isolated-world watch) and URL, scroll and viewport are the same and no other Page call
 * ran on the handle since.
 *
 * The whole tree comes back instead of a delta: the first time (no baseline), when the URL changed, every
 * `fullEvery`-th delta snapshot (default 5), when the delta would be more than half of the whole, and with
 * `full: true`.
 *
 * Baselines live in the SDK state dir (`BTWIN_STATE_DIR/snapshot-delta`, one small file per tab and options),
 * so an MCP call (one script each) still gets a delta; without a state dir, in memory for the script.
 * @module
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Options of a delta snapshot (removed before the SDK sees the options). */
export interface DeltaOptions {
  /** Return only what changed since the last snapshot of this tab. Default false (the whole tree, as always). */
  delta?: boolean;
  /** With `delta`: return the whole tree this time (it becomes the new baseline). */
  full?: boolean;
  /** With `delta`: the whole tree every N-th delta snapshot (1–100, default 5). */
  fullEvery?: number;
}

/** First line of a delta answer (stable prefix for callers). */
export const DELTA_HEAD = "[btwin] snapshot delta";
/** First line of an "unchanged" answer. */
export const UNCHANGED_HEAD = "[btwin] snapshot unchanged";

const DEFAULT_FULL_EVERY = 5;
/** Baselines older than this are deleted when a new one is written. */
const BASELINE_TTL_MS = 24 * 3600_000;
/** Above this many lines between the common head and tail, no delta (the whole tree). */
const MAX_DIFF_LINES = 4000;

interface Baseline {
  url: string;
  text: string;
  /** Delta snapshots since the last whole one. */
  since: number;
  at: number;
  /** The document (`performance.timeOrigin` of the DOM watch): another one = a reload, the whole tree again. */
  doc?: number;
}

const memory = new Map<string, Baseline>();

function dir(): string | undefined {
  const d = process.env.BTWIN_STATE_DIR;
  return d ? join(d, "snapshot-delta") : undefined;
}

/** Baseline key: tab and the options that change the tree. */
export function baselineKey(targetId: string, options: Record<string, unknown>): string {
  const pick = { scope: options.scope ?? "viewport-default", root: options.root ?? null, interactiveOnly: !!options.interactiveOnly, includeStableLocator: !!options.includeStableLocator };
  return `${tabKey(targetId)}-${createHash("sha256").update(JSON.stringify(pick)).digest("hex").slice(0, 16)}`;
}

const tabKey = (targetId: string) => createHash("sha256").update(targetId).digest("hex").slice(0, 16);

/**
 * Drops every baseline of a tab (all options), on disk and in memory: the next delta snapshot is the whole tree.
 * Called when an action on that tab failed with a stale ref (the agent's view of the refs is off).
 */
export function forgetBaselines(targetId: string): void {
  const prefix = `${tabKey(targetId)}-`;
  for (const k of [...memory.keys()]) if (k.startsWith(prefix)) memory.delete(k);
  const d = dir();
  if (!d) return;
  try {
    for (const f of readdirSync(d)) if (f.startsWith(prefix)) rmSync(join(d, f), { force: true });
  } catch {
    /* no folder yet */
  }
}

/** Script-level delta settings (embedding apps; `undefined` keeps the default). */
const deltaConfig: { on?: boolean; fullEvery?: number } = {};

/**
 * Sets whether a plain `page.snapshot()` (no `delta` key) is a delta snapshot in this script, and the whole-tree
 * cadence. Default: off (`WWT_SNAPSHOT_DELTA=1`, the daemon's `snapshotDelta` option, turns it on). An explicit
 * `delta: false` always gives the SDK's whole tree. Returns the settings in force.
 */
export function configureSnapshotDelta(next: { on?: boolean; fullEvery?: number } = {}): { on: boolean; fullEvery: number } {
  if ("on" in next) deltaConfig.on = next.on === undefined ? undefined : !!next.on;
  if ("fullEvery" in next) deltaConfig.fullEvery = Number.isInteger(next.fullEvery) && (next.fullEvery as number) >= 1 && (next.fullEvery as number) <= 100 ? next.fullEvery : undefined;
  return { on: deltaByDefault(), fullEvery: fullEveryDefault() };
}

/** True when a plain `page.snapshot()` is a delta snapshot (see {@link configureSnapshotDelta}). */
export function deltaByDefault(): boolean {
  if (deltaConfig.on !== undefined) return deltaConfig.on;
  const v = process.env.WWT_SNAPSHOT_DELTA ?? process.env.BTWIN_SNAPSHOT_DELTA;
  return v === "1" || v === "on" || v === "true";
}

function fullEveryDefault(): number {
  if (deltaConfig.fullEvery !== undefined) return deltaConfig.fullEvery;
  const v = Number(process.env.WWT_SNAPSHOT_DELTA_FULL_EVERY);
  return Number.isInteger(v) && v >= 1 && v <= 100 ? v : DEFAULT_FULL_EVERY;
}

function load(key: string): Baseline | undefined {
  const d = dir();
  if (!d) return memory.get(key);
  try {
    const b = JSON.parse(readFileSync(join(d, `${key}.json`), "utf8")) as Baseline;
    return typeof b?.text === "string" && typeof b.url === "string" ? b : undefined;
  } catch {
    return undefined;
  }
}

function save(key: string, b: Baseline): void {
  const d = dir();
  if (!d) {
    memory.set(key, b);
    return;
  }
  try {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `${key}.json`), JSON.stringify(b));
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      try {
        if (Date.now() - statSync(p).mtimeMs > BASELINE_TTL_MS) rmSync(p, { force: true });
      } catch {
        /* another script */
      }
    }
  } catch {
    memory.set(key, b);
  }
}

/** One line of a line diff. */
export type DiffOp = { op: "=" | "+" | "-"; line: string };

/**
 * Line diff (longest common subsequence after the common head and tail); `undefined` when the changed middle is too
 * large to compare cheaply.
 */
export function lineDiff(a: string[], b: string[]): DiffOp[] | undefined {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  if (am.length > MAX_DIFF_LINES || bm.length > MAX_DIFF_LINES || am.length * bm.length > 4_000_000) return undefined;
  const n = am.length;
  const m = bm.length;
  // LCS lengths, row by row (Uint16 is enough under MAX_DIFF_LINES).
  const L = new Uint16Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * (m + 1) + j] = am[i] === bm[j] ? L[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(L[(i + 1) * (m + 1) + j], L[i * (m + 1) + j + 1]);
  const out: DiffOp[] = a.slice(0, head).map((line) => ({ op: "=" as const, line }));
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (am[i] === bm[j]) {
      out.push({ op: "=", line: am[i]! });
      i++;
      j++;
    } else if (L[(i + 1) * (m + 1) + j] >= L[i * (m + 1) + j + 1]) out.push({ op: "-", line: am[i++]! });
    else out.push({ op: "+", line: bm[j++]! });
  }
  while (i < n) out.push({ op: "-", line: am[i++]! });
  while (j < m) out.push({ op: "+", line: bm[j++]! });
  for (const line of a.slice(a.length - tail)) out.push({ op: "=", line });
  return out;
}

const indent = (l: string) => l.length - l.trimStart().length;

const REF_RE = /\[ref=(@?[^,\]\s]+)/;
const roleOf = (l: string) => l.trim().split(/[\s[]/)[0] ?? "";

/**
 * True when a ref number that is gone (`-`) comes back (`+`) on a node of another role: the refs were numbered again
 * (a new ledger, another document), so unchanged lines can no longer be trusted to keep their refs.
 */
export function refsRenumbered(diff: DiffOp[]): boolean {
  const gone = new Map<string, string>();
  for (const d of diff) if (d.op === "-") { const m = REF_RE.exec(d.line); if (m) gone.set(m[1]!, roleOf(d.line)); }
  for (const d of diff) {
    if (d.op !== "+") continue;
    const m = REF_RE.exec(d.line);
    if (!m) continue; // a line without a ref (text) says nothing about the refs
    const r = gone.get(m[1]!);
    if (r !== undefined && r !== roleOf(d.line)) return true;
  }
  return false;
}

/**
 * The delta text: for each run of changes, the nearest unchanged line above it with less indentation (where it is),
 * then the changed lines marked `+` (new) or `-` (gone), with their own indentation.
 */
export function formatDelta(diff: DiffOp[]): { text: string; added: number; removed: number } {
  const out: string[] = [];
  let added = 0;
  let removed = 0;
  let k = 0;
  while (k < diff.length) {
    if (diff[k]!.op === "=") {
      k++;
      continue;
    }
    const first = diff[k]!;
    const depth = indent(first.line);
    let ctx = "";
    for (let p = k - 1; p >= 0; p--) {
      const d = diff[p]!;
      if (d.op !== "+" && indent(d.line) < depth && d.line.trim()) {
        ctx = d.line;
        break;
      }
    }
    out.push(`@ under: ${ctx ? ctx.trim() : "(top)"}`);
    while (k < diff.length && diff[k]!.op !== "=") {
      const d = diff[k++]!;
      if (d.op === "+") added++;
      else removed++;
      out.push(`${d.op} ${d.line}`);
    }
  }
  return { text: out.join("\n"), added, removed };
}

/** Facts about the page that, when all equal, mean the tree did not change (checked by the caller). */
export interface PageMark {
  url: string;
  /** DOM watch version and document (the daemon's isolated world). */
  version?: number;
  doc?: number;
  scroll?: string;
}

/** In-script state per page handle for the cheap "unchanged" answer. */
const LAST_MARK = new WeakMap<object, { key: string; mark: PageMark; calls: number }>();
const CALLS = new WeakMap<object, number>();

/** Counts a Page call on the handle (any call other than a snapshot or a read may change refs or the page). */
export function notePageCall(page: object): void {
  CALLS.set(page, (CALLS.get(page) ?? 0) + 1);
}

const sameMark = (a: PageMark, b: PageMark) => a.url === b.url && a.version !== undefined && a.version === b.version && a.doc === b.doc && a.scroll === b.scroll;

/**
 * Turns a delta request into `{ sdkOptions, run }`: `sdkOptions` is what the SDK gets (delta keys removed); `finish`
 * maps the SDK's text to what is returned. `undefined` when the call does not ask for a delta (nothing changes).
 */
export function deltaRequest(args: unknown[]): { sdkArgs: unknown[]; opts: Required<DeltaOptions> & { layers?: boolean; rest: Record<string, unknown> } } | undefined {
  const raw = args[0];
  const o = raw === undefined ? {} : raw;
  if (!o || typeof o !== "object" || Array.isArray(o)) return undefined;
  const { delta, full, fullEvery, layers, ...rest } = o as DeltaOptions & { layers?: unknown } & Record<string, unknown>;
  // Delta by default (env / daemon option / configureSnapshotDelta): a plain tree snapshot (not a subtree) is one.
  const byDefault = delta === undefined && deltaByDefault() && rest.scope !== "subtree";
  if (delta === undefined && full === undefined && fullEvery === undefined && layers === undefined && !byDefault) return undefined;
  const every = Number.isInteger(fullEvery) && (fullEvery as number) >= 1 && (fullEvery as number) <= 100 ? (fullEvery as number) : fullEveryDefault();
  const sdkArgs = raw === undefined && !Object.keys(rest).length ? args.slice(1) : [rest, ...args.slice(1)];
  return { sdkArgs, opts: { delta: !!delta || byDefault, full: !!full, fullEvery: Math.min(100, Math.max(1, every)), layers: layers === undefined ? undefined : !!layers, rest } };
}

/** The cheap "unchanged" answer, when it may be given (same script, nothing else ran, same DOM version). */
export function unchangedAnswer(page: object, key: string, mark: PageMark | undefined): string | undefined {
  const last = LAST_MARK.get(page);
  if (!mark || !last || last.key !== key || last.calls !== (CALLS.get(page) ?? 0) || !sameMark(last.mark, mark)) return undefined;
  return `${UNCHANGED_HEAD}: nothing on the page changed since the last snapshot (same URL, DOM version ${mark.version}); its lines and refs still hold.`;
}

/** Maps the whole text to the delta answer and stores the baseline. */
export function deltaAnswer(page: object, key: string, url: string, text: string, opts: { full: boolean; fullEvery: number }, mark?: PageMark, doc?: number): { text: string; kind: "full" | "delta" | "same" } {
  const base = load(key);
  const now = Date.now();
  if (mark) LAST_MARK.set(page, { key, mark, calls: CALLS.get(page) ?? 0 });
  const docOf = doc ?? mark?.doc;
  const whole = (why: string): { text: string; kind: "full" } => {
    save(key, { url, text, since: 0, at: now, ...(docOf !== undefined ? { doc: docOf } : {}) });
    return { text: `${DELTA_HEAD}: whole tree (${why}); later snapshot({ delta: true }) calls return only what changed.\n${text}`, kind: "full" };
  };
  if (opts.full) return whole("asked for");
  if (!base) return whole("no earlier snapshot of this tab");
  if (base.url !== url) return whole("the URL changed");
  if (base.doc !== undefined && docOf !== undefined && base.doc !== docOf) return whole("the page was loaded again");
  if (base.since + 1 >= opts.fullEvery) return whole(`every ${opts.fullEvery}th snapshot in delta mode`);
  if (base.text === text) {
    save(key, { ...base, since: base.since + 1, at: now });
    return { text: `${UNCHANGED_HEAD}: the tree is the same as the last snapshot (${Math.round((now - base.at) / 1000)} s ago); its lines and refs still hold.`, kind: "same" };
  }
  const diff = lineDiff(base.text.split("\n"), text.split("\n"));
  if (!diff) return whole("too many changes to compare");
  if (refsRenumbered(diff)) return whole("the refs were numbered again");
  const d = formatDelta(diff);
  const answer = `${DELTA_HEAD}: ${d.added} line(s) new (+), ${d.removed} gone (-) since the last snapshot (${Math.round((now - base.at) / 1000)} s ago, same URL); lines not shown and their refs are unchanged. { delta: true, full: true } = whole tree.\n${d.text}\n`;
  if (answer.length > text.length / 2) return whole("most of the tree changed");
  save(key, { url, text, since: base.since + 1, at: now, ...(docOf !== undefined ? { doc: docOf } : base.doc !== undefined ? { doc: base.doc } : {}) });
  return { text: answer, kind: "delta" };
}
