/**
 * Snapshot refs and empty snapshots (first-time agents on real sites).
 *
 * - **Stale refs.** After a `goto` or a click that changes the page, a ref from the earlier snapshot fails with the
 *   SDK's "Stale ref: @6; take a new snapshot". The worker remembers what each ref was (role and name, from the
 *   snapshot text it returned) and, on that error, looks in the current page (isolated world, read-only) for visible
 *   elements with the same role and name: exactly one → its selector is named; otherwise one line says to take a new
 *   snapshot after the page changed. Nothing is clicked for the agent (a different element could be hit).
 * - **Empty snapshots.** A page that draws after `load` (an SPA, a live quote page) gives a snapshot of only `root`.
 *   When a snapshot names almost nothing and the page has no visible text yet (or only a loading line such as
 *   "Please wait a moment" in Korean), the worker waits for text (at most
 *   {@link SNAPSHOT_WAIT_MS}) and takes it again; still empty → one line says how to wait. A snapshot with content is
 *   returned as is, without any extra call.
 *
 * `WWT_SNAPSHOT_WAIT=0` turns the wait off; `WWT_STALE_REF_HINT=0` turns the ref hint off.
 *
 * Both look at the page through the daemon's `ref` read probe (`refProbe`), never the SDK's `page.cdp`: every call of that
 * drops all snapshot refs, so a hint for one stale ref made the other, still valid, refs stale too (intermittent
 * "Page refs across rounds: resume" failure in the upstream E2E).
 *
 * @module
 */
import { forgetBaselines } from "./snapshot-delta.js";
import { CLICKABLE } from "@wwt/protocol";
import { refProbe } from "./read-probe.js";

/** Longest wait for an empty page to get text (ms). */
export const SNAPSHOT_WAIT_MS = 2500;
const POLL_MS = 150;

type CdpPage = { cdp?: (method: string, params?: Record<string, unknown>) => Promise<unknown> };

/** What a ref was when its snapshot was taken. */
export interface RefInfo {
  role: string;
  name: string;
}

const REFS = new WeakMap<object, Map<string, RefInfo>>();

const unquote = (s: string) => s.replace(/\\(.)/g, "$1");

/** Reads `role "name" [ref=N, …]` lines (a name on the line or on the first deeper `text "…"` line). */
export function parseSnapshotRefs(text: string): Map<string, RefInfo> {
  const out = new Map<string, RefInfo>();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = /^(\s*)([A-Za-z][\w-]*)(?:\s+"((?:[^"\\]|\\.)*)")?(?:\s*\[(?!ref=)[^\]\n]*\])*\s*\[ref=([^,\]\s]+)/.exec(line);
    if (!m) continue;
    const [, indent, role, inline, ref] = m;
    let name = inline !== undefined ? unquote(inline) : "";
    if (!name) {
      for (let j = i + 1; j < lines.length && j < i + 4; j++) {
        const next = lines[j]!;
        const ind = /^(\s*)/.exec(next)![1]!.length;
        if (ind <= indent!.length) break;
        const t = /^\s*text\s+"((?:[^"\\]|\\.)*)"/.exec(next);
        if (t) {
          name = unquote(t[1]!);
          break;
        }
      }
    }
    out.set(ref!, { role: role!, name });
  }
  return out;
}

/** Remembers the refs of a snapshot the page returned. */
export function rememberSnapshot(page: object, result: unknown): void {
  const text = typeof result === "string" ? result : typeof (result as { text?: unknown })?.text === "string" ? (result as { text: string }).text : undefined;
  if (!text || !text.includes("[ref=")) return;
  let map = REFS.get(page);
  if (!map) REFS.set(page, (map = new Map()));
  for (const [k, v] of parseSnapshotRefs(text)) map.set(k, v);
  if (map.size > 5000) for (const k of Array.from(map.keys()).slice(0, map.size - 5000)) map.delete(k);
}

/** One line after the stale-ref text when nothing better is known. */
export const STALE_REF_NEXT =
  "after a goto or a click that changes the page, refs from the earlier snapshot no longer work: take page.snapshot() again and use its new refs, or use a selector";

function setMessage(error: object, message: string): void {
  const old = (error as { message?: unknown }).message;
  const stack = (error as { stack?: unknown }).stack;
  Object.defineProperty(error, "message", { value: message, writable: true, configurable: true, enumerable: false });
  if (typeof stack === "string" && typeof old === "string") Object.defineProperty(error, "stack", { value: stack.replace(old, message), writable: true, configurable: true, enumerable: false });
}

/**
 * "Stale ref: @N; take a new snapshot" gets what @N was and, when the current page has exactly one visible element
 * with that role and name, its selector (`staleRef` holds `{ ref, role, name, selector }`).
 */
export async function explainStaleRef(error: unknown, page: CdpPage, action: string): Promise<unknown> {
  const e = error as { message?: unknown } | undefined;
  if (!e || typeof e !== "object" || typeof e.message !== "string" || process.env.WWT_STALE_REF_HINT === "0") return error;
  const m = /Stale ref: @([^;\s]+); take a new snapshot/.exec(e.message);
  if (!m) return error;
  const ref = m[1]!;
  // the agent's view of the refs is off on this tab: its next delta snapshot is the whole tree.
  try {
    const t = (page as { targetId?: unknown }).targetId;
    if (typeof t === "string" && t) forgetBaselines(t);
  } catch {
    /* no target id */
  }
  const info = REFS.get(page as object)?.get(ref);
  let hint = STALE_REF_NEXT;
  let selector: string | null = null;
  // A clickable name cut at 80 characters ("…") is not the element's whole text: no lookup.
  if (info?.name && !(info.role === CLICKABLE && info.name.endsWith("…"))) {
    try {
      const found = (await refProbe(page, { op: "find", role: info.role, name: info.name })) as { count?: number; selector?: string | null } | undefined;
      const was = `@${ref} was ${info.role} ${JSON.stringify(info.name)}`;
      if (found?.count === 1 && found.selector) {
        selector = found.selector;
        hint = `${was}; this page has one ${info.role} ${JSON.stringify(info.name)}: page.${action}(${JSON.stringify(selector)}) (check it is the one you mean, or take a new snapshot)`;
      } else if (typeof found?.count === "number") {
        hint = `${was}; this page has ${found.count === 0 ? "none" : `${found.count} of them`}; ${STALE_REF_NEXT}`;
      }
    } catch {
      /* keep the plain next step */
    }
  }
  try {
    setMessage(e, `${e.message}. ${hint}`);
    Object.defineProperty(e, "staleRef", { value: { ref, ...(info ?? {}), selector }, writable: true, configurable: true, enumerable: true });
  } catch {
    /* frozen */
  }
  return error;
}

/**
 * A snapshot that names almost nothing visible (only `root` and a line or two). Lines marked `[hidden: …]` do not
 * count (an airline home page right after `goto` was `root`, one empty `clickable` and 60 hidden
 * images under a hidden chat button, so the snapshot did not look empty and was returned before the page drew).
 */
export function snapshotLooksEmpty(text: string): boolean {
  // The page/space header (`[p1 "title" | space "name"(1): …]`) and other bracketed notes are not page content.
  const body = text
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("[") && !/\[hidden: [^\]]*\]/.test(l))
    .join("\n");
  const named = (body.match(/"(?:[^"\\]|\\.)+"/g) ?? []).length;
  const refs = (body.match(/\[ref=/g) ?? []).length;
  return named <= 2 && refs <= 2;
}

/** Line added when the snapshot stayed empty. */
export const EMPTY_SNAPSHOT_NOTE =
  "[the page may still be drawing (no visible text yet): await page.waitForFunction(() => document.body && document.body.innerText.trim().length > 0), then take the snapshot again]";


type SnapshotFn = (this: CdpPage, ...args: unknown[]) => unknown;

/** `page.snapshot` with the short wait for a page that is still drawing, and the refs remembered. */
export function withSnapshotWait(original: SnapshotFn): SnapshotFn {
  return async function (this: CdpPage, ...args: unknown[]): Promise<unknown> {
    let result = await original.apply(this, args);
    const textOf = (r: unknown) => (typeof r === "string" ? r : typeof (r as { text?: unknown })?.text === "string" ? (r as { text: string }).text : undefined);
    let text = textOf(result);
    if (text !== undefined && snapshotLooksEmpty(text) && process.env.WWT_SNAPSHOT_WAIT !== "0") {
      let state: { text?: number; url?: string; ready?: string; loading?: boolean } | undefined;
      try {
        state = (await refProbe(this, { op: "ready" })) as typeof state;
      } catch {
        state = undefined;
      }
      // A page whose only text is a loading line ("Please wait a moment" in Korean) is still drawing too.
      if (state && (state.url === "http:" || state.url === "https:") && (!state.text || state.loading)) {
        const deadline = Date.now() + SNAPSHOT_WAIT_MS;
        let drew = false;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, POLL_MS));
          try {
            state = (await refProbe(this, { op: "ready" })) as typeof state;
          } catch {
            break;
          }
          if (state?.text && !state.loading) {
            drew = true;
            break;
          }
        }
        if (drew) {
          await new Promise((r) => setTimeout(r, POLL_MS)); // let the first paint finish
          result = await original.apply(this, args);
          text = textOf(result);
        }
        if (text !== undefined && snapshotLooksEmpty(text) && !drew) {
          const note = `${text.replace(/\s+$/, "")}\n${EMPTY_SNAPSHOT_NOTE}`;
          result = typeof result === "string" ? note : { ...(result as object), text: note };
          text = note;
        }
      }
    }
    rememberSnapshot(this, result);
    // 305 N2: a cut or folded snapshot says so at its end, but a script that keeps only some lines (a filter for
    // product cards) never sees that line. One line on stderr says it whatever the script prints.
    const told = text !== undefined ? cutOrFoldNote(text) : undefined;
    if (told) process.stderr.write(`${told}\n`);
    return result;
  };
}

/** The `[btwin]` line for a snapshot that was cut or folded (its last line says how), or undefined. */
export function cutOrFoldNote(text: string): string | undefined {
  const tail = text.slice(-600);
  const folded = /\[snapshot folded: lists longer than (\d+) items show their first \d+, (\d+) of (\d+) characters shown/.exec(tail);
  if (folded) return `[btwin] page.snapshot was too long (${folded[3]} characters): lists longer than ${folded[1]} items show only their first ${folded[1]}; a "+N more items here" line in it says how to see the rest`;
  const cut = /\[snapshot cut: (\d+) of (\d+) characters shown/.exec(tail);
  if (cut) return `[btwin] page.snapshot was cut at ${cut[1]} of ${cut[2]} characters: what comes later in the page is not in it (see its last line)`;
  return undefined;
}
