/**
 * I6 implementation: `createSnapshotEngine()`.
 *
 * Per capture: 1 APC call (page session) → decode + render (worker above a size threshold) →
 * `DOM.describeNode` per iframe that contains refs (frame ids) → optional locators in isolated
 * worlds. Never enables `Runtime`, never evaluates in the main world, never activates/focuses.
 *
 * @module
 */
import type {
  CdpCall,
  SnapshotContext,
  SnapshotEngine,
  SnapshotEngineOptions,
  SnapshotError,
  SnapshotErrorCode,
  SnapshotOptions,
  SnapshotRef,
  SnapshotResult,
} from "@wwt/protocol";
import { resolveDocs, type ResolvedDoc } from "./frames.js";
import { computeLocators, DEFAULT_LOCATOR_WORK_BUDGET, limitHrefLocators, WorldCache, type LocatorDoc } from "./locator.js";
import { decodeAndRender } from "./pipeline.js";
import { DecodePool } from "./pool.js";
import { computeOptions } from "./options.js";
import { computeInferred } from "./infer.js";
import { computeHidden } from "./hidden.js";
import { applyLocators, CONTROL_CHARS, renderApc, RenderError, type RenderOptions, type RenderResult, type SnapshotFormat } from "./render.js";
import { apcSource, apcWithDomFallback, domWalkSource, type SnapshotSource, type SourceContext } from "./source.js";

/** Locator work is abandoned (snapshot returned without loc=) after this long. */
export const LOCATOR_DEADLINE_MS = 5000;

/** Default size (base64 chars) above which decode + render runs in a worker. */
export const DEFAULT_WORKER_THRESHOLD = 256 * 1024;

/** Same shape as `@wwt/protocol`'s `snapshotError` (kept local: this package has no runtime deps). */
function snapError(error_code: SnapshotErrorCode, message: string): SnapshotError {
  const e = new Error(message) as SnapshotError;
  e.error_code = error_code;
  return e;
}

const GONE = /session with given id not found|no target with given id|target closed|not attached|detached|websocket is not open|inspected target navigated or closed/i;

function mapCdpError(e: unknown, what: string): SnapshotError {
  if (e && typeof e === "object" && "error_code" in e) return e as SnapshotError;
  const msg = e instanceof Error ? e.message : String(e);
  if (GONE.test(msg)) return snapError("BTWIN_WEB_CONTENTS_UNAVAILABLE", `${what}: ${msg}`);
  return snapError("BTWIN_SNAPSHOT_FAILED", `${what}: ${msg}`);
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw snapError("BTWIN_SNAPSHOT_FAILED", "Snapshot aborted.");
}

/** Extra knobs (beyond the frozen {@link SnapshotEngineOptions}) for tests and benches. */
export interface WwtSnapshotEngineOptions extends SnapshotEngineOptions {
  /**
   * Tree source. Default: APC (S1) with the isolated-world DOM walk (S3) as fallback when APC fails.
   * `"apc"` = APC only (no fallback), `"dom"` = DOM walk only.
   */
  source?: SnapshotSource | "apc" | "dom";
  /** Worker pool size; default min(4, cores-1). */
  workerPoolSize?: number;
  /**
   * `"agent"` (default): escaped names/text/URLs plus state and visibility markers. `"compat"`: the SDK contract's text
   * byte for byte, for the golden comparisons with the vendor SDK only (see {@link RenderOptions.format}).
   */
  format?: SnapshotFormat;
  /**
   * Visually hidden main-document content (agent format): `"mark"` (default) adds `[hidden: …]`, `"exclude"`
   * leaves it out, `"off"` skips the check (no extra CDP calls).
   */
  hidden?: "mark" | "exclude" | "off";
  /**
   * Most characters of one snapshot's text (agent format; default {@link DEFAULT_SNAPSHOT_MAX_CHARS}, 0 = no cap). A
   * longer snapshot is cut at a whole line, refs past the cut are dropped, and one last line says how much was left
   * out and how to narrow it. A caller's `maxResultLength` can only lower it. Set by the user (daemon setting
   * `WWT_SNAPSHOT_MAX_CHARS`), never by a script.
   */
  maxChars?: number;
  /**
   * Most `href:` locators × anchors per snapshot (default {@link DEFAULT_LOCATOR_WORK_BUDGET}, 0 = no bound): the SDK
   * re-checks every locator in the page, which is slow on pages with thousands of links. Later refs then have no `loc=`.
   */
  locatorBudget?: number;
  /** `false` turns off `clickable` refs (reference-identical output, for parity tests). Default on. */
  clickables?: boolean;
  /**
   * `false` turns off `[inferred: close]` on icon-only controls (305 N1, see infer.ts; daemon setting
   * `WWT_INFER_NAMES=0`). Default on (agent format only).
   */
  inferNames?: boolean;
  /**
   * `false`: a snapshot over {@link maxChars} is cut at its end as before. Default on: long lists are folded to
   * their first items first, so the rest of the page still shows (305 N2; daemon setting `WWT_SNAPSHOT_FOLD=0`).
   */
  fold?: boolean;
}

/** Default {@link WwtSnapshotEngineOptions.maxChars}: about 20k tokens. */
export const DEFAULT_SNAPSHOT_MAX_CHARS = 80_000;

/** The last line of a cut snapshot (a `text` line, so the snapshot grammar holds). */
export function cutNotice(shown: number, total: number): string {
  return `text "[snapshot cut: ${shown} of ${total} characters shown. To see the rest, narrow it: close popups, take the default viewport snapshot or scroll, or snapshot one part with { scope: 'subtree', root: '@<ref>' }]"\n`;
}

/** Final text of one placeholder line (with its newline). */
type Fin = (line: string) => string;

/**
 * Cuts `content` (placeholder form, before {@link applyLocators}) so that its final text fits in `max` characters,
 * at a whole line. Returns the kept final text and the ref ids still in it (`clickable` refs are numbered after the
 * others, so ref ids are not in text order).
 */
function tailCut(lines: readonly string[], fin: Fin, total: number, max: number, kept: Set<number>, prefix = ""): string {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const f = fin(line);
    const notice = cutNotice(used + f.length, total).length;
    if (used + f.length + notice > max && out.length > 0) break;
    out.push(f);
    used += f.length;
    for (const m of line.matchAll(/\u0000LOC(\d+)\u0000/g)) kept.add(Number(m[1]));
  }
  return prefix + out.join("") + cutNotice(used, total);
}

/** Children shown per list when a snapshot is folded, tried from the most to the fewest. */
export const FOLD_STEPS = [40, 25, 15, 10, 6, 4] as const;

/** The line that replaces the items of a list past the first `keep` (a `text` line, so the grammar holds). */
export function foldMarker(indent: string, more: number, chars: number, parentRef: string | undefined): string {
  const how = parentRef ? `snapshot({ scope: 'subtree', root: '@${parentRef}' }) shows them` : "scroll to them and take the viewport snapshot";
  return `${indent}text "[+${more} more items here (${chars} characters) not shown: ${how}]"\n`;
}

/** The last line of a folded snapshot. */
export function foldNotice(keep: number, shown: number, total: number): string {
  return `text "[snapshot folded: lists longer than ${keep} items show their first ${keep}, ${shown} of ${total} characters shown. A list's '+N more items' line says how to see the rest]"\n`;
}

/**
 * Over the cap, long lists first: every node with more than `keep` children shows its first `keep` (with all that
 * is under them) and one line for the rest, `keep` going down {@link FOLD_STEPS} until the text fits. Then the page's
 * later parts (a result list under long filter lists) still show. When even the last step is too long, the folded
 * text is cut at its end as before.
 */
function fold(lines: readonly string[], fin: Fin, total: number, max: number): { content: string; keptRefs: Set<number> } | undefined {
  const n = lines.length;
  const depth = lines.map((l) => (/^ */.exec(l)![0].length >> 1));
  const kids: number[][] = Array.from({ length: n + 1 }, () => []);
  const stack: number[] = [];
  for (let i = 0; i < n; i++) {
    while (stack.length && depth[stack[stack.length - 1]!]! >= depth[i]!) stack.pop();
    kids[stack.length ? stack[stack.length - 1]! : n]!.push(i);
    stack.push(i);
  }
  const len = lines.map((l) => fin(l).length);
  const size = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) size[i] = len[i]! + kids[i]!.reduce((a, c) => a + size[c]!, 0);
  const refOf = (i: number) => (i < n ? /\[ref=(\d+)/.exec(lines[i]!)?.[1] : undefined);
  for (const keep of FOLD_STEPS) {
    const out: string[] = [];
    const kept = new Set<number>();
    let used = 0;
    let folded = false;
    const walk = (i: number) => {
      if (i < n) {
        out.push(i < n ? fin(lines[i]!) : "");
        used += len[i]!;
        for (const m of lines[i]!.matchAll(/\u0000LOC(\d+)\u0000/g)) kept.add(Number(m[1]));
      }
      const ch = kids[i]!;
      const shown = ch.length > keep + 1 ? keep : ch.length;
      for (let k = 0; k < shown; k++) walk(ch[k]!);
      if (shown < ch.length) {
        folded = true;
        const rest = ch.slice(shown);
        const chars = rest.reduce((a, c) => a + size[c]!, 0);
        const m = foldMarker("  ".repeat(depth[rest[0]!]!), rest.length, chars, refOf(i));
        out.push(m);
        used += m.length;
      }
    };
    walk(n);
    if (!folded) return undefined;
    const notice = foldNotice(keep, used, total);
    if (used + notice.length <= max) return { content: out.join("") + notice, keptRefs: kept };
    if (keep === FOLD_STEPS[FOLD_STEPS.length - 1]) {
      // Still too long: cut the folded text at its end (its lines are final text already).
      const finalLines = out.join("").split("\n");
      finalLines.pop();
      const keptCut = new Set<number>();
      const content = tailCut(finalLines, (l) => l + "\n", total, max, new Set());
      // Refs still in the cut text.
      for (const m of content.matchAll(/\[ref=(\d+)/g)) if (kept.has(Number(m[1]))) keptCut.add(Number(m[1]));
      return { content, keptRefs: keptCut };
    }
  }
  return undefined;
}

function capContent(
  content: string,
  locs: ReadonlyMap<number, string>,
  options: ReadonlyMap<number, string>,
  inferred: ReadonlyMap<number, string>,
  max: number,
  folding = true,
): { content: string; keptRefs: Set<number>; folded?: boolean } | undefined {
  const full = applyLocators(content, locs, options, inferred);
  if (max <= 0 || full.length <= max) return undefined;
  const lines = content.split("\n");
  lines.pop(); // trailing ""
  const fin: Fin = (line) => applyLocators(line + "\n", locs, options, inferred);
  if (folding) {
    const f = fold(lines, fin, full.length, max);
    if (f) return { ...f, folded: true };
  }
  const keptRefs = new Set<number>();
  return { content: tailCut(lines, fin, full.length, max, keptRefs), keptRefs };
}

export interface WwtSnapshotEngine extends SnapshotEngine {
  /** Stops decode workers. */
  close(): Promise<void>;
}

function renderOptions(opts: SnapshotOptions, format: SnapshotFormat, clickables: boolean): RenderOptions {
  const scope = opts.scope ?? "full_page";
  if (scope !== "full_page" && scope !== "only_within_viewport" && scope !== "subtree") {
    throw snapError("BTWIN_SNAPSHOT_FAILED", `Unknown snapshot scope: ${String(scope)}`);
  }
  if (scope === "subtree" && (typeof opts.root !== "number" || !Number.isInteger(opts.root))) {
    throw snapError("BTWIN_SNAPSHOT_FAILED", "scope 'subtree' requires a numeric root backendNodeId.");
  }
  return {
    scope,
    ...(scope === "subtree" ? { root: opts.root as number } : {}),
    ...(opts.interactiveOnly ? { interactiveOnly: true } : {}),
    ...(format === "compat" ? { format } : {}),
    ...(clickables ? {} : { clickables: false }),
  };
}

export function createSnapshotEngine(options: WwtSnapshotEngineOptions = {}): WwtSnapshotEngine {
  const threshold = options.workerThresholdBytes ?? DEFAULT_WORKER_THRESHOLD;
  const clickables = options.clickables !== false;
  const locatorBudget = options.locatorBudget === undefined ? DEFAULT_LOCATOR_WORK_BUDGET : Math.max(0, options.locatorBudget);
  const log = options.log;
  const format: SnapshotFormat = options.format === "compat" ? "compat" : "agent";
  const hiddenMode = format === "compat" ? "off" : (options.hidden ?? "mark");
  const maxChars = format === "compat" ? 0 : Math.max(0, options.maxChars ?? DEFAULT_SNAPSHOT_MAX_CHARS);
  const inferNames = format !== "compat" && options.inferNames !== false;
  const folding = options.fold !== false;
  const source: SnapshotSource =
    options.source === "apc" ? apcSource
    : options.source === "dom" ? domWalkSource
    : options.source ?? apcWithDomFallback((reason) => log?.("warn", `Page.getAnnotatedPageContent failed (${reason}); snapshots use the isolated-world DOM walk from now on when it fails`, { reason }));
  let pool: DecodePool | undefined;
  const worlds = new WorldCache();

  async function render(content: string, ropts: RenderOptions): Promise<RenderResult> {
    try {
      if (content.length < threshold) return decodeAndRender(content, ropts);
      pool ??= new DecodePool(options.workerPoolSize);
      return await pool.run(content, ropts);
    } catch (e) {
      if (e instanceof RenderError || (e as Error)?.name === "RenderError") throw snapError("BTWIN_SNAPSHOT_FAILED", (e as Error).message);
      throw snapError("BTWIN_SNAPSHOT_FAILED", `Snapshot decode failed: ${(e as Error)?.message ?? e}`);
    }
  }

  async function mainFrameId(cdp: CdpCall, ctx: SnapshotContext): Promise<string> {
    if (ctx.targetId) return ctx.targetId;
    const tree = await cdp("Page.getFrameTree", {}, ctx.pageSessionId);
    return tree.frameTree.frame.id as string;
  }

  async function capture(ctx: SnapshotContext, opts: SnapshotOptions = {}): Promise<SnapshotResult> {
    const ropts = renderOptions(opts ?? {}, format, clickables);
    const { cdp, signal } = ctx;
    checkAbort(signal);
    const t0 = performance.now();
    let payload;
    let frameId: Promise<string> | undefined;
    const sctx: SourceContext = { mainFrameId: () => (frameId ??= mainFrameId(cdp, ctx)), frameSessions: ctx.frameSessions };
    // Runs next to the tree fetch (same document state); a failure only drops the markers.
    const hiddenP =
      hiddenMode !== "off" && opts?.maxResultLength !== 1
        ? sctx
            .mainFrameId()
            .then((fid) => computeHidden(cdp, worlds, ctx.pageSessionId, fid))
            .catch((e: unknown) => {
              log?.("warn", "snapshot visibility check failed", { error: String((e as Error)?.message ?? e) });
              return { pairs: [] as Array<[number, string]>, total: 0 };
            })
        : undefined;
    try {
      try {
        payload = await source.fetch(cdp, ctx.pageSessionId, sctx);
      } catch (e) {
        // Chrome answers "Main frame not live" while a navigation commits; retry once.
        if (!/not live/i.test(String((e as Error)?.message))) throw e;
        await new Promise((r) => setTimeout(r, 100));
        checkAbort(signal);
        payload = await source.fetch(cdp, ctx.pageSessionId, sctx);
      }
    } catch (e) {
      throw mapCdpError(e, payload === undefined ? "Snapshot source" : "Page.getAnnotatedPageContent");
    }
    checkAbort(signal);
    const hid = hiddenP ? await hiddenP : undefined;
    if (hid?.pairs.length) {
      ropts.hidden = hid.pairs;
      if (hiddenMode === "exclude") ropts.hiddenMode = "exclude";
    }
    const t1 = performance.now();
    let rendered: RenderResult;
    if (payload.page) {
      try {
        rendered = renderApc(payload.page, ropts);
      } catch (e) {
        throw snapError("BTWIN_SNAPSHOT_FAILED", (e as Error).message);
      }
    } else {
      rendered = await render(payload.content, ropts);
    }
    checkAbort(signal);
    const t2 = performance.now();

    const wantLoc = !!opts.includeStableLocator && rendered.refs.length > 0;
    // The ownership probe (maxResultLength 1) needs no option lists.
    const wantOpt = opts.maxResultLength !== 1 && rendered.refs.some((r) => r.sel);
    const wantedDocs = new Set<number>();
    const wantInf = inferNames && opts.maxResultLength !== 1 && rendered.refs.some((r) => r.icon);
    for (const r of rendered.refs) if (r.doc > 0 || wantLoc || (wantOpt && r.sel) || (wantInf && r.icon)) wantedDocs.add(r.doc);
    let resolved = new Map<number, ResolvedDoc>();
    if (wantedDocs.size && ([...wantedDocs].some((d) => d > 0) || wantLoc || wantOpt || wantInf)) {
      try {
        resolved = await resolveDocs(cdp, rendered.docs, wantedDocs, ctx.pageSessionId, await mainFrameId(cdp, ctx), ctx.frameSessions);
      } catch (e) {
        throw mapCdpError(e, "Frame resolution");
      }
    }
    checkAbort(signal);
    let locs = new Map<number, string>();
    if (wantLoc) {
      const docs: LocatorDoc[] = [...resolved.values()].map((d) => ({ doc: d.doc, sessionId: d.sessionId, frameId: d.frameId }));
      try {
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`locators exceeded ${LOCATOR_DEADLINE_MS}ms`)), LOCATOR_DEADLINE_MS);
        });
        try {
          const stats = { anchors: 0 };
          locs = await Promise.race([computeLocators(cdp, worlds, rendered.refs, docs, stats), deadline]);
          const limited = limitHrefLocators(locs, rendered.refs, stats.anchors, locatorBudget);
          locs = limited.locs;
          if (limited.dropped) log?.("debug", "snapshot href locators limited", { dropped: limited.dropped, anchors: stats.anchors, budget: locatorBudget });
        } finally {
          clearTimeout(timer);
        }
      } catch (e) {
        // Locators are hints: a failure drops them instead of failing the snapshot.
        log?.("warn", "snapshot locators failed", { error: String((e as Error)?.message ?? e) });
      }
    }
    let options = new Map<number, string>();
    if (wantOpt) {
      const docs: LocatorDoc[] = [...resolved.values()].map((d) => ({ doc: d.doc, sessionId: d.sessionId, frameId: d.frameId }));
      let timer: NodeJS.Timeout | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`select options exceeded ${LOCATOR_DEADLINE_MS}ms`)), LOCATOR_DEADLINE_MS);
        });
        options = await Promise.race([computeOptions(cdp, worlds, rendered.refs, docs), deadline]);
      } catch (e) {
        // Option lists are hints: a failure drops them (the output is then the compat text).
        log?.("warn", "snapshot select options failed", { error: String((e as Error)?.message ?? e) });
      } finally {
        clearTimeout(timer);
      }
    }
    let inferred = new Map<number, string>();
    if (wantInf) {
      const docs: LocatorDoc[] = [...resolved.values()].map((d) => ({ doc: d.doc, sessionId: d.sessionId, frameId: d.frameId }));
      let timer: NodeJS.Timeout | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`inferred names exceeded ${LOCATOR_DEADLINE_MS}ms`)), LOCATOR_DEADLINE_MS);
        });
        inferred = await Promise.race([computeInferred(cdp, worlds, rendered.refs, docs), deadline]);
      } catch (e) {
        // Hints only: a failure drops them.
        log?.("warn", "snapshot inferred names failed", { error: String((e as Error)?.message ?? e) });
      } finally {
        clearTimeout(timer);
      }
    }
    // The user's cap; a caller's maxResultLength (> 1; 1 is the SDK's ownership probe) can only lower it.
    const asked = typeof opts.maxResultLength === "number" && opts.maxResultLength > 1 ? opts.maxResultLength : 0;
    const cap = maxChars && asked ? Math.min(maxChars, asked) : maxChars || 0;
    const capped = capContent(rendered.content, locs, options, inferred, cap, folding);
    const kept = capped ? rendered.refs.filter((r) => capped.keptRefs.has(r.refId)) : rendered.refs;
    const refs: SnapshotRef[] = kept.map((r) => {
      const ref: SnapshotRef = { refId: r.refId, backendNodeId: r.backendNodeId, role: r.role, name: r.name };
      const loc = locs.get(r.refId);
      if (loc && !CONTROL_CHARS.test(loc)) ref.loc = loc;
      if (r.doc > 0) {
        const d = resolved.get(r.doc);
        if (d) ref.frameId = d.frameId;
      }
      return ref;
    });
    const content = capped ? capped.content : applyLocators(rendered.content, locs, options, inferred);
    log?.("debug", "snapshot", {
      source: payload.via ?? source.name, bytes: payload.content.length, refs: refs.length, ...(hid ? { hidden: hid.pairs.length, hiddenTotal: hid.total } : {}),
      fetchMs: +(t1 - t0).toFixed(1), renderMs: +(t2 - t1).toFixed(1), totalMs: +(performance.now() - t0).toFixed(1),
    });
    return { content, refs };
  }

  return {
    capture,
    async close() {
      const p = pool;
      pool = undefined;
      await p?.close();
    },
  };
}
