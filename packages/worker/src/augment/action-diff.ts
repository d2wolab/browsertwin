/**
 * "What changed" after a Page action. Eyes only: the engine reads the page before and
 * after `click` / `fill` / `press` / `selectOption` / `check` / `goto` and says what it saw change —
 * URL, a modal or dialog that appeared (its text and close control), a new tab, the item count of a
 * list, new error or validation text, where focus went. It never says what that means.
 *
 * Surface (non-breaking): one `[btwin] after page.<name>(…): …` line on stderr when something
 * changed, and a non-enumerable `changes` array on the receipt (deepEqual / JSON of the receipt stay
 * the SDK's). Off with `BTWIN_ACTION_DIFF=0` (alias of `WWT_ACTION_DIFF`).
 *
 * The probe runs in the daemon's isolated world of the tab (page scripts cannot see or hook it; the SDK's refs and
 * stall watch are not touched), read-only, with a time limit; any failure means "no report", never an action failure.
 * @module
 */

import { SETTLE_NET_CAP_MS, SETTLE_QUIET_MS, type PageProbeKind, type SettleResult } from "@wwt/protocol";
import { readProbe } from "./read-probe.js";

/** Page actions that get a change report. */
export const DIFF_ACTIONS: ReadonlySet<string> = new Set(["click", "dblclick", "tap", "fill", "type", "press", "selectOption", "check", "uncheck", "setChecked", "goto"]);

/** Actions whose effect often shows a moment later (a search request, a validation alert): a read right after them waits (see {@link DEFAULT_SETTLE_MS}). */
const LATE_ACTIONS: ReadonlySet<string> = new Set(["click", "dblclick", "tap", "press"]);

/** Longest wait of one probe; past it there is no report. */
export const PROBE_TIMEOUT_MS = 400;

/**
 * How long after a click / press its effects are awaited, but only by a read that comes sooner (`BTWIN_ACTION_DIFF_SETTLE_MS`,
 * 0 = never wait). The click itself never waits: the first read (evaluate, snapshot, …) within this time after it
 * waits for the rest of it, then looks once for what showed in between (an alert after a request).
 */
export const DEFAULT_SETTLE_MS = 300;

/** Prefix of the printed line. */
export const DIFF_PREFIX = "[btwin] after";

/** One fact. `kind` is stable for callers; `text` is what is printed. */
export interface ActionChange {
  kind: "blocked" | "url" | "dialog" | "modal" | "modal-closed" | "tab" | "list" | "error" | "focus" | "download";
  text: string;
}

/** What one probe reads. */
export interface PageState {
  url: string;
  modals: Array<{ key: string; text: string; close: string[] }>;
  lists: Record<string, number>;
  errors: string[];
  focus: string;
}

type CdpPage = { cdp?: (method: string, params?: Record<string, unknown>) => Promise<unknown> };
type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;



/**
 * Where probes run: the daemon's own isolated world of the tab, through its internal tab session (worker-main sets it
 * to the `pageProbe` IPC call). Never the SDK's `page.cdp`: that drops every snapshot ref after each call and activates
 * the tab, and its commands are watched for stalls (a probe left waiting during a pending navigation handed the space
 * to the user). Without a source there is no report.
 */
type ProbeSource = (targetId: string, probe: PageProbeKind) => Promise<unknown>;
let probeSource: ProbeSource | undefined;

/** Installs (or removes) the probe source. */
export function setPageProbeSource(source: ProbeSource | undefined): void {
  probeSource = source;
}

/** Pages with an action in progress (an SDK action that calls another Page action reports once). */
const ACTIVE = new WeakSet<object>();

function timeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
      (timer as { unref?: () => void }).unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The page's target id, when the handle has one (`page.targetId`, set once the SDK resolved the page). */
function targetOf(page: unknown): string | undefined {
  try {
    const t = (page as { targetId?: unknown } | undefined)?.targetId;
    return typeof t === "string" && t ? t : undefined;
  } catch {
    return undefined;
  }
}

async function runProbe(page: unknown, probe: PageProbeKind): Promise<unknown> {
  const target = targetOf(page);
  if (!probeSource || !target) return undefined;
  try {
    return await timeout(probeSource(target, probe).catch(() => undefined), PROBE_TIMEOUT_MS);
  } catch {
    return undefined;
  }
}

/** Reads the page state; `undefined` on any failure or after {@link PROBE_TIMEOUT_MS}. */
export async function probeState(page: unknown): Promise<PageState | undefined> {
  const v = (await runProbe(page, "state")) as PageState | undefined;
  return v && typeof v.url === "string" && Array.isArray(v.modals) && Array.isArray(v.errors) && v.lists && typeof v.lists === "object" ? v : undefined;
}

/**
 * Words that mark an access-denied or human-check page, matched case-insensitively in the title or the
 * first {@link BLOCK_TEXT_CHARS} characters of the visible text. Generic only: no site has its own rule.
 * The HTTP status of the main document comes first; these words are the second signal.
 */
export const DENIED_WORDS: readonly string[] = [
  "access denied",
  "forbidden",
  "you don't have permission",
  "you do not have permission",
  "not authorized to access",
  "request blocked",
  "사용권한이 없습니다",
  "접근 권한이 없습니다",
  "접근이 거부",
  "접속이 차단",
  "접근이 차단",
];
/** Words of a human-check page (the engine never answers one; it only says it is there). */
export const HUMAN_CHECK_WORDS: readonly string[] = [
  "captcha",
  "verify you are human",
  "verify you are a human",
  "are you a robot",
  "not a robot",
  "checking your browser",
  "보안문자",
  "자동입력 방지",
  "자동 입력 방지",
  "로봇이 아닙니다",
];
/** Visible characters read for the words. */
export const BLOCK_TEXT_CHARS = 300;

/** Status names for the main document's HTTP status (>= 400). */
const STATUS_NAMES: Readonly<Record<number, string>> = {
  401: "sign-in required page",
  403: "access denied page",
  429: "too many requests page",
  451: "unavailable for legal reasons page",
};

/** The probes (`STATE_PROBE`, `BLOCK_PROBE`) live in the daemon (`sdk-host/page-probes.ts`); the worker asks by name. */

/** What the daemon's `block` probe reads. */
export interface BlockInfo {
  status: number;
  title: string;
  head: string;
  /** Characters of the whole visible text. */
  length?: number;
}

/** Words not used on a page without an error status (they show up in ordinary text). */
export const STATUS_ONLY_WORDS: ReadonlySet<string> = new Set(["forbidden"]);

/** Without an error status, words in the visible text count only when the whole text is this short (titles always count). */
export const SHORT_PAGE_CHARS = 500;

/** Suffix of a fact based on words only (no HTTP status). */
export const HEURISTIC = "(heuristic)";

/**
 * One fact when the page that was reached looks like an access-denied or human-check page; `undefined` otherwise.
 * HTTP status (main document) first, then {@link DENIED_WORDS} / {@link HUMAN_CHECK_WORDS}: with an error status in the
 * title or first text; without one only in the title or on a short page ({@link SHORT_PAGE_CHARS}), never
 * {@link STATUS_ONLY_WORDS}, and marked {@link HEURISTIC}.
 */
export function blockedFact(info: BlockInfo | undefined): ActionChange | undefined {
  const raw = blockedFactOf(info);
  const fact = raw && { ...raw, text: escapeFact(raw.text) };
  if (!fact || fact.text.length <= MAX_FACT_CHARS) return fact;
  const tail = fact.text.endsWith(` ${HEURISTIC}`) ? ` ${HEURISTIC}` : "";
  return { ...fact, text: `${fact.text.slice(0, MAX_FACT_CHARS - tail.length - 1)}…${tail}` };
}

function blockedFactOf(info: BlockInfo | undefined): ActionChange | undefined {
  if (!info) return undefined;
  const title = info.title ? `, title ${JSON.stringify(info.title.length > 60 ? `${info.title.slice(0, 59)}…` : info.title)}` : "";
  const hay = `${info.title}\n${info.head}`.toLowerCase();
  const word = (list: readonly string[]) => list.find((w) => hay.includes(w.toLowerCase()));
  const human = word(HUMAN_CHECK_WORDS);
  const denied = word(DENIED_WORDS);
  if (info.status >= 400) {
    const what = STATUS_NAMES[info.status] ?? (human ? "human check page" : "error page");
    const said = human ?? denied;
    return { kind: "blocked", text: `${what} (HTTP ${info.status}${title}${said ? `, says ${JSON.stringify(said)}` : ""})` };
  }
  // No error status: the title, or the text of a short page only; never the status-only words.
  const short = typeof info.length === "number" ? info.length <= SHORT_PAGE_CHARS : info.head.length < BLOCK_TEXT_CHARS;
  const soft = `${info.title}\n${short ? info.head : ""}`.toLowerCase();
  const softWord = (list: readonly string[]) => list.find((w) => !STATUS_ONLY_WORDS.has(w) && soft.includes(w.toLowerCase()));
  const h = softWord(HUMAN_CHECK_WORDS);
  if (h) return { kind: "blocked", text: `human check page (${short ? "title or text" : "title"} says ${JSON.stringify(h)}${title}) ${HEURISTIC}` };
  const d = softWord(DENIED_WORDS);
  if (d) return { kind: "blocked", text: `access denied page (${short ? "title or text" : "title"} says ${JSON.stringify(d)}${title}) ${HEURISTIC}` };
  return undefined;
}

/** Runs the `block` probe through the probe source. */
export async function probeBlocked(page: unknown): Promise<BlockInfo | undefined> {
  const v = (await runProbe(page, "block")) as BlockInfo | undefined;
  return v && typeof v.status === "number" && typeof v.title === "string" && typeof v.head === "string" ? v : undefined;
}

/**
 * Page strings (ids, aria-labels, validation messages, window text) reach the agent in these facts: every control
 * character (newline, ANSI ESC, NUL, C1, U+2028/2029) is written as `\uXXXX`, so a page cannot add a fake
 * `[btwin] …` line.
 */
export const escapeFact = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const q = (s: string): string => escapeFact(JSON.stringify(s));
const u = (s: string): string => (s.length > 200 ? `${s.slice(0, 199)}…` : s);
const t = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Facts printed per action at most (the rest is counted). */
export const MAX_FACTS = 4;
/** Characters of one fact at most (URLs: {@link u}). */
export const MAX_FACT_CHARS = 120;
/** Characters of a window's text in a fact. */
export const MODAL_TEXT_CHARS = 80;

const shownText = (m: { text: string; close: string[] }): string => {
  const controls = m.close.length ? ` (controls: ${m.close.slice(0, 3).map((c) => q(t(c, 20))).join(", ")})` : "";
  return `${q(t(m.text, MODAL_TEXT_CHARS))}${controls}`;
};

/**
 * Facts from two probes and the SDK receipt. Words: "dialog shown" is a window drawn inside the page
 * (modal, alert layer); "browser alert/confirm/prompt" is the browser's own dialog; "new tab" is a tab.
 * @param name Page method.
 * @param before State before the action (may be missing).
 * @param after State after the action (missing while a JS dialog blocks the page).
 * @param receipt SDK receipt (`popups`, `dialog`).
 * @param args Action arguments (goto: the URL asked for).
 */
export function diffStates(name: string, before: PageState | undefined, after: PageState | undefined, receipt: unknown, args: unknown[] = []): ActionChange[] {
  return diffStatesRaw(name, before, after, receipt, args).map((c) => ({ ...c, text: escapeFact(c.text) }));
}

function diffStatesRaw(name: string, before: PageState | undefined, after: PageState | undefined, receipt: unknown, args: unknown[] = []): ActionChange[] {
  const out: ActionChange[] = [];
  const r = (receipt && typeof receipt === "object" ? receipt : {}) as { popups?: Array<{ label?: string }>; dialog?: { type?: string; message?: string } };
  if (r.dialog && typeof r.dialog === "object") {
    const type = typeof r.dialog.type === "string" ? r.dialog.type : "dialog";
    out.push({ kind: "dialog", text: `browser ${type}: ${q(t(String(r.dialog.message ?? ""), MODAL_TEXT_CHARS))} (the page waits for an answer)` });
  }
  if (Array.isArray(r.popups)) for (const p of r.popups.slice(0, 3)) out.push({ kind: "tab", text: `new tab: ${p?.label ? `page ${p.label}` : "opened"}` });
  if (!after) return out;
  if (name === "goto") {
    const asked = typeof args[0] === "string" ? args[0] : undefined;
    if (asked && after.url !== asked && after.url.replace(/\/$/, "") !== asked.replace(/\/$/, "")) out.push({ kind: "url", text: `landed on ${u(after.url)}` });
    for (const m of after.modals) out.push({ kind: "modal", text: `dialog shown: ${shownText(m)}` });
    return out;
  }
  if (!before) return out;
  if (before.url !== after.url) out.push({ kind: "url", text: `URL ${u(before.url)} → ${u(after.url)}` });
  const beforeModals = new Set(before.modals.map((m) => m.key));
  const afterModals = new Set(after.modals.map((m) => m.key));
  for (const m of after.modals) if (!beforeModals.has(m.key)) out.push({ kind: "modal", text: `dialog shown: ${shownText(m)}` });
  for (const m of before.modals) if (!afterModals.has(m.key)) out.push({ kind: "modal-closed", text: `dialog closed: ${q(t(m.text, 40))}` });
  if (before.url === after.url) {
    let lists = 0;
    for (const [key, count] of Object.entries(after.lists)) {
      const was = before.lists[key];
      if (was === undefined || was === count || lists >= 2) continue;
      lists++;
      // `key` is the list's CSS selector (tag#id or tag.class), so the agent knows which list it is.
      out.push({ kind: "list", text: key.startsWith("table") ? `rows in ${key}: ${was} → ${count}` : `items in ${key}: ${was} → ${count}` });
    }
    const had = new Set(before.errors);
    const fresh = after.errors.filter((e) => !had.has(e)).slice(0, 3);
    for (const e of fresh) out.push({ kind: "error", text: `new message: ${q(t(e, 90))}` });
    if (name === "press" && before.focus !== after.focus) out.push({ kind: "focus", text: `focus ${before.focus || "body"} → ${after.focus || "body"}` });
  }
  return out.map((c) => (c.kind === "url" ? c : { ...c, text: t(c.text, MAX_FACT_CHARS) }));
}

function enabled(): boolean {
  const v = process.env.WWT_ACTION_DIFF ?? process.env.BTWIN_ACTION_DIFF;
  return v !== "0" && v !== "off" && v !== "false";
}

function settleMs(): number {
  if (settleConfig.capMs !== undefined) return settleConfig.capMs;
  const v = Number(process.env.WWT_ACTION_DIFF_SETTLE_MS ?? process.env.BTWIN_ACTION_DIFF_SETTLE_MS);
  return Number.isFinite(v) && v >= 0 ? Math.min(v, 2000) : DEFAULT_SETTLE_MS;
}

/**
 * Smart settle settings of this script. `smart` (default on; `WWT_SMART_SETTLE=0` off): a read after a click /
 * press waits until the page is quiet (no DOM change, no open request apart from tracking ones, for `quietMs`) instead
 * of the whole settle time, which is now the cap. `quietMs` default {@link SETTLE_QUIET_MS} (`WWT_SETTLE_QUIET_MS`).
 */
export interface SettleConfig {
  smart?: boolean;
  quietMs?: number;
  /** Cap of the wait after a click / press (ms, 0–2000); default `WWT_ACTION_DIFF_SETTLE_MS` or {@link DEFAULT_SETTLE_MS}. */
  capMs?: number;
  /** Cap while a request the action started is still open (ms, 0–2000, never below `capMs`); default {@link SETTLE_NET_CAP_MS}. */
  netCapMs?: number;
  /** Shortest wait of a read after a click / press (ms, 0–2000); default the settle time (never shorter than before). 0 = fast. */
  minMs?: number;
  /** When minMs applies: "always" (default) or "no-reaction" (only when the page has not reacted to the action yet). */
  floor?: "always" | "no-reaction";
  /** Hosts never waited for, on top of the daemon's list (suffix match). */
  ignoreHosts?: string[];
}
const settleConfig: SettleConfig = {};

/**
 * Shortest wait of a read after a click / press (ms from the end of the action; `WWT_SETTLE_MIN_MS`). Default: the
 * settle time, so a read never waits less than before and only waits longer while a request the action started is
 * open. 0 = as soon as the page is quiet (fast; a change a page makes from a timer later than `quietMs` is then seen
 * only by the next read or action, as "later").
 */
/**
 * When the minMs floor applies (`WWT_SETTLE_FLOOR`): `always` (default) or `no-reaction` (only
 * when the action caused no content change and no request; candidate "fast without misses").
 */
function floorMode(): "always" | "no-reaction" {
  const v = settleConfig.floor ?? process.env.WWT_SETTLE_FLOOR ?? process.env.BTWIN_SETTLE_FLOOR;
  return v === "no-reaction" ? "no-reaction" : "always";
}

function minMs(): number {
  if (settleConfig.minMs !== undefined) return settleConfig.minMs;
  const v = Number(process.env.WWT_SETTLE_MIN_MS ?? process.env.BTWIN_SETTLE_MIN_MS);
  return Number.isInteger(v) && v >= 0 && v <= 2000 ? v : settleMs();
}

/** Sets this script's settle settings (embedding apps and scripts; `undefined` values keep the default). Returns the settings in force. */
export function configureSettle(next: SettleConfig = {}): Required<Omit<SettleConfig, "ignoreHosts">> & { ignoreHosts: string[] } {
  const int = (v: unknown, max: number) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? (v as number) : undefined);
  if ("smart" in next) settleConfig.smart = next.smart === undefined ? undefined : !!next.smart;
  if ("quietMs" in next) settleConfig.quietMs = int(next.quietMs, 1000);
  if ("capMs" in next) settleConfig.capMs = int(next.capMs, 2000);
  if ("netCapMs" in next) settleConfig.netCapMs = int(next.netCapMs, 2000);
  if ("minMs" in next) settleConfig.minMs = int(next.minMs, 2000);
  if ("floor" in next) settleConfig.floor = next.floor === "no-reaction" || next.floor === "always" ? next.floor : undefined;
  if ("ignoreHosts" in next) settleConfig.ignoreHosts = Array.isArray(next.ignoreHosts) ? next.ignoreHosts.filter((h) => typeof h === "string" && /^[a-z0-9.-]{1,120}$/i.test(h)).slice(0, 50) : undefined;
  return { smart: smartSettle(), quietMs: quietMs(), capMs: settleMs(), netCapMs: netCapMs(), minMs: Math.min(minMs(), settleMs()), floor: floorMode(), ignoreHosts: settleConfig.ignoreHosts ?? [] };
}

function smartSettle(): boolean {
  if (settleConfig.smart !== undefined) return settleConfig.smart;
  const v = process.env.WWT_SMART_SETTLE ?? process.env.BTWIN_SMART_SETTLE;
  return v !== "0" && v !== "off" && v !== "false";
}

/** Cap while a request the action started is still open, from the end of the action (`WWT_SETTLE_NET_CAP_MS`, default {@link SETTLE_NET_CAP_MS}; never below the settle time). */
function netCapMs(): number {
  if (settleConfig.netCapMs !== undefined) return Math.max(settleConfig.netCapMs, settleMs());
  const v = Number(process.env.WWT_SETTLE_NET_CAP_MS ?? process.env.BTWIN_SETTLE_NET_CAP_MS);
  return Math.max(Number.isInteger(v) && v >= 0 && v <= 2000 ? v : SETTLE_NET_CAP_MS, settleMs());
}

function quietMs(): number {
  if (settleConfig.quietMs !== undefined) return settleConfig.quietMs;
  const v = Number(process.env.WWT_SETTLE_QUIET_MS ?? process.env.BTWIN_SETTLE_QUIET_MS);
  return Number.isInteger(v) && v >= 0 && v <= 1000 ? v : SETTLE_QUIET_MS;
}

/**
 * One settle wait in the daemon (`quiet` probe): until the page is quiet for `quietMs` or `capMs` ran out.
 * `undefined` when there is no daemon source or the answer did not come (the caller then waits the fixed way).
 * @param sinceMs How long ago the action started (its requests count from there).
 */
export async function settleWait(page: unknown, opts: { capMs: number; sinceMs: number; quietMs?: number; netCapMs?: number; ignoreHosts?: string[] }): Promise<SettleResult | undefined> {
  const capMs = Math.max(0, Math.min(2000, Math.round(opts.capMs)));
  const args: Record<string, unknown> = {
    quietMs: opts.quietMs ?? quietMs(),
    capMs,
    sinceMs: Math.max(0, Math.min(600_000, Math.round(opts.sinceMs))),
    netCapMs: Math.max(capMs, Math.min(2000, Math.round(opts.netCapMs ?? capMs))),
  };
  const hosts = opts.ignoreHosts ?? settleConfig.ignoreHosts;
  if (hosts?.length) args.ignoreHosts = hosts;
  let answer: Awaited<ReturnType<typeof readProbe>>;
  try {
    answer = await timeout(readProbe(page, "quiet", args).catch(() => undefined), (args.netCapMs as number) + 500);
  } catch {
    answer = undefined;
  }
  const v = answer && "value" in answer ? (answer.value as SettleResult | undefined) : undefined;
  return v && typeof v.settled === "boolean" && typeof v.waitedMs === "number" && v.reason !== "error" ? v : undefined;
}

/** Last settle answer per page handle (what a read waited for; tests and `page.waitForSettled`). */
const SETTLED = new WeakMap<object, SettleResult & { mode: "smart" | "fixed" }>();

/** What the last read after an action waited for (smart: the daemon's answer; fixed: the rest of the settle time). */
export function lastSettle(page: object): (SettleResult & { mode: "smart" | "fixed" }) | undefined {
  return SETTLED.get(page);
}

/**
 * `page.waitForSettled(options)` (BrowserTwin extension, not in the SDK): waits until the page is quiet after the last
 * action (no DOM change and no open request apart from tracking ones for `quietMs`), at most `timeout` ms (default
 * the settle time, at most 2000). Resolves `{ settled, waitedMs, reason?, pending? }`; never throws for "not settled".
 * Without the daemon's settle it waits the rest of the fixed settle time.
 */
export async function waitForSettled(page: object, options: { timeout?: number; quietMs?: number; ignoreHosts?: string[] } = {}): Promise<SettleResult> {
  const last = LAST.get(page);
  const cap = Number.isInteger(options.timeout) && (options.timeout as number) >= 0 ? Math.min(options.timeout as number, 2000) : settleMs();
  const started = last ? last.startedAt : Date.now();
  const r = await settleWait(page, { capMs: cap, sinceMs: Date.now() - started, quietMs: options.quietMs, ignoreHosts: options.ignoreHosts, netCapMs: options.timeout === undefined ? netCapMs() : cap });
  if (r) {
    if (last) last.settled = true;
    SETTLED.set(page, { ...r, mode: "smart" });
    return r;
  }
  const rest = last ? Math.max(0, last.at + cap - Date.now()) : 0;
  if (rest > 0) await new Promise((resolve) => setTimeout(resolve, rest));
  if (last) last.settled = true;
  const fixed: SettleResult = { settled: true, waitedMs: rest };
  SETTLED.set(page, { ...fixed, mode: "fixed" });
  return fixed;
}

/** Short form of the action's target for the printed line. */
function subject(name: string, args: unknown[]): string {
  const a = args[0];
  if (typeof a !== "string") return `page.${name}()`;
  return `page.${name}(${q(a.length > 60 ? a.slice(0, 59) + "…" : a)})`;
}

/** The printed line for `changes` (empty string when none); at most {@link MAX_FACTS} facts. */
export function formatChanges(name: string, args: unknown[], changes: ActionChange[], prefix = DIFF_PREFIX): string {
  if (!changes.length) return "";
  const shown = changes.slice(0, MAX_FACTS).map((c) => c.text);
  const more = changes.length > MAX_FACTS ? ` (+${changes.length - MAX_FACTS} more)` : "";
  return `${prefix} ${subject(name, args)}: ${shown.join("; ")}${more}`;
}

/** Prefix of the line for changes that showed after the previous action had returned. */
export const LATE_PREFIX = "[btwin] later, after";

/** The change list put on a receipt by {@link withActionDiff}, if any. */
export function changesOf(receipt: unknown): ActionChange[] | undefined {
  if (!receipt || typeof receipt !== "object") return undefined;
  const v = (receipt as { changes?: unknown }).changes;
  return Array.isArray(v) ? (v as ActionChange[]) : undefined;
}

let sink: (line: string) => void = (line) => void process.stderr.write(`${line}\n`);

/** Replaces where the line goes (tests). */
export function setActionDiffSink(next: ((line: string) => void) | undefined): void {
  sink = next ?? ((line) => void process.stderr.write(`${line}\n`));
}

/** Facts after which a read does not wait (the page already answered with a window, a new page or a tab). */
const WINDOW_KINDS: ReadonlySet<ActionChange["kind"]> = new Set(["url", "modal", "dialog", "tab", "blocked"]);

/** Last state seen after an action, per page handle (late changes are reported with the next action). */
const LAST = new WeakMap<object, { state: PageState; name: string; args: unknown[]; reads: number; at: number; startedAt: number; settle: boolean; settled?: boolean }>();

/** Reads after one action that look for a late change (each costs one probe); the next action always looks. */
export const LATE_READ_CHECKS = 3;

function hide(receipt: unknown, key: string, value: unknown): void {
  if (!receipt || typeof receipt !== "object" || Object.isFrozen(receipt)) return;
  try {
    Object.defineProperty(receipt, key, { value, writable: true, configurable: true, enumerable: false });
  } catch {
    /* keep the receipt as is */
  }
}

/** Reads before which a change that showed after the last action is reported (once per action). */
export const LATE_READS: ReadonlySet<string> = new Set(["evaluate", "snapshot", "content", "innerText", "textContent", "screenshot"]);

/**
 * Reports, once, what changed since the last action returned, before the page is read (e.g. the result grid).
 * The first {@link LATE_READ_CHECKS} reads after an action look; once something is reported, no more.
 */
function withLateCheck(name: string, original: AnyFunction): AnyFunction {
  const wrapped = async function (this: CdpPage, ...args: unknown[]): Promise<unknown> {
    const last = LAST.get(this);
    if (last && enabled() && !ACTIVE.has(this)) {
      ACTIVE.add(this);
      try {
        // A read right after a click / press waits (once): smart, until the page is quiet with the settle time as the
        // cap; fixed (no daemon settle, or WWT_SMART_SETTLE=0), until the settle time since that action has passed.
        const rest = last.settle && !last.settled && last.reads === 0 ? last.at + settleMs() - Date.now() : 0;
        if (rest > 0) {
          const smart = smartSettle() ? await settleWait(this, { capMs: rest, sinceMs: Date.now() - last.startedAt, netCapMs: last.at + netCapMs() - Date.now() }) : undefined;
          if (smart) {
            // Never sooner than minMs after the action (default: the settle time): a page may show its answer from a
            // timer, which no watch can see coming (a WebSquare alert 200 ms after the click).
            // floor "no-reaction": only when the page showed no reaction yet (no content change, no request); a page
            // that answered is read as soon as it is quiet.
            const floor = floorMode() === "no-reaction" && smart.reacted ? 0 : last.at + Math.min(minMs(), settleMs()) - Date.now();
            if (floor > 0) await new Promise((resolve) => setTimeout(resolve, floor));
            SETTLED.set(this, { ...smart, mode: "smart" });
          }
          else {
            const left = last.at + settleMs() - Date.now();
            if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
            SETTLED.set(this, { settled: true, waitedMs: Math.max(0, Math.round(rest)), mode: "fixed" });
          }
        }
        const now = await probeState(this);
        const late = now ? diffStates("fill", last.state, now, {}) : [];
        if (late.length) {
          sink(formatChanges(last.name, last.args, late, LATE_PREFIX));
          LAST.delete(this);
        } else if (++last.reads >= LATE_READ_CHECKS || !now) LAST.delete(this);
      } finally {
        ACTIVE.delete(this);
      }
    }
    return original.apply(this, args);
  };
  Object.defineProperty(wrapped, "name", { value: name });
  Object.defineProperty(wrapped, "length", { value: original.length });
  return wrapped as AnyFunction;
}

/**
 * Wraps a Page action so its receipt carries the change report.
 * @param name Page method name.
 * @param original The method.
 */
export function withActionDiff(name: string, original: AnyFunction): AnyFunction {
  if (LATE_READS.has(name)) return withLateCheck(name, original);
  if (!DIFF_ACTIONS.has(name)) return original;
  const wrapped = async function (this: CdpPage, ...args: unknown[]): Promise<unknown> {
    if (!enabled() || !probeSource || ACTIVE.has(this)) return original.apply(this, args);
    ACTIVE.add(this);
    try {
      return await run.call(this, args);
    } finally {
      ACTIVE.delete(this);
    }
  };
  const run = async function (this: CdpPage, args: unknown[]): Promise<unknown> {
    const before = name === "goto" ? undefined : await probeState(this);
    // What changed after the previous action returned (a late alert): free, from this action's first look.
    const last = LAST.get(this);
    LAST.delete(this);
    const late = last && before ? diffStates("fill", last.state, before, {}) : [];
    if (late.length && last) sink(formatChanges(last.name, last.args, late, LATE_PREFIX));
    const startedAt = Date.now();
    const receipt = await original.apply(this, args);
    const doneAt = Date.now();
    const blocked = !!(receipt && typeof receipt === "object" && (receipt as { dialog?: unknown }).dialog);
    const after = blocked ? undefined : await probeState(this);
    let changes = diffStates(name, before, after, receipt, args);
    // A new document (goto, or a click that changed the URL): say if it is an access-denied / human-check page.
    if (after && (name === "goto" || (before && before.url !== after.url))) {
      const fact = blockedFact(await probeBlocked(this));
      if (fact) changes = [fact, ...changes];
    }
    if (after) LAST.set(this, { state: after, name, args, reads: 0, at: doneAt, startedAt, settle: LATE_ACTIONS.has(name) && !blocked && !changes.some((c) => WINDOW_KINDS.has(c.kind)) });
    hide(receipt, "changes", changes);
    if (late.length) hide(receipt, "changesBefore", late);
    const line = formatChanges(name, args, changes);
    if (line) sink(line);
    return receipt;
  };
  Object.defineProperty(wrapped, "name", { value: name });
  Object.defineProperty(wrapped, "length", { value: original.length });
  return wrapped as AnyFunction;
}

/**
 * The page's DOM version mark: one read of the daemon's isolated-world watch (no wait). `undefined` without
 * the daemon's settle.
 */
export async function pageMark(page: unknown): Promise<{ url: string; version: number; doc?: number; scroll?: string } | undefined> {
  const r = await settleWait(page, { capMs: 0, sinceMs: 0, quietMs: 0, netCapMs: 0 });
  return r && typeof r.version === "number" && typeof r.url === "string" ? { url: r.url, version: r.version, ...(typeof r.doc === "number" ? { doc: r.doc } : {}), ...(typeof r.view === "string" ? { scroll: r.view } : {}) } : undefined;
}

/** Runs the daemon's `layers` probe (see `layers.ts`). */
export function probeLayers(page: unknown): Promise<unknown> {
  return runProbe(page, "layers");
}
