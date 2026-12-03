/**
 * Installs the Page compatibility layer on the SDK's `Page` prototype:
 * adds the guard methods and turns "target gone" failures into
 * Playwright's `Target page, context or browser has been closed`.
 *
 * The SDK does not export `Page`, so the prototype is discovered from the first
 * `TaskSpace.page()` handle (lazy, creates nothing). Task-space helpers on
 * `globalThis` are wrapped for that; call {@link installPageAugment} again after
 * every `installSdk` (it redefines the helpers). Idempotent.
 *
 * @module
 */

import { guardSpaceName } from "./space-names.js";
import { installHelpAliases, patchPagePaths, patchTaskPrototype } from "./agent-help.js";
import { PAGE_COMPAT_METHODS } from "./page-methods.js";
import { LIGHT_READ_KEY, lightRead } from "./structure.js";
import { explainStaleRef, withSnapshotWait } from "./refs.js";
import { withEmptyReadRetry } from "./empty-read.js";
import { refProbe } from "./read-probe.js";
import { pageMark, probeLayers, waitForSettled, withActionDiff } from "./action-diff.js";
import { formatLayers, layersByDefault, readLayers, setLayersProbe } from "./layers.js";
import { baselineKey, deltaAnswer, deltaRequest, notePageCall, unchangedAnswer } from "./snapshot-delta.js";

export * from "./page-methods.js";
export * from "./agent-help.js";
export * from "./refs.js";
export * from "./action-diff.js";
export * from "./snapshot-delta.js";
export * from "./layers.js";

setLayersProbe(probeLayers);

/** Text Playwright uses when the page, context or browser is gone. */
export const CLOSED_MESSAGE = "Target page, context or browser has been closed";

const AUGMENTED = Symbol.for("wwt.pageAugmented");
const WRAPPED_HELPER = Symbol.for("wwt.helperWrapped");
const CLOSED_HANDLES = new WeakSet<object>();
const CLOSED_ERROR = Symbol.for("wwt.closedError");

/** Task-space helpers whose result is (or leads to) a `TaskSpace`. */
const TASK_HELPERS = ["taskSpace", "useOrCreateTaskSpace", "newTaskSpace", "claimTaskSpace", "takeOverTaskSpace"] as const;

/** Error codes that mean "the target / Space is gone". */
const GONE_CODES = new Set(["BTWIN_TASK_SPACE_NOT_FOUND", "BTWIN_WEB_CONTENTS_UNAVAILABLE"]);
const GONE_PATTERN =
  /target closed|no target with given id|session with given id not found|inspected target navigated or closed|has been closed|target page, context or browser|execution context was destroyed.*closed|cannot find context with specified id/i;

/** Codes that mean the whole browser (or the daemon link) is gone, not just one tab. */
const BROWSER_GONE_CODES = new Set(["BTWIN_BROWSER_UNAVAILABLE", "BTWIN_CDP_CHANNEL_UNAVAILABLE", "BTWIN_TASK_HOST_DISCONNECTED"]);
const BROWSER_GONE_PATTERN = /browser has (been closed|disconnected)|browser closed|chrome (has )?(exited|crashed)/i;

/** Text Playwright uses when the whole browser is gone. Embedding apps classify it as `browser_gone`. */
export const BROWSER_CLOSED_MESSAGE = "Browser has been closed";

/** True when the whole browser (not one tab) went away. */
export function isBrowserGoneError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { message?: unknown; error_code?: unknown; code?: unknown };
  const code = typeof e.error_code === "string" ? e.error_code : typeof e.code === "string" ? e.code : "";
  if (BROWSER_GONE_CODES.has(code)) return true;
  return typeof e.message === "string" && BROWSER_GONE_PATTERN.test(e.message) && !/target page, context or browser/i.test(e.message);
}

/** True when `error` looks like "the tab / browser went away". */
export function isTargetGoneError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (isBrowserGoneError(error)) return true;
  const e = error as { message?: unknown; error_code?: unknown; code?: unknown };
  const code = typeof e.error_code === "string" ? e.error_code : typeof e.code === "string" ? e.code : "";
  if (GONE_CODES.has(code)) return true;
  return typeof e.message === "string" && GONE_PATTERN.test(e.message);
}

/**
 * Wraps `error` as the Playwright closed-target error; keeps `error_code` and the original as `cause`.
 * @param method Page method name for the message prefix.
 * @param error Original error.
 */
export function toClosedError(method: string, error?: unknown): Error {
  const original = error as { error_code?: unknown; code?: unknown } | undefined;
  const browserGone = isBrowserGoneError(error);
  let text = browserGone ? BROWSER_CLOSED_MESSAGE : CLOSED_MESSAGE;
  // Keep the SDK's own words after the Playwright text: embedding apps match the
  // Playwright prefix, SDK-based callers match e.g. "page p2 was closed".
  const said = typeof (error as { message?: unknown } | undefined)?.message === "string" ? String((error as { message: string }).message).split("\n")[0].trim() : "";
  if (!browserGone && said && !said.toLowerCase().includes(CLOSED_MESSAGE.toLowerCase())) text += ` (${said.slice(0, 200)})`;
  const wrapped = new Error(`page.${method}: ${text}`, error ? { cause: error } : undefined) as Error & { error_code?: string; code?: string };
  const code = typeof original?.error_code === "string" ? original.error_code : typeof original?.code === "string" ? original.code : undefined;
  Object.defineProperty(wrapped, CLOSED_ERROR, { value: true });
  if (code) {
    wrapped.error_code = code;
    wrapped.code = code;
  }
  return wrapped;
}

function isClosedError(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as Record<symbol, unknown>)[CLOSED_ERROR] === true;
}

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

/** The SDK's give-up text when it could not scroll an element into reach (also on its own time-out). */
export const NOT_VISIBLE_TEXT = "element is not visible in the viewport";

/** Source of the daemon's "what covers it" hint (`ActionHintRequestMessage`); set by the worker. */
let actionHintSource: (() => Promise<{ text?: string; at?: number } | undefined>) | undefined;

/** Installs (or removes) the hint source used by {@link explainNotVisible}. */
export function setActionHintSource(source: typeof actionHintSource): void {
  actionHintSource = source;
}

/**
 * An action that failed with the SDK's "element is not visible in the viewport" gets the daemon's reason when it read
 * one during this action (a popup over the element or its scroll box): the text is replaced in `message` (error class,
 * `error_code` and stack frames stay), and `obstruction` holds the reason. Otherwise the error is returned as is.
 */
export async function explainNotVisible(error: unknown, startedAt: number): Promise<unknown> {
  const e = error as { message?: unknown; obstruction?: unknown } | undefined;
  if (!actionHintSource || !e || typeof e !== "object" || typeof e.message !== "string" || !e.message.includes(NOT_VISIBLE_TEXT)) return error;
  let hint: { text?: string; at?: number } | undefined;
  try {
    hint = await actionHintSource();
  } catch {
    return error;
  }
  if (!hint?.text || typeof hint.at !== "number" || hint.at < startedAt) return error;
  try {
    const message = e.message.replace(NOT_VISIBLE_TEXT, hint.text);
    const stack = (error as { stack?: unknown }).stack;
    Object.defineProperty(error, "message", { value: message, writable: true, configurable: true, enumerable: false });
    if (typeof stack === "string") Object.defineProperty(error, "stack", { value: stack.replace(e.message as string, message), writable: true, configurable: true, enumerable: false });
    Object.defineProperty(error, "obstruction", { value: hint.text, writable: true, configurable: true, enumerable: true });
  } catch {
    /* frozen error: keep it */
  }
  return error;
}

/** Marker of the daemon's early failure of a blocked action (`blocked.ts` in the daemon). */
export const BLOCKED_MARK = "[wwt-blocked]";

const subjectOf = (target: unknown): string => {
  if (typeof target !== "string") return "target";
  return /^(text=|loc=|css=|xpath=|@)|:has-text\(|:text-is\(|>>/.test(target) ? `Locator ${target}` : `Selector ${target}`;
};

function rewrite(error: object, message: string, extra: Record<string, unknown>): void {
  const old = (error as { message?: unknown }).message;
  const stack = (error as { stack?: unknown }).stack;
  Object.defineProperty(error, "message", { value: message, writable: true, configurable: true, enumerable: false });
  if (typeof stack === "string" && typeof old === "string") {
    const at = stack.indexOf("\n    at ");
    Object.defineProperty(error, "stack", { value: `Error: ${message}${at >= 0 ? stack.slice(at) : ""}`, writable: true, configurable: true, enumerable: false });
  }
  for (const [k, v] of Object.entries(extra)) Object.defineProperty(error, k, { value: v, writable: true, configurable: true, enumerable: v !== undefined });
}

/** Fallback data in the daemon's early failure (see `blocked.ts` in the daemon). */
const FALLBACK_MARK = "[wwt-fallback]";
const FALLBACK_END = "[/wwt-fallback]";
const FALLBACK = Symbol("wwt.fallback");

/** What the worker may do instead of a blocked action. */
export type BlockedFallback =
  | { kind: "label"; label: string; labelText: string; input: string; type: "checkbox" | "radio"; checked: boolean }
  | { kind: "hover"; owner?: string; x?: number; y?: number; ownerText: string };

/**
 * Which fallbacks are on: a hidden check box / radio's label (default on, `WWT_FALLBACK_LABEL=0` off), the item that
 * opens a closed hover menu (default off, `WWT_FALLBACK_HOVER=1` on). `WWT_BLOCKED=0` turns both off.
 */
export function fallbacksEnabled(env: Readonly<Record<string, string | undefined>> = process.env): { label: boolean; hover: boolean } {
  const all = env.WWT_BLOCKED !== "0";
  return { label: all && env.WWT_FALLBACK_LABEL !== "0", hover: all && env.WWT_FALLBACK_HOVER === "1" };
}

type FallbackPage = CdpPage & {
  click?: (selector: string, options?: unknown) => Promise<unknown>;
  hover?: (selector: string, options?: unknown) => Promise<unknown>;
  mouse?: { move?: (x: number, y: number) => Promise<unknown> };
};

/** Reads `input.checked` of a selector in a fresh isolated world (page scripts cannot see or hook it). */
async function checkedOf(page: CdpPage, selector: string): Promise<boolean | undefined> {
  const v = await refProbe(page, { op: "checked", selector });
  return typeof v === "boolean" ? v : undefined;
}

let fallbackDepth = 0;

/** Longest wait for the page after a label click that did not set the box at once (ms; a filter that reloads the list). */
export const LABEL_SETTLE_MS = 2000;
const LABEL_POLL_MS = 150;

/**
 * Takes the fallback the daemon offered for a blocked action, when it is on. Resolves `true` when the action is done
 * that way (a line on stderr says what was done instead), `false` to keep the original error.
 * - label: `click` / `tap` / `check` / `uncheck` on a hidden check box or radio clicks its label; afterwards the input
 *   must be in the wanted state (toggled for click, checked / unchecked for check / uncheck, checked for a radio).
 * - hover: the item that opens the closed menu is hovered, then the same action runs once more.
 */
export async function takeFallback(error: unknown, name: string, args: unknown[], page: FallbackPage, original: (...a: unknown[]) => unknown): Promise<boolean> {
  const fb = (error as Record<symbol, unknown> | undefined)?.[FALLBACK] as BlockedFallback | undefined;
  if (!fb || fallbackDepth > 0) return false;
  const on = fallbacksEnabled();
  fallbackDepth++;
  try {
    if (fb.kind === "label" && on.label && ["click", "tap", "check", "uncheck"].includes(name) && typeof page.click === "function") {
      const want = name === "check" ? true : name === "uncheck" ? false : fb.type === "radio" ? true : !fb.checked;
      const box = fb.type === "radio" ? "radio button" : "check box";
      const before = fb.checked !== want ? await pageMark(page).catch(() => undefined) : undefined;
      const clickedAt = Date.now();
      if (fb.checked !== want) await page.click(fb.label);
      let now = await checkedOf(page, fb.input).catch(() => undefined);
      let changed: string | undefined;
      if (now !== want && before) {
        // A filter label that reloads the list (a large Korean shop's "free shipping") left the old box
        // unchecked and checked the new page's box. Read again for a while (the page may start loading a moment
        // after the click) before calling it a failure.
        const deadline = clickedAt + LABEL_SETTLE_MS;
        while (now !== want && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, LABEL_POLL_MS));
          const after = await pageMark(page).catch(() => undefined);
          if (after && (after.url !== before.url || (after.doc !== undefined && after.doc !== before.doc))) changed = after.url !== before.url ? `URL ${before.url} → ${after.url}` : "the page loaded again";
          now = await checkedOf(page, fb.input).catch(() => undefined);
          // A new page without the box: give it the rest of the time to draw, then stop.
          if (changed && now !== undefined) break;
        }
      }
      if (now !== want) {
        const state = now ? "checked" : now === false ? "not checked" : "unknown";
        if (changed && now === undefined) {
          // The page changed and the box cannot be read (a new page without it): the click probably did its work;
          // an error would make the agent click again and undo it.
          process.stderr.write(`[btwin] page.${name}: clicked label ${JSON.stringify(fb.labelText)} (${fb.label}) instead of the hidden ${box} ${fb.input}; then ${changed}, and the ${box} is not on the page now: the click may have been applied, read the page to check before clicking again\n`);
          return true;
        }
        // Say that the label was clicked: the page saw a click.
        const m = (error as { message?: unknown }).message;
        if (typeof m === "string") rewrite(error as object, `${m}; clicked its label ${fb.label} instead${changed ? ` (then ${changed})` : ""}, but the ${box} is ${state} (wanted ${want ? "checked" : "not checked"})`, {});
        return false;
      }
      process.stderr.write(`page.${name}: clicked label ${JSON.stringify(fb.labelText)} (${fb.label}) instead of the hidden ${box} ${fb.input}${changed ? `; then ${changed}, and the ${box} is ${want ? "checked" : "not checked"} as wanted` : ""}\n`);
      return true;
    }
    if (fb.kind === "hover" && on.hover && ["click", "dblclick", "tap", "hover"].includes(name)) {
      if (fb.owner && typeof page.hover === "function") await page.hover(fb.owner);
      else if (typeof fb.x === "number" && typeof fb.y === "number" && typeof page.mouse?.move === "function") await page.mouse.move(fb.x, fb.y);
      else return false;
      await original.apply(page, args);
      process.stderr.write(`page.${name}: hovered ${fb.owner ?? `(${fb.x}, ${fb.y})`}${fb.ownerText ? ` (${JSON.stringify(fb.ownerText)})` : ""} to open its menu first\n`);
      return true;
    }
  } catch {
    return false;
  } finally {
    fallbackDepth--;
  }
  return false;
}

/**
 * The daemon failed a blocked action early (same reason for a while, with a next step): the CDP error it used becomes
 * "`page.<name>` failed after N ms: <Selector|Locator> … cannot receive input; <reason>", with `blocked` holding the
 * reason. Anything else is returned as is.
 */
export function explainBlocked(error: unknown, name: string, target: unknown, startedAt: number): unknown {
  const e = error as { message?: unknown; error_code?: unknown } | undefined;
  if (!e || typeof e !== "object" || typeof e.message !== "string") return error;
  const i = e.message.indexOf(BLOCKED_MARK);
  if (i < 0) return error;
  const m = /^\s*\d+\s+([\s\S]*)$/.exec(e.message.slice(i + BLOCKED_MARK.length));
  let rest = m?.[1] ?? "";
  let fallback: BlockedFallback | undefined;
  if (rest.startsWith(FALLBACK_MARK)) {
    const end = rest.indexOf(FALLBACK_END);
    try {
      fallback = JSON.parse(rest.slice(FALLBACK_MARK.length, end)) as BlockedFallback;
    } catch {
      fallback = undefined;
    }
    rest = end >= 0 ? rest.slice(end + FALLBACK_END.length) : rest;
  }
  const reason = rest.replace(/; expression: [\s\S]*$/, "").replace(/\s*\(code -?\d+\)\s*$/, "").trim();
  if (!reason) return error;
  try {
    rewrite(e, `page.${name} failed after ${Date.now() - startedAt}ms: ${subjectOf(target)} cannot receive input; ${reason}`, {
      blocked: reason,
      ...(e.error_code === "BTWIN_CDP_SEND_FAILED" ? { error_code: undefined } : {}),
    });
    if (fallback) Object.defineProperty(e, FALLBACK, { value: fallback, configurable: true, enumerable: false });
  } catch {
    /* frozen error: keep it */
  }
  return error;
}

/**
 * A role locator that matched nothing (`loc=role:<role>[name="…"]`): when visible elements show that name without
 * the role (a `<div>` styled as a button, a page-drawn check box), the message names them and what to use instead.
 */
export async function explainNoRole(error: unknown, page: CdpPage): Promise<unknown> {
  const e = error as { message?: unknown } | undefined;
  if (!e || typeof e !== "object" || typeof e.message !== "string" || typeof page?.cdp !== "function" || process.env.WWT_BLOCKED === "0") return error;
  const m = /Locator loc=role:([a-z]+)\[name(\*?)="((?:[^"\\]|\\.)*)"\] matched 0 elements/.exec(e.message);
  if (!m) return error;
  const [, role, star, rawName] = m;
  const name = rawName!.replace(/\\(.)/g, "$1");
  try {
    const found = (await refProbe(page, { op: "noRole", role: role!, name, substring: star === "*" })) as Array<{ tag: string; role: string; sel: string | null; text: string }> | undefined;
    if (!Array.isArray(found) || !found.length) return error;
    const list = found.map((f) => `${f.tag}${f.role ? ` (role ${f.role})` : " (no role)"}`).join(", ");
    const use = found[0]!.sel ? `page.click(${JSON.stringify(found[0]!.sel)}) or ` : "";
    const hint = `no element has role "${role}" with that name, but ${found.length} visible element${found.length > 1 ? "s" : ""} show${found.length > 1 ? "" : "s"} ${JSON.stringify(name)}: ${list}; use ${use}page.click(${JSON.stringify("text=" + name)})`;
    const at = e.message.indexOf(" matched 0 elements");
    const end = e.message.indexOf(".", at + 1);
    const message = `${e.message.slice(0, end >= 0 ? end : e.message.length)}; ${hint}.${end >= 0 ? e.message.slice(end + 1) : ""}`;
    rewrite(e, message, { noRole: hint });
  } catch {
    /* keep the SDK's text */
  }
  return error;
}

/** Page actions whose SDK failure can be "element is not visible in the viewport". */
const ELEMENT_ACTIONS: ReadonlySet<string> = new Set(["click", "dblclick", "hover", "fill", "press", "focus", "selectOption", "setInputFiles", "dragAndDrop", "check", "uncheck", "tap", "type"]);

function wrapForClosed(name: string, original: AnyFunction): AnyFunction {
  const wrapped = function (this: object, ...args: unknown[]): unknown {
    if (CLOSED_HANDLES.has(this) && name !== "close") {
      // Same words as the SDK for a closed label (SDK-based callers match "page p2 was closed").
      const label = (this as { label?: unknown }).label;
      return Promise.reject(toClosedError(name, typeof label === "string" && label ? new Error(`page ${label} was closed`) : undefined));
    }
    let result: unknown;
    const startedAt = Date.now();
    try {
      result = original.apply(this, args);
    } catch (error) {
      throw isTargetGoneError(error) && !isClosedError(error) ? toClosedError(name, error) : error;
    }
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      const promise = result as Promise<unknown>;
      return promise.then(
        (value) => {
          if (name === "close") CLOSED_HANDLES.add(this);
          return value;
        },
        async (error: unknown) => {
          if (isClosedError(error)) throw error;
          if (CLOSED_HANDLES.has(this) || isTargetGoneError(error)) throw toClosedError(name, error);
          await explainStaleRef(error, this as CdpPage, name);
          if (!ELEMENT_ACTIONS.has(name)) throw error;
          explainBlocked(error, name, args[0], startedAt);
          if (await takeFallback(error, name, args, this as FallbackPage, original)) return undefined;
          await explainNoRole(error, this as CdpPage);
          throw await explainNotVisible(error, startedAt);
        },
      );
    }
    return result;
  };
  Object.defineProperty(wrapped, "name", { value: name });
  Object.defineProperty(wrapped, "length", { value: original.length });
  return wrapped as AnyFunction;
}

/**
 * Notice put on a `page.goto()` receipt (and printed once to stderr) when the page loaded but still
 * shows no title and no visible text — a site that renders after `load` (seen in evaluations:
 * a shop page's title was empty for ~3 s and the first read of the body came back empty). `goto`
 * itself is unchanged (it waits for `load`, as documented); this only says what to do next.
 */
export const EMPTY_PAGE_NOTICE =
  "page.goto: notice, not a failure: the page loaded but has no title and no visible text yet; the site is probably still drawing. " +
  "Next: await page.waitForFunction(() => document.body && document.body.innerText.trim().length > 0), then read or snapshot it.";

/** Isolated-world probe (page scripts cannot see or hook it): title and visible-text length. */
const CONTENT_PROBE = "({ title: document.title, text: document.body ? document.body.innerText.trim().length : 0, url: location.protocol })";

type CdpPage = { cdp?: (method: string, params?: Record<string, unknown>) => Promise<unknown> };

/**
 * Whether a Page that just finished `goto` is still empty (http/https only; any probe failure → false).
 * Runs in a fresh isolated world through the Page's own CDP session.
 */
export async function pageLooksEmpty(page: CdpPage): Promise<boolean> {
  if (typeof page.cdp !== "function") return false;
  // `WWT_GOTO_CONTENT_CHECK=0` turns the probe off.
  const env = process.env.WWT_GOTO_CONTENT_CHECK;
  if (env === "0" || env === "off") return false;
  try {
    const tree = (await page.cdp("Page.getFrameTree")) as { frameTree?: { frame?: { id?: string } } };
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) return false;
    const world = (await page.cdp("Page.createIsolatedWorld", { frameId, worldName: "wwt-content-check" })) as { executionContextId?: number };
    if (typeof world?.executionContextId !== "number") return false;
    const r = (await page.cdp("Runtime.evaluate", { contextId: world.executionContextId, expression: CONTENT_PROBE, returnByValue: true })) as {
      result?: { value?: { title?: string; text?: number; url?: string } };
    };
    const v = r?.result?.value;
    if (!v || (v.url !== "http:" && v.url !== "https:")) return false;
    return !v.title && !v.text;
  } catch {
    return false;
  }
}

function withEmptyNotice(original: AnyFunction): AnyFunction {
  return async function (this: CdpPage, ...args: unknown[]): Promise<unknown> {
    const receipt = await original.apply(this, args);
    if (await pageLooksEmpty(this)) {
      // `[btwin]` like every other line the worker adds (the old `[wwt]` line was read past).
      process.stderr.write(`[btwin] ${EMPTY_PAGE_NOTICE}\n`);
      if (receipt && typeof receipt === "object") return { ...(receipt as object), notice: EMPTY_PAGE_NOTICE };
      return { notice: EMPTY_PAGE_NOTICE };
    }
    return receipt;
  } as AnyFunction;
}

/** Page calls that cannot change the page or the SDK's refs (the snapshot delta's cheap "unchanged" stays valid). */
const UNCOUNTED_CALLS: ReadonlySet<string> = new Set(["snapshot", "url", "title", "screenshot", "isClosed", "waitForSettled", "layers"]);

function countCalls(name: string, fn: AnyFunction): AnyFunction {
  const wrapped = function (this: object, ...args: unknown[]): unknown {
    notePageCall(this);
    return fn.apply(this, args);
  };
  Object.defineProperty(wrapped, "name", { value: name });
  Object.defineProperty(wrapped, "length", { value: fn.length });
  return wrapped as AnyFunction;
}

/**
 * `page.snapshot({ delta: true, full?, fullEvery? })` (opt-in): only what changed since the last snapshot of the
 * tab (see `snapshot-delta.ts`). Without `delta` the call goes to the SDK unchanged (the delta keys are removed: the
 * SDK refuses unknown options).
 */
function withSnapshotDelta(original: AnyFunction): AnyFunction {
  const snap = async function (this: object, ...args: unknown[]): Promise<unknown> {
    const req = deltaRequest(args);
    if (!req) return original.apply(this, args);
    if (!req.opts.delta) return original.apply(this, req.sdkArgs);
    let target: unknown;
    try {
      target = (this as { targetId?: unknown }).targetId;
    } catch {
      target = undefined;
    }
    if (typeof target !== "string" || !target) return original.apply(this, req.sdkArgs);
    const key = baselineKey(target, req.opts.rest);
    const mark = await pageMark(this).catch(() => undefined);
    if (!req.opts.full) {
      const same = unchangedAnswer(this, key, mark);
      if (same) return same;
    }
    const text = await original.apply(this, req.sdkArgs);
    if (typeof text !== "string") return text;
    let url = mark?.url ?? "";
    if (!url) {
      try {
        url = String(await (this as { url(): Promise<string> }).url());
      } catch {
        url = "";
      }
    }
    // The mark is read again after the capture: a change during it must not count as "unchanged" next time.
    const after = await pageMark(this).catch(() => undefined);
    return deltaAnswer(this, key, url, text, req.opts, after && mark && after.version === mark.version ? after : undefined, after?.doc ?? mark?.doc).text;
  };
  // `layers: true` (or WWT_SNAPSHOT_LAYERS=1): the summary of what covers the page goes on top of the text.
  return async function (this: object, ...args: unknown[]): Promise<unknown> {
    const o = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? (args[0] as { layers?: unknown; scope?: unknown }) : undefined;
    const want = o && "layers" in o ? !!o.layers : layersByDefault() && o?.scope !== "subtree";
    const text = await snap.apply(this, args);
    if (!want || typeof text !== "string") return text;
    const summary = formatLayers(await readLayers(this));
    return summary ? `${summary}\n${text}` : text;
  } as AnyFunction;
}

/**
 * Adds the compat methods to `proto` and wraps its async methods for the closed-target text.
 * Existing SDK methods are never replaced by the compat versions (only wrapped).
 * @param proto A Page prototype.
 * @returns True when it was patched now, false when it already had been.
 */
export function augmentPagePrototype(proto: object): boolean {
  if ((proto as Record<symbol, unknown>)[AUGMENTED]) return false;
  Object.defineProperty(proto, AUGMENTED, { value: true });
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === "constructor") continue;
    const descriptor = Object.getOwnPropertyDescriptor(proto, key);
    if (!descriptor || typeof descriptor.value !== "function") continue;
    const base =
      key === "goto"
        ? withEmptyNotice(descriptor.value as AnyFunction)
        : key === "snapshot"
          ? withSnapshotDelta(withSnapshotWait(descriptor.value as AnyFunction) as AnyFunction)
          : key === "evaluate"
            ? withEmptyReadRetry(descriptor.value as AnyFunction)
            : (descriptor.value as AnyFunction);
    // "What changed" report around the whole action, fallbacks included: the fallback's own line comes
    // first, then one report of what the action (and its fallback) changed. Errors pass through unchanged.
    const value = withActionDiff(key, wrapForClosed(key, base));
    Object.defineProperty(proto, key, { ...descriptor, value: UNCOUNTED_CALLS.has(key) ? value : countCalls(key, value) });
  }
  for (const [name, fn] of Object.entries(PAGE_COMPAT_METHODS)) {
    if (name in proto) continue;
    Object.defineProperty(proto, name, {
      value: wrapForClosed(name, fn as unknown as AnyFunction),
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  if (!(LIGHT_READ_KEY in proto)) Object.defineProperty(proto, LIGHT_READ_KEY, { value: wrapForClosed("lightRead", lightRead as unknown as AnyFunction), writable: true, configurable: true, enumerable: false });
  // `page.layers()` (BrowserTwin extension): what covers the page, read only; never closes anything.
  if (!("layers" in proto)) {
    const fn = async function (this: object) {
      return (await readLayers(this)) ?? { url: "", viewport: "", layers: [], unavailable: true };
    };
    Object.defineProperty(proto, "layers", { value: wrapForClosed("layers", fn as unknown as AnyFunction), writable: true, configurable: true, enumerable: false });
  }
  // `page.waitForSettled({ timeout, quietMs, ignoreHosts })` (BrowserTwin extension).
  if (!("waitForSettled" in proto)) {
    const fn = function (this: object, options?: { timeout?: number; quietMs?: number; ignoreHosts?: string[] }) {
      return waitForSettled(this, options ?? {});
    };
    Object.defineProperty(proto, "waitForSettled", { value: wrapForClosed("waitForSettled", fn as unknown as AnyFunction), writable: true, configurable: true, enumerable: false });
  }
  return true;
}

const TASK_AUGMENTED = Symbol.for("wwt.taskAugmented");

/**
 * What `task.ownership` becomes once each TaskSpace method resolves. The SDK sets `ownership`
 * once, when the handle is made, so right after `await task.handOff()` it still said `"agent"`
 * while the Space was `agentDelegatedToUser` (seen in evaluations). The value stays the one
 * the SDK contract defines; only its staleness after our own calls is fixed. A hand-over the
 * person starts in the browser is not seen here (that needs a round trip: `listTaskSpaces()`).
 */
export const OWNERSHIP_AFTER: Readonly<Record<string, string>> = {
  handOff: "agentDelegatedToUser",
  waitForControl: "agent",
  finish: "user",
};

/**
 * What `await task.handOff()` resolves to (the SDK resolves `undefined`; the SDK contract names no
 * result, so adding one breaks no caller). Agent evaluations
 * asked for the new state and the next step; agents otherwise tried `takeOverTaskSpace` at once.
 */
export const HAND_OFF_RESULT = Object.freeze({
  ownership: "agentDelegatedToUser",
  next:
    "The user now controls this task space. Do not take it back on your own. " +
    "End this round and tell the user what they need to do, or wait with `await task.waitForControl()` " +
    "until they give control back; then continue.",
});

/**
 * Wraps the TaskSpace methods of {@link OWNERSHIP_AFTER} so `this.ownership` follows them.
 * @param proto A TaskSpace prototype.
 * @returns True when it was patched now, false when it already had been.
 */
export function augmentTaskPrototype(proto: object): boolean {
  if ((proto as Record<symbol, unknown>)[TASK_AUGMENTED]) return false;
  Object.defineProperty(proto, TASK_AUGMENTED, { value: true });
  for (const [name, after] of Object.entries(OWNERSHIP_AFTER)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (!descriptor || typeof descriptor.value !== "function") continue;
    const original = descriptor.value as AnyFunction;
    const wrapped = async function (this: object, ...args: unknown[]): Promise<unknown> {
      const result = await original.apply(this, args);
      try {
        (this as { ownership?: string }).ownership = after;
      } catch {
        // a frozen handle keeps its value
      }
      if (name === "handOff" && result === undefined) return { ...HAND_OFF_RESULT };
      return result;
    };
    Object.defineProperty(wrapped, "name", { value: name });
    Object.defineProperty(wrapped, "length", { value: original.length });
    Object.defineProperty(proto, name, { ...descriptor, value: wrapped });
  }
  return true;
}

/** Finds the Page prototype from a TaskSpace-like value and patches it (and the TaskSpace prototype). */
export function augmentFromTask(task: unknown): void {
  if (!task || typeof task !== "object") return;
  const taskProto = Object.getPrototypeOf(task);
  if (taskProto && taskProto !== Object.prototype && typeof (task as { handOff?: unknown }).handOff === "function") augmentTaskPrototype(taskProto);
  const maker = (task as { page?: unknown }).page;
  if (typeof maker !== "function") return;
  if (taskProto && taskProto !== Object.prototype) patchTaskPrototype(taskProto);
  try {
    const handle = (maker as (label: string) => unknown).call(task, "p1");
    if (handle && typeof handle === "object") {
      const proto = Object.getPrototypeOf(handle);
      if (proto && proto !== Object.prototype) {
        augmentPagePrototype(proto);
        patchPagePaths(proto);
      }
    }
  } catch {
    // `page()` rejected the probe label; the next TaskSpace will try again.
  }
}

/**
 * Wraps the task-space helpers on `target` so the first TaskSpace patches the Page prototype.
 * @param target Usually `globalThis`.
 */
export function installPageAugment(target: object = globalThis): void {
  installHelpAliases(target);
  const record = target as Record<string, unknown>;
  for (const name of TASK_HELPERS) {
    const sdk = record[name];
    if (typeof sdk !== "function" || (sdk as unknown as Record<symbol, unknown>)[WRAPPED_HELPER]) continue;
    // A string name reopens only a space this agent made (space-names.ts).
    const original = name === "taskSpace" || name === "useOrCreateTaskSpace" ? guardSpaceName(sdk as (...a: unknown[]) => Promise<unknown>, (line) => process.stderr.write(`${line}\n`)) : sdk;
    const wrapped = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const task = await (original as AnyFunction).apply(this, args);
      augmentFromTask(task);
      return task;
    };
    Object.defineProperty(wrapped, WRAPPED_HELPER, { value: true });
    Object.defineProperty(wrapped, "name", { value: name });
    Object.defineProperty(target, name, { value: wrapped, writable: true, configurable: true, enumerable: false });
  }
}

export { decideName, guardSpaceName, setSpaceOwnersSource, withUserError } from "./space-names.js";
