/**
 * An empty read of a page that is still drawing (found on large Korean sites: a filter list read with
 * `page.evaluate` right after a search answered `[]` because the result page was still being built; the agent then
 * spent a turn waiting and reading again).
 *
 * When `page.evaluate` answers an empty list or an empty string, the worker asks the daemon (isolated world, read
 * only) whether the page is still being built: a document younger than {@link YOUNG_DOC_MS}, not `complete` yet, with
 * no text or only a loading line. A page that is not (an old, complete document with text) is really empty: the answer
 * goes back at once, nothing else is done. Otherwise the worker waits until the page is quiet (at most
 * {@link EMPTY_READ_WAIT_MS}); when it changed meanwhile (content, requests, another document), the same function runs
 * once more and its answer is returned, with one `[btwin]` line saying so. Any other answer (`undefined`, `null`,
 * `false`, `0`, an object), and every error, goes back untouched: a function that did something and returned nothing
 * is never run twice.
 *
 * `WWT_EMPTY_READ_RETRY=0` (alias `BTWIN_EMPTY_READ_RETRY`) turns it off.
 *
 * @module
 */

import { pageMark, settleWait } from "./action-diff.js";
import { refProbe } from "./read-probe.js";

/** Longest wait for a page that is still drawing (ms). */
export const EMPTY_READ_WAIT_MS = 2000;
/** A document this young (ms since it started) may still be drawing. */
export const YOUNG_DOC_MS = 3000;
/** Quiet time that counts as "done drawing" (ms). */
export const EMPTY_READ_QUIET_MS = 250;
/** Prefix of the printed line. */
export const EMPTY_READ_PREFIX = "[btwin] page.evaluate";

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

let sink: (line: string) => void = (line) => void process.stderr.write(`${line}\n`);

/** Replaces where the line goes (tests). */
export function setEmptyReadSink(next: ((line: string) => void) | undefined): void {
  sink = next ?? ((line) => void process.stderr.write(`${line}\n`));
}

function enabled(): boolean {
  return (process.env.WWT_EMPTY_READ_RETRY ?? process.env.BTWIN_EMPTY_READ_RETRY) !== "0";
}

/** An answer that may only mean "not drawn yet": an empty array or an empty (or blank) string. */
export function emptyRead(v: unknown): boolean {
  return (Array.isArray(v) && v.length === 0) || (typeof v === "string" && v.trim() === "");
}

/** Whether the page may still be drawing (see the module text). `false` when that cannot be read. */
export async function stillDrawing(page: unknown, now = Date.now()): Promise<{ drawing: boolean; doc?: number }> {
  const mark = await pageMark(page).catch(() => undefined);
  if (!mark) return { drawing: false };
  const state = (await refProbe(page as never, { op: "ready" }).catch(() => undefined)) as { text?: number; url?: string; ready?: string; loading?: boolean } | undefined;
  if (!state || (state.url !== "http:" && state.url !== "https:")) return { drawing: false, doc: mark.doc };
  const young = typeof mark.doc === "number" && now - mark.doc < YOUNG_DOC_MS;
  return { drawing: young || state.ready !== "complete" || !state.text || state.loading === true, doc: mark.doc };
}

/** `page.evaluate` with the one retry of an empty answer on a page that was still drawing. */
export function withEmptyReadRetry(original: AnyFunction): AnyFunction {
  const wrapped = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    const startedAt = Date.now();
    const first = await original.apply(this, args);
    if (!emptyRead(first) || !enabled()) return first;
    let again = false;
    try {
      const s = await stillDrawing(this);
      if (!s.drawing) return first;
      // Requests count from the start of the document when it is young (the page's own data requests), else from this call.
      const from = typeof s.doc === "number" && Date.now() - s.doc < YOUNG_DOC_MS ? s.doc : startedAt;
      const w = await settleWait(this, { capMs: EMPTY_READ_WAIT_MS, sinceMs: Date.now() - from, quietMs: EMPTY_READ_QUIET_MS, netCapMs: EMPTY_READ_WAIT_MS });
      again = !!w && (w.reacted === true || (typeof w.doc === "number" && typeof s.doc === "number" && w.doc !== s.doc));
    } catch {
      return first;
    }
    if (!again) return first;
    const second = await original.apply(this, args);
    sink(`${EMPTY_READ_PREFIX} answered ${Array.isArray(first) ? "[]" : '""'} while the page was still drawing; it ran once more after the page settled${emptyRead(second) ? " and is still empty" : ""}`);
    return second;
  };
  Object.defineProperty(wrapped, "name", { value: "evaluate" });
  Object.defineProperty(wrapped, "length", { value: original.length });
  return wrapped as AnyFunction;
}
