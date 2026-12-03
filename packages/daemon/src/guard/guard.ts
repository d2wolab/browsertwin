/**
 * Trust guard: enforces the user's per-site rules ({@link SiteRules}) on everything an agent sends.
 *
 * Every agent path — `btwin nodejs` scripts, raw `page.cdp(...)`, `evaluate`, new tabs, the MCP tools including
 * `run_actions` — ends as CDP commands of an SDK client on the daemon's {@link CdpMux}. The guard sits there,
 * registered before the SDK interceptors, so nothing reaches Chrome without passing it. It does two things:
 *
 * 1. **Commands** (this file's `"*"` interceptor):
 *    - `block` site: navigating or opening a tab there fails; any command to a tab showing it fails (except setup
 *      commands and leaving: `Page.navigate` elsewhere, `Page.close`, `Page.stopLoading`).
 *    - `read-only` site: mouse presses, keys, text input, touch, drag, file upload and the SDK's fill / focus / select /
 *      upload element calls fail. Mouse moves and wheel scrolling pass.
 *    - `confirm` site: a click or Enter/Space on a submit control, on an element whose name or role matches the
 *      confirm words, or inside a frame of another site waits for the user's answer in the BrowserTwin Chrome window.
 * 2. **Network** (daemon-internal session per tab, `Fetch` — the agent's own `Fetch.*` cannot turn it off):
 *    - a form submit by any route (click, Enter, `form.submit()` from `evaluate`) is a non-GET document request:
 *      `read-only` fails it, `confirm` asks;
 *    - a document request to a `block` site fails (links, script navigation, redirects, frames);
 *    - a non-GET XHR / fetch / beacon that starts within {@link JS_WINDOW_MS} after an agent script call on a
 *      `read-only` page fails; on a `confirm` page one after `page.evaluate` asks.
 *    Nothing is enabled while every rule is `allow` (the default): no extra CDP traffic, no timing change.
 *
 * Rules apply to agents only: while the user controls a Space everything passes (the SDK gate rejects agent
 * commands then anyway). The guard never decides what is risky: it reports facts (site, action, target) and applies
 * what the user chose. Every action and decision goes to the {@link ActionLog}.
 *
 * Known gaps (documented): GET links that change something, WebSocket messages, requests a script starts later than
 * {@link JS_WINDOW_MS}, scripts that imitate `page.evaluate`'s internal calls on `confirm` pages, frames of other
 * sites on `read-only` pages are covered only by the input block, the D-CONN port fallback, and same-user shell
 * access to the rules file while the daemon is stopped.
 *
 * @module
 */

import { CDP_ERROR } from "@wwt/protocol";
import type { CdpEvent, CdpMux, InterceptContext, InterceptDecision, InternalSession, Unsubscribe } from "@wwt/protocol";

import { isElementProbe, ProbeWorlds } from "../sdk-host/probe-world.js";
import type { ActionKind, ActionLog, ActionResult } from "./action-log.js";
import type { TargetInfo } from "./probe.js";
import { TargetProbe } from "./probe.js";
import { matchConfirmWord, ruleFor, siteOf, strictness } from "./rules.js";
import type { SiteMode, SiteRules } from "./rules.js";

/** Prefix of every refusal the guard sends (agents can match it; it is never a bypassable hint). */
export const RULE_BLOCKED = "blocked by user rule:";

/** How long after an agent script call a non-GET request counts as the script's (ms). */
export const JS_WINDOW_MS = 1500;
/** How long a held action waits for the user before the agent gets "still waiting" (below the SDK's 15 s reply timeout). */
export const CONFIRM_HOLD_MS = 12_000;
/** How long the confirm window stays open; no answer = deny. */
export const CONFIRM_TIMEOUT_MS = 60_000;
/** After an approval, follow-up steps of the same action on that tab pass (release, the submit it causes). */
export const GRANT_MS = 5_000;
/** An approval that arrived after the hold: the agent's retry of the same action passes within this time. */
export const LATE_GRANT_MS = 60_000;

/** One question for the user. */
export interface ConfirmRequest {
  id: string;
  /** Chrome window to show it over. */
  windowId?: number;
  /** `host[:port]`. */
  site: string;
  /** What will happen (`click`, `form submit`, `script request POST`, `rule change` …). */
  action: string;
  /** Role and name of the target, or the request path. */
  target: string;
  /** Why it is asked (matched word, submit control …). */
  reason: string;
  /** The tab, the control's role and name apart, and the click point (CSS px) when it was a click. */
  targetId?: string;
  targetRole?: string;
  targetName?: string;
  point?: { x: number; y: number };
}

/** The answer. */
export type ConfirmAnswer = "approve" | "deny" | "timeout";

/** Asks the user (the extension's confirm window). */
export interface Confirmer {
  ask(request: ConfirmRequest, timeoutMs: number): Promise<ConfirmAnswer>;
}

/** What the guard needs from the daemon. */
export interface GuardDeps {
  /** Current rules (read on every decision). */
  rules(): SiteRules;
  /** Registers a listener for rule changes. */
  onRulesChange(listener: () => void): Unsubscribe;
  /** Tab record: URL, window, Space. */
  tab(targetId: string): { url: string; windowId: number; spaceId: number } | undefined;
  /** `true` while the user controls that Space (rules do not apply then). */
  userInControl(spaceId: number): boolean;
  log: ActionLog;
  /** Absent → confirm sites deny (no window to ask in). */
  confirmer?: Confirmer;
  now?: () => number;
  holdMs?: number;
  confirmTimeoutMs?: number;
  /** Diagnostics. */
  warn?: (message: string, error?: unknown) => void;
  /** A line for the agent's output (stderr of the next run that ends): network-level refusals the agent cannot see. */
  notify?: (text: string) => void;
}

/** Path of a URL without query or fragment, cut to 60 characters (`/api/save`). */
function pathOf(url: string): string {
  try {
    const p = new URL(url).pathname;
    return p.length > 60 ? `${p.slice(0, 59)}…` : p;
  } catch {
    return "";
  }
}

/** SDK element calls that start fill / focus(press) / selectOption / setInputFiles (`keyboard-pointer.ts`). */
const SDK_ELEMENT_CALLS: ReadonlyArray<[string, ActionKind]> = [
  ["function fillPreparation(", "fill"],
  ["function focusElementForAction(", "focus"],
  ["function selectOptionsForAction(", "select"],
  ["function resolveFileInputForUpload(", "upload"],
];

/** Commands a tab on a `block` site still accepts (setup and leaving). */
const BLOCK_SITE_PASS = /^(.*\.(enable|disable)|Page\.(navigate|close|stopLoading|setLifecycleEventsEnabled|getFrameTree|getNavigationHistory)|Runtime\.runIfWaitingForDebugger|Target\..*|btwinAutomation\..*)$/;

/** Input commands that only observe or scroll. */
const isPassiveInput = (method: string, type: unknown): boolean =>
  (method === "Input.dispatchMouseEvent" && (type === "mouseMoved" || type === "mouseWheel")) || method === "Input.synthesizeScrollGesture";

/** `true` for `page.evaluate` (both forms send `Runtime.evaluate` with an execution `timeout`). */
export function isPageEvaluate(params: Record<string, unknown> | undefined): boolean {
  const e = params?.expression;
  if (typeof e !== "string" || isElementProbe(e)) return false;
  return e.includes("__btwinPageEvaluate") || (params?.awaitPromise === true && params?.returnByValue === true && typeof params?.timeout === "number");
}

const describeTarget = (t: TargetInfo | undefined): string => (t ? (t.frame ? `frame${t.frameSite ? ` of ${t.frameSite}` : ""}` : `${t.role}${t.name ? ` "${t.name}"` : ""}`) : "unknown element");

/** Why an action on a `confirm` site needs the user, or `undefined`. */
export function irreversibleReason(rules: SiteRules, t: TargetInfo | undefined, via: "click" | "enter" | "space"): string | undefined {
  if (!t) return undefined;
  if (t.frame) return "inside a frame BrowserTwin cannot read";
  if (via === "enter" && t.editable && t.inForm) return "form submit";
  if (t.submit) return "form submit";
  const word = matchConfirmWord(rules.confirmWords, `${t.name} ${t.role}`);
  return word ? `matches "${word}"` : undefined;
}

interface Pending {
  sig: string;
  answer: Promise<ConfirmAnswer>;
  /** The agent's command stopped waiting ("run the same action again"): an approval becomes a one-time retry grant. */
  late?: boolean;
}

/** Network side of one tab. */
interface TabNet {
  session?: InternalSession;
  attaching?: Promise<void>;
  xhr: boolean | "all";
  off?: Unsubscribe;
}

/** Installed guard of one mux. */
export interface TrustGuard {
  dispose(): void;
}

/** Registers the guard on `mux`. Call before the SDK interceptors so it runs first. */
export function installTrustGuard(mux: CdpMux, deps: GuardDeps): TrustGuard {
  const now = deps.now ?? Date.now;
  const holdMs = deps.holdMs ?? CONFIRM_HOLD_MS;
  const confirmTimeoutMs = deps.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS;
  const worlds = new ProbeWorlds();
  const probe = new TargetProbe(worlds);
  const offs: Unsubscribe[] = [];
  const lastJs = new Map<string, number>();
  const lastEvaluate = new Map<string, number>();
  /** One-time grants for the retry of an action approved after the agent stopped waiting (same action and target). */
  const grants = new Map<string, { until: number; sig: string }[]>();
  /** After an approved click / key: its own form submit or script requests pass for a short time (no second question). */
  const followUps = new Map<string, number>();
  const pending = new Map<string, Pending>();
  const denied = new Map<string, { sig: string; until: number }>();
  const nets = new Map<string, TabNet>();
  const typing = new Map<string, { text: string; secret: boolean; target?: string; site?: string; space: number; mode: SiteMode; timer: NodeJS.Timeout }>();
  /** Wheel scrolling of a tab, one log entry per burst and direction. */
  const scrolling = new Map<string, { dir: string; site?: string; space: number; mode: SiteMode; timer: NodeJS.Timeout }>();
  const blockLogged = new Map<string, number>();
  let seq = 0;

  const active = (): boolean => {
    const r = deps.rules();
    return r.default !== "allow" || Object.values(r.sites).some((m) => m !== "allow");
  };
  const refuse = (message: string): InterceptDecision => ({ kind: "error", code: CDP_ERROR.SERVER_ERROR, message: `${RULE_BLOCKED} ${message}` });
  const record = (e: Parameters<ActionLog["record"]>[0]) => {
    try {
      deps.log.record(e);
    } catch (error) {
      deps.warn?.("action log failed", error);
    }
  };
  /** Uses up a retry grant for `sig`. */
  const takeGrant = (targetId: string, sig: string): boolean => {
    const list = (grants.get(targetId) ?? []).filter((g) => g.until > now());
    const i = list.findIndex((g) => g.sig === sig);
    if (i >= 0) list.splice(i, 1);
    grants.set(targetId, list);
    return i >= 0;
  };
  const grant = (targetId: string, ms: number, sig: string) => {
    const list = grants.get(targetId) ?? [];
    list.push({ until: now() + ms, sig });
    grants.set(targetId, list);
  };
  const allowFollowUp = (targetId: string) => followUps.set(targetId, now() + GRANT_MS);
  /** `true` while an approved action's follow-up may pass; `consume` ends it (a form submit is one step). */
  const followUp = (targetId: string, consume: boolean): boolean => {
    const until = followUps.get(targetId);
    if (until === undefined || until <= now()) {
      followUps.delete(targetId);
      return false;
    }
    if (consume) followUps.delete(targetId);
    return true;
  };

  /**
   * Asks the user about one irreversible step of tab `targetId`. `hold` limits the wait (agent commands);
   * the window itself stays open up to `confirmTimeoutMs`, and a late approval becomes a grant for a retry.
   */
  const confirm = async (
    targetId: string,
    windowId: number | undefined,
    site: string,
    action: string,
    target: string,
    reason: string,
    hold: number | undefined,
    about?: { role?: string; name?: string; point?: { x: number; y: number } },
  ): Promise<ConfirmAnswer | "waiting"> => {
    const sig = `${action}|${target}`;
    if (takeGrant(targetId, sig)) return "approve";
    const d = denied.get(targetId);
    if (d && d.sig === sig && d.until > now()) return "deny";
    let p = pending.get(targetId);
    if (p && p.sig !== sig) return "deny"; // one question per tab at a time
    if (!p) {
      if (!deps.confirmer) return "deny";
      const request: ConfirmRequest = {
        id: `c${++seq}-${now().toString(36)}`,
        site,
        action,
        target,
        reason,
        targetId,
        ...(windowId !== undefined ? { windowId } : {}),
        ...(about?.role ? { targetRole: about.role } : {}),
        ...(about?.name ? { targetName: about.name } : {}),
        ...(about?.point ? { point: about.point } : {}),
      };
      const answer = deps.confirmer.ask(request, confirmTimeoutMs).catch((error): ConfirmAnswer => {
        deps.warn?.("confirm window failed", error);
        return "deny";
      });
      const entry: Pending = { sig, answer };
      p = entry;
      pending.set(targetId, entry);
      void answer.then((a) => {
        if (pending.get(targetId) === entry) pending.delete(targetId);
        if (a === "approve") {
          if (entry.late) grant(targetId, LATE_GRANT_MS, sig);
        } else denied.set(targetId, { sig, until: now() + 2_000 });
      });
    }
    if (hold === undefined) return p.answer;
    let timer: NodeJS.Timeout | undefined;
    const waited = await Promise.race([
      p.answer,
      new Promise<"waiting">((resolve) => {
        timer = setTimeout(() => resolve("waiting"), hold);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (waited === "waiting") p.late = true;
    return waited;
  };

  const confirmResultText = (a: ConfirmAnswer | "waiting", site: string, what: string): string =>
    a === "deny"
      ? `site ${site} needs confirmation and the user denied ${what}`
      : a === "timeout"
        ? `site ${site} needs confirmation and the user did not answer ${what} within ${Math.round(confirmTimeoutMs / 1000)} s (counted as deny)`
        : `site ${site} needs confirmation: waiting for the user to approve ${what} in the BrowserTwin window. Run the same action again to keep waiting; it runs only after the user approves`;
  const resultOf = (a: ConfirmAnswer | "waiting"): ActionResult => (a === "approve" ? "confirmed" : a === "deny" ? "denied" : a);

  // ------------------------------------------------------------------ network side

  /** Which requests a tab's watch pauses: documents only, + XHR-like (read-only/confirm page), or all (strict). */
  const xhrWanted = (url: string | undefined): boolean | "all" => {
    const r = deps.rules();
    if (r.strictSubrequests && (r.default === "block" || Object.values(r.sites).includes("block"))) return "all";
    const m = ruleFor(deps.rules(), url).mode;
    return m === "read-only" || m === "confirm";
  };
  const patterns = (xhr: boolean | "all") => xhr === "all" ? [{ urlPattern: "*", requestStage: "Request" }] : [
    { urlPattern: "*", resourceType: "Document", requestStage: "Request" },
    ...(xhr ? ["XHR", "Fetch", "Ping", "EventSource"].map((resourceType) => ({ urlPattern: "*", resourceType, requestStage: "Request" })) : []),
  ];
  const setPatterns = async (net: TabNet, xhr: boolean | "all") => {
    if (!net.session || net.xhr === xhr) return;
    net.xhr = xhr;
    await net.session.send("Fetch.enable", { patterns: patterns(xhr) }).catch((e) => deps.warn?.("Fetch.enable failed", e));
  };
  const ensureNet = (targetId: string): Promise<void> => {
    if (!active()) return Promise.resolve();
    let net = nets.get(targetId);
    if (net?.session) return setPatterns(net, xhrWanted(deps.tab(targetId)?.url));
    if (net?.attaching) return net.attaching;
    net = { xhr: false };
    nets.set(targetId, net);
    const n = net;
    n.attaching = (async () => {
      try {
        const s = await mux.internalSession(targetId);
        n.session = s;
        n.off = s.onEvent((ev) => {
          if (ev.method === "Fetch.requestPaused") void onPaused(targetId, n, ev).catch((e) => deps.warn?.("requestPaused failed", e));
        });
        n.xhr = xhrWanted(deps.tab(targetId)?.url);
        await s.send("Fetch.enable", { patterns: patterns(n.xhr) });
      } catch (error) {
        deps.warn?.(`guard: no network watch on ${targetId.slice(0, 6)}`, error);
        nets.delete(targetId);
      } finally {
        n.attaching = undefined;
      }
    })();
    return n.attaching;
  };
  const dropNet = (targetId: string) => {
    const net = nets.get(targetId);
    nets.delete(targetId);
    net?.off?.();
    void net?.session?.detach().catch(() => undefined);
  };

  const blockedPage = (message: string) =>
    Buffer.from(
      `<!doctype html><meta charset="utf-8"><title>Blocked by BrowserTwin rule</title><link rel="icon" href="data:,"><body style="font:15px system-ui;margin:3em"><h1 style="font-size:20px">Blocked by a BrowserTwin rule</h1><p>${message
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")}</p><p>Rules are set by the user in BrowserTwin (menu bar app or <code>btwin rules</code>).</p></body>`,
      "utf8",
    ).toString("base64");

  const onPaused = async (targetId: string, net: TabNet, ev: CdpEvent) => {
    const s = net.session;
    if (!s) return;
    const p = ev.params as { requestId: string; request: { url: string; method: string }; resourceType?: string; frameId?: string };
    const go = () => s.send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => undefined);
    const fail = () => s.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
    const page = (message: string) =>
      s
        .send("Fetch.fulfillRequest", {
          requestId: p.requestId,
          responseCode: 403,
          responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
          body: blockedPage(`${RULE_BLOCKED} ${message}`),
        })
        .catch(() => fail());
    const tab = deps.tab(targetId);
    if (!tab || deps.userInControl(tab.spaceId) || !active()) return void go();
    const rules = deps.rules();
    const method = String(p.request.method || "GET").toUpperCase();
    const safe = method === "GET" || method === "HEAD" || method === "OPTIONS";
    const dest = ruleFor(rules, p.request.url);
    const src = ruleFor(rules, tab.url);
    const destSite = siteOf(p.request.url)?.host ?? "";
    const srcSite = src.site ?? destSite;
    const mainFrame = p.frameId === targetId;

    if (p.resourceType === "Document") {
      if (dest.mode === "block") {
        record({ space: tab.spaceId, site: destSite, action: "navigate", result: "blocked", rule: "block" });
        return void page(`site ${destSite} is blocked`);
      }
      if (!safe) {
        const mode = strictness(dest.mode) >= strictness(src.mode) ? dest.mode : src.mode;
        if (mode === "read-only") {
          record({ space: tab.spaceId, site: srcSite, action: "submit", target: `${method} to ${destSite}${pathOf(p.request.url)}`, result: "blocked", rule: mode });
          deps.notify?.(`btwin: ${RULE_BLOCKED} a form submit (${method} to ${destSite}${pathOf(p.request.url)}) was stopped: site ${srcSite} is read-only.`);
          return void page(`site ${srcSite} is read-only (form submit)`);
        }
        if (mode === "confirm") {
          if (followUp(targetId, true)) return void go();
          const a = await confirm(targetId, tab.windowId, srcSite, "form submit", `${method} to ${destSite}`, "form submit", undefined);
          record({ space: tab.spaceId, site: srcSite, action: "submit", target: `${method} to ${destSite}`, result: resultOf(a), rule: mode, reason: "form submit" });
          if (a === "approve") return void go();
          return void page(confirmResultText(a, srcSite, "a form submit"));
        }
      }
      if (mainFrame) void setPatterns(net, xhrWanted(p.request.url));
      return void go();
    }

    // XHR / fetch / beacon / EventSource (and, in strict mode, every other kind). Only a site's own `block` rule
    // stops these, or the strict option: with "allowed sites only" (default `block`) an allowed page still loads
    // what it needs from other hosts; documents, frames, new tabs and form submits to unlisted sites are stopped above.
    const where = `${destSite}${pathOf(p.request.url)}`;
    if (dest.mode === "block" && (dest.key !== undefined || rules.strictSubrequests === true)) {
      record({ space: tab.spaceId, site: destSite, action: "request", target: `${method} to ${where}`, result: "blocked", rule: "block" });
      return void fail();
    }
    if (safe) return void go();
    if (src.mode === "read-only" && now() - (lastJs.get(targetId) ?? -Infinity) <= JS_WINDOW_MS) {
      record({ space: tab.spaceId, site: srcSite, action: "request", target: `${method} to ${where}`, result: "blocked", rule: "read-only", reason: "started within 1.5 s of the agent's script" });
      deps.notify?.(
        `btwin: ${RULE_BLOCKED} ${method} to ${where} was stopped: site ${srcSite} is read-only and the request started within ${JS_WINDOW_MS / 1000} s of your script (it may also be the page's own request, e.g. autosave or analytics).`,
      );
      return void fail();
    }
    if (src.mode === "confirm" && now() - (lastEvaluate.get(targetId) ?? -Infinity) <= JS_WINDOW_MS && !followUp(targetId, false)) {
      const a = await confirm(targetId, tab.windowId, srcSite, `script request ${method}`, where, "started within 1.5 s of the agent's page.evaluate", undefined);
      record({ space: tab.spaceId, site: srcSite, action: "request", target: `${method} to ${where}`, result: resultOf(a), rule: "confirm", reason: "started within 1.5 s of the agent's script" });
      if (a !== "approve") deps.notify?.(`btwin: ${RULE_BLOCKED} ${method} to ${where} was stopped: ${confirmResultText(a, srcSite, "a script request")}.`);
      return void (a === "approve" ? go() : fail());
    }
    return void go();
  };

  // ------------------------------------------------------------------ typing coalescing (log only)

  const flushTyping = (targetId: string) => {
    const t = typing.get(targetId);
    if (!t) return;
    clearTimeout(t.timer);
    typing.delete(targetId);
    record({ space: t.space, ...(t.site ? { site: t.site } : {}), action: "type", ...(t.target ? { target: t.target } : {}), text: t.text, secret: t.secret, result: "ok", ...(t.mode !== "allow" ? { rule: t.mode } : {}) });
  };
  /** `target`: the field (absent = the one typing already goes to). */
  const addTyping = (targetId: string, text: string, secret: boolean, site: string | undefined, space: number, mode: SiteMode, target?: string) => {
    flushScroll(targetId);
    const t = typing.get(targetId);
    if (t && t.secret === secret && (target === undefined || t.target === target)) {
      clearTimeout(t.timer);
      t.text += text;
      t.timer = setTimeout(() => flushTyping(targetId), 800);
      return;
    }
    if (t) flushTyping(targetId);
    typing.set(targetId, { text, secret, ...(target ? { target } : {}), site, space, mode, timer: setTimeout(() => flushTyping(targetId), 800) });
  };

  // ------------------------------------------------------------------ scroll coalescing (log only)

  const flushScroll = (targetId: string) => {
    const t = scrolling.get(targetId);
    if (!t) return;
    clearTimeout(t.timer);
    scrolling.delete(targetId);
    record({ space: t.space, ...(t.site ? { site: t.site } : {}), action: "scroll", text: t.dir, result: "ok", ...(t.mode !== "allow" ? { rule: t.mode } : {}) });
  };
  const addScroll = (targetId: string, dir: string, site: string | undefined, space: number, mode: SiteMode) => {
    flushTyping(targetId);
    const t = scrolling.get(targetId);
    if (t && t.dir === dir) {
      clearTimeout(t.timer);
      t.timer = setTimeout(() => flushScroll(targetId), 800);
      return;
    }
    if (t) flushScroll(targetId);
    scrolling.set(targetId, { dir, site, space, mode, timer: setTimeout(() => flushScroll(targetId), 800) });
  };
  /** Ends the pending typing and scrolling entries of a tab (before the next action is logged). */
  const flushAll = (targetId: string) => {
    flushTyping(targetId);
    flushScroll(targetId);
  };

  // ------------------------------------------------------------------ commands

  const urlTarget = (method: string, params: Record<string, unknown>): string | undefined =>
    method === "Page.navigate" || method === "Target.createTarget" ? (typeof params.url === "string" ? params.url : undefined) : undefined;

  offs.push(
    mux.registerInterceptor("*", async (ctx: InterceptContext): Promise<InterceptDecision | undefined> => {
      if (ctx.clientKind !== "sdk") return undefined;
      const method = ctx.command.method;
      const params = (ctx.command.params ?? {}) as Record<string, unknown>;
      const rules = deps.rules();

      const on = active();
      const tab = ctx.targetId ? deps.tab(ctx.targetId) : undefined;
      const mine = !!tab && tab.spaceId === ctx.spaceId;
      if (mine && deps.userInControl(tab.spaceId)) return undefined; // the SDK gate answers
      const site = tab ? siteOf(tab.url)?.host : undefined;

      // Destinations (navigate, new tab).
      const dest = urlTarget(method, params);
      if (dest !== undefined) {
        const r = on ? ruleFor(rules, dest) : { mode: "allow" as SiteMode, site: siteOf(dest)?.host };
        const kind: ActionKind = method === "Target.createTarget" ? "open" : "navigate";
        const destSite = siteOf(dest)?.host;
        if (r.mode === "block") {
          record({ ...(ctx.spaceId !== undefined ? { space: ctx.spaceId } : {}), ...(destSite ? { site: destSite } : {}), action: kind, result: "blocked", rule: "block" });
          return refuse(`site ${destSite} is blocked`);
        }
        record({ ...(ctx.spaceId !== undefined ? { space: ctx.spaceId } : {}), ...(destSite ? { site: destSite } : {}), action: kind, result: "ok", ...(r.mode !== "allow" ? { rule: r.mode } : {}) });
        if (method === "Page.navigate" && mine && on) await ensureNet(ctx.targetId!);
        return undefined;
      }
      if (!mine || !ctx.targetId) return undefined;
      const targetId = ctx.targetId;
      const rule = on ? ruleFor(rules, tab.url) : { mode: "allow" as SiteMode };
      const mode = rule.mode;
      const space = tab.spaceId;
      const base = { space, ...(site ? { site } : {}), ...(mode !== "allow" ? { rule: mode } : {}) };
      if (on && !nets.has(targetId)) void ensureNet(targetId);

      // block: nothing but setup and leaving.
      if (mode === "block" && !BLOCK_SITE_PASS.test(method)) {
        const last = blockLogged.get(targetId) ?? -Infinity;
        if (now() - last > 2_000) {
          blockLogged.set(targetId, now());
          record({ ...base, action: "act", target: method, result: "blocked" });
        }
        return refuse(`site ${site} is blocked`);
      }

      // Reload and back / forward (a line in the bar's activity).
      if (method === "Page.reload" || method === "Page.navigateToHistoryEntry") {
        flushAll(targetId);
        let dir: string | undefined;
        if (method === "Page.navigateToHistoryEntry") {
          try {
            const h = (await ctx.forward("Page.getNavigationHistory", {}, ctx.command.sessionId)) as { currentIndex?: number; entries?: { id?: number }[] };
            const to = (h?.entries ?? []).findIndex((e) => e?.id === params.entryId);
            if (to >= 0 && typeof h.currentIndex === "number") dir = to < h.currentIndex ? "back" : "forward";
          } catch {
            /* direction unknown */
          }
        }
        record({ ...base, action: method === "Page.reload" ? "reload" : "history", ...(dir ? { text: dir } : {}), result: "ok" });
        return undefined;
      }

      // Script calls open the network window.
      if (method.startsWith("Runtime.") && (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn" || method === "Runtime.runScript")) {
        lastJs.set(targetId, now());
        if (method === "Runtime.evaluate" && isPageEvaluate(params)) lastEvaluate.set(targetId, now());
      }

      // SDK element calls (fill / focus / select / upload).
      if (method === "Runtime.callFunctionOn" && typeof params.functionDeclaration === "string" && typeof params.objectId === "string") {
        const hit = SDK_ELEMENT_CALLS.find(([prefix]) => (params.functionDeclaration as string).startsWith(prefix));
        if (hit) {
          const [, kind] = hit;
          if (mode === "read-only") {
            const t = await probe.ofObject(ctx, params.objectId as string);
            record({ ...base, action: kind, target: describeTarget(t), result: "blocked" });
            return refuse(`site ${site} is read-only (${kind === "focus" ? "press" : kind})`);
          }
          if (kind === "select" || kind === "upload") {
            flushAll(targetId);
            const choices = kind === "select" && Array.isArray(params.arguments) ? (params.arguments[0] as { value?: unknown } | undefined)?.value : undefined;
            const t = await probe.ofObject(ctx, params.objectId as string, choices);
            record({ ...base, action: kind, target: describeTarget(t), ...(t?.option ? { text: t.option } : {}), result: "ok" });
          }
          return undefined;
        }
      }

      if (method === "DOM.setFileInputFiles") {
        const n = Array.isArray(params.files) ? params.files.length : 0;
        if (mode === "read-only") {
          record({ ...base, action: "upload", target: `${n} file(s)`, result: "blocked" });
          return refuse(`site ${site} is read-only (upload)`);
        }
        return undefined;
      }

      if (!method.startsWith("Input.")) return undefined;
      if (isPassiveInput(method, params.type)) {
        const dir = scrollDirection(method, params);
        if (dir) addScroll(targetId, dir, site, space, mode);
        return undefined;
      }

      // read-only: every other input fails.
      if (mode === "read-only") {
        if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
          const t = await probe.atPoint(ctx, Number(params.x), Number(params.y));
          record({ ...base, action: "click", target: describeTarget(t), result: "blocked" });
          return refuse(`site ${site} is read-only (click)`);
        }
        if (method === "Input.dispatchMouseEvent") return refuse(`site ${site} is read-only (click)`);
        if (method === "Input.insertText") {
          const t = await probe.focused(ctx);
          record({ ...base, action: "type", text: String(params.text ?? ""), secret: !!t?.secret, target: describeTarget(t), result: "blocked" });
          return refuse(`site ${site} is read-only (type)`);
        }
        if (method === "Input.dispatchKeyEvent") {
          if (params.type === "keyDown" || params.type === "rawKeyDown") record({ ...base, action: "press", text: keyName(params), result: "blocked" });
          return refuse(`site ${site} is read-only (press)`);
        }
        record({ ...base, action: "act", target: method, result: "blocked" });
        return refuse(`site ${site} is read-only (${method.replace("Input.", "")})`);
      }

      // allow / confirm: log, and on confirm ask before irreversible steps.
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        flushAll(targetId);
        const t = await probe.atPoint(ctx, Number(params.x), Number(params.y));
        const reason = mode === "confirm" ? irreversibleReason(rules, t, "click") : undefined;
        if (reason) {
          const target = describeTarget(t);
          const a = await confirm(targetId, tab.windowId, site ?? "", "click", target, reason, holdMs, { role: t?.role, name: t?.name, point: { x: Number(params.x), y: Number(params.y) } });
          record({ ...base, action: "click", target, result: resultOf(a), reason });
          if (a !== "approve") return refuse(confirmResultText(a, site ?? "", `click ${target}`));
          allowFollowUp(targetId);
          return undefined;
        }
        record({ ...base, action: "click", target: describeTarget(t), result: "ok" });
        return undefined;
      }
      if (method === "Input.insertText") {
        const t = await probe.focused(ctx);
        addTyping(targetId, String(params.text ?? ""), !!t?.secret, site, space, mode, t && t.role ? describeTarget(t) : undefined);
        return undefined;
      }
      if (method === "Input.dispatchKeyEvent" && (params.type === "keyDown" || params.type === "rawKeyDown" || params.type === "char")) {
        const key = keyName(params);
        const via = key === "Enter" ? "enter" : key === " " || key === "Space" ? "space" : undefined;
        if (via && mode === "confirm" && params.type !== "char") {
          flushAll(targetId);
          const t = await probe.focused(ctx);
          const reason = irreversibleReason(rules, t, via);
          if (reason) {
            const target = describeTarget(t);
            const a = await confirm(targetId, tab.windowId, site ?? "", `press ${key === " " ? "Space" : key}`, target, reason, holdMs, { role: t?.role, name: t?.name });
            record({ ...base, action: "press", text: key, target, result: resultOf(a), reason });
            if (a !== "approve") return refuse(confirmResultText(a, site ?? "", `press ${key} on ${target}`));
            allowFollowUp(targetId);
            return undefined;
          }
        }
        if (params.type === "char") return undefined;
        const text = typeof params.text === "string" ? params.text : "";
        const plainChar = text.length > 0 && [...text].length === 1 && !(Number(params.modifiers ?? 0) & ~8) && key !== "Enter";
        if (plainChar) {
          const cur = typing.get(targetId);
          if (cur) addTyping(targetId, text, cur.secret, site, space, mode);
          else {
            const f = await probe.focused(ctx);
            addTyping(targetId, text, !!f?.secret, site, space, mode, f && f.role ? describeTarget(f) : undefined);
          }
        } else {
          // Enter names its field: it is the step that usually sends what was typed.
          let field: string | undefined;
          if (key === "Enter") {
            field = typing.get(targetId)?.target;
            if (!field) {
              const f = await probe.focused(ctx);
              if (f && f.role) field = describeTarget(f);
            }
          }
          flushAll(targetId);
          record({ ...base, action: "press", ...(field ? { target: field } : {}), text: key, result: "ok" });
        }
        return undefined;
      }
      return undefined;
    }),
  );

  offs.push(
    mux.onBrowserEvent((ev) => {
      if (ev.method === "Target.targetDestroyed") {
        const t = String((ev.params as { targetId?: string })?.targetId ?? "");
        flushAll(t);
        dropNet(t);
        lastJs.delete(t);
        lastEvaluate.delete(t);
        grants.delete(t);
        followUps.delete(t);
        denied.delete(t);
        blockLogged.delete(t);
      } else if (ev.method === "Target.detachedFromTarget") {
        worlds.forget(String((ev.params as { sessionId?: string })?.sessionId ?? ""));
      }
    }),
  );
  offs.push(
    deps.onRulesChange(() => {
      if (!active()) {
        for (const t of [...nets.keys()]) dropNet(t);
        return;
      }
      for (const [t, net] of nets) void setPatterns(net, xhrWanted(deps.tab(t)?.url));
    }),
  );

  return {
    dispose() {
      for (const t of [...typing.keys()]) flushTyping(t);
      for (const t of [...scrolling.keys()]) flushScroll(t);
      for (const t of [...nets.keys()]) dropNet(t);
      for (const off of offs.splice(0)) off();
      worlds.clear();
    },
  };
}

/** `down` / `up` / `side` of a wheel event or scroll gesture; `undefined` for mouse moves and zero scrolls. */
function scrollDirection(method: string, params: Record<string, unknown>): string | undefined {
  let x = 0;
  let y = 0;
  if (method === "Input.dispatchMouseEvent" && params.type === "mouseWheel") {
    x = Number(params.deltaX ?? 0);
    y = Number(params.deltaY ?? 0);
  } else if (method === "Input.synthesizeScrollGesture") {
    // Gesture distances are finger moves: a negative y scrolls the page down.
    x = -Number(params.xDistance ?? 0);
    y = -Number(params.yDistance ?? 0);
  } else return undefined;
  if (!Number.isFinite(x)) x = 0;
  if (!Number.isFinite(y)) y = 0;
  if (Math.abs(y) >= Math.abs(x) && y !== 0) return y > 0 ? "down" : "up";
  return x !== 0 ? "side" : undefined;
}

/** Key name of a key event (`Enter`, `a`, `Control+A` …). */
function keyName(params: Record<string, unknown>): string {
  const key = typeof params.key === "string" && params.key ? params.key : typeof params.text === "string" ? params.text : String(params.code ?? "");
  const m = Number(params.modifiers ?? 0);
  const mods = [m & 2 ? "Control" : "", m & 1 ? "Alt" : "", m & 4 ? "Meta" : ""].filter(Boolean);
  return mods.length && key.length === 1 ? `${mods.join("+")}+${key}` : key;
}
