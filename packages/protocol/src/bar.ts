/**
 * What the floating bar shows for a task space. Pure: the menu bar app's bar window and the
 * in-page layer both read it, so the two never disagree.
 *
 * Words are i18n keys (`bar.*`); the screen translates them.
 *
 * @module
 */

import type { SpaceOwnership } from "./space.js";

/** The bar's phase. */
export type BarPhase = "working" | "yourTurn" | "confirm" | "done" | "disconnected";

/** A bar button. */
export type BarButton = "takeOver" | "giveBack" | "stop";

/** What the bar is built from (a `HostSpace` plus what the app knows). */
export interface BarInput {
  ownership: SpaceOwnership;
  /** The agent's name for the space. */
  name: string;
  /** The person's label (`spaces.rename`), shown instead of `name`. */
  label?: string;
  /** The agent's progress line (`setAgentTaskState`). */
  stateText?: string;
  /** Set while the person has control after `handOff()`. */
  handOff?: { message: string; url?: string; nowUrl?: string };
  /** A question waiting for the person (site rule confirm, approval request). */
  confirm?: { text: string };
  /** The in-window extension; `"missing"` when it is not connected. */
  extension?: "connected" | "missing";
  /** `false` when the app lost the daemon. */
  daemon?: boolean;
  /** How many Chrome windows the space has tabs in (one bar each), and this bar's window's tabs. */
  windowCount?: number;
  windowTabs?: { targetId: string; agent: boolean }[];
}

/** The fold-out part above the bar. */
export type BarPanel =
  | { kind: "handoff"; message: string; leftSignIn: boolean }
  | { kind: "confirm"; text: string };

/** What the bar shows. */
export interface BarView {
  phase: BarPhase;
  /** Space name to show. */
  title: string;
  /** i18n key of the status word next to the title. */
  statusKey: string;
  /** The agent's progress line, when working: its first phrase, about {@link DETAIL_MAX} characters (the bar's second
   * line never wraps). */
  detail?: string;
  /** The whole progress line (tooltip, activity tab). */
  detailFull?: string;
  /** When the space spans windows: how many of its tabs are in this bar's window (i18n `bar.tabsHere`). */
  tabsHere?: number;
  /** Buttons, left to right (stop always asks once). */
  buttons: BarButton[];
  /** Shown above the bar; absent = folded away. */
  panel?: BarPanel;
}

/** Same pattern as the in-page layer's "left the sign-in page" hint (daemon `SIGN_IN_URL`). */
export const SIGN_IN_URL = /(^https?:\/\/(accounts?|login|signin|auth|sso|id|nid)\.)|[/?#&=](log-?in|sign-?in|signon|auth(orize)?|oauth2?|sso|session)(\b|[/?#&=._-])/i;

/** True when the tab was handed over on a sign-in page and is now on a page that is not one. */
export function leftSignIn(h: { url?: string; nowUrl?: string } | undefined): boolean {
  return !!h?.url && SIGN_IN_URL.test(h.url) && !!h.nowUrl && h.nowUrl !== h.url && !SIGN_IN_URL.test(h.nowUrl);
}

/** Longest status line on the bar (characters). */
export const DETAIL_MAX = 20;

/** The first phrase of the agent's progress line, cut to {@link DETAIL_MAX} characters with "…". */
export function shortDetail(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  const first = one.split(/(?<=[.!?。！？;；])\s|\s[-–—|·]\s|,\s|\s\(/)[0]?.trim() || one;
  const chars = Array.from(first);
  return chars.length > DETAIL_MAX ? chars.slice(0, DETAIL_MAX - 1).join("").trimEnd() + "…" : first;
}

/** See the module comment. */
export function barView(s: BarInput): BarView {
  const v = barViewOf(s);
  // a space over several windows: each bar says how many of its tabs are here; the agent's own window keeps the usual
  // words, the others say the agent works elsewhere (control still applies to the whole space)
  if ((s.windowCount ?? 1) > 1) {
    v.tabsHere = s.windowTabs?.length ?? 0;
    if (v.phase === "working" && !(s.windowTabs ?? []).some((t) => t.agent)) {
      v.statusKey = "bar.elsewhere";
      delete v.detail;
      delete v.detailFull;
    }
  }
  return v;
}

function barViewOf(s: BarInput): BarView {
  const title = s.label || s.name;
  if (s.daemon === false || s.extension === "missing") return { phase: "disconnected", title, statusKey: "bar.disconnected", buttons: [] };
  if (s.ownership === "user") return { phase: "done", title, statusKey: "bar.done", buttons: [] };
  if (s.ownership === "agentDelegatedToUser") {
    const panel: BarPanel | undefined = s.handOff ? { kind: "handoff", message: s.handOff.message, leftSignIn: leftSignIn(s.handOff) } : undefined;
    return { phase: "yourTurn", title, statusKey: "bar.wait", buttons: ["giveBack", "stop"], ...(panel ? { panel } : {}) };
  }
  if (s.confirm) return { phase: "confirm", title, statusKey: "bar.confirm", buttons: ["takeOver", "stop"], panel: { kind: "confirm", text: s.confirm.text } };
  return { phase: "working", title, statusKey: "bar.agent", ...(s.stateText ? { detail: shortDetail(s.stateText), detailFull: s.stateText } : {}), buttons: ["takeOver", "stop"] };
}

// --- what the engine gives a bar (or any app that draws its own) for three optional features ------------------
// Each is an engine option, off by default (`WWT_BAR_CONFIRM`, `WWT_BAR_POPUPS`, `WWT_BAR_WAITING` = 1, or the
// daemon's `barFeatures` option). Off = the field is never set, so `bar.poll` answers exactly as before.

/** Engine features (all off by default). */
export interface BarFeatures {
  /** Ghost approval: the site-rule confirm question goes to the bar (else the extension's confirm window, as before). */
  confirm?: boolean;
  /** A line when the agent's action closed popups on the page (the engine itself never closes any). */
  popups?: boolean;
  /** Another window of the space waits for the person. */
  waiting?: boolean;
}

/**
 * Ghost approval: the engine stopped before an irreversible step (a site with a `confirm` rule) and asks. Answer with
 * host API `bar.confirm { spaceId, id, answer }` between `readyAt` and `expiresAt`; anything else is refused. Never
 * approved without the person; no answer by `expiresAt` = cancelled by the engine (with or without a bar).
 */
export interface BarConfirm {
  /** One per question; answers name it. */
  id: string;
  action: "click" | "submit" | "select" | "other";
  /** The control: its name ('Pay now') and role. */
  target: { name: string; role?: "button" | "link" | "field" };
  /** Where (the page's site name when it has one, else the host). */
  site: string;
  /** Text shown on the page near the control, already short: an amount, the last 4 card digits as the page shows them. */
  values?: { kind: "amount" | "card" | "text"; text: string }[];
  irreversible: boolean;
  /** ms since epoch. */
  askedAt: number;
  /** askedAt + {@link CONFIRM_READY_MS}: an earlier answer is refused. */
  readyAt: number;
  /** askedAt + {@link CONFIRM_EXPIRE_MS}: the engine cancels. */
  expiresAt: number;
  /** Chrome window of the page (to say "in another window"). */
  windowId?: number;
}

/** A ghost approval can be answered this long after it was asked (ms). */
export const CONFIRM_READY_MS = 300;
/** A ghost approval is cancelled this long after it was asked (ms). */
export const CONFIRM_EXPIRE_MS = 60_000;

/** Popups that the agent's last action(s) on a site closed (read from the page before and after; never closed by the engine). */
export interface BarPopups {
  at: number;
  closed: number;
  /** Short names, at most 3. */
  names: string[];
  site: string;
  /** The person turned the line off for this site (`bar.popupsOff`). Never set while off: no line is given then. */
  off: boolean;
}

/** Another window of the space waits for the person (shown when the space has more than one window). */
export interface BarWaiting {
  windowId: number;
  /** Short: "Sign in with Google". */
  what: string;
  reason: "handOff" | "confirm" | "signIn";
}
