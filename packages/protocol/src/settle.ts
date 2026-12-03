/**
 * Smart settle: "has the page stopped changing after an action?" without a fixed wait.
 *
 * The page side is a DOM watch in the daemon's isolated world of the tab (page scripts cannot see or hook it): one
 * MutationObserver per document that counts meaningful changes (`version`) and remembers when the last one happened.
 * The daemon reads it with short, synchronous probes and adds what only it can see: network requests still open
 * (analytics / ad / tracking requests left out). Settled = no meaningful DOM change and no counted request for
 * `quietMs`, then two animation frames without a change; or the cap ran out (reported, never hidden).
 *
 * The same watch is the DOM version counter of the snapshot delta: an unchanged `version` means "nothing on the
 * page changed since then".
 *
 * Sources here are fixed strings; a script only sends numbers (checked by {@link settleArgs}), never code.
 * @module
 */

/** Global (in the daemon's isolated world only) that holds the watch of the current document. */
export const DOM_WATCH_KEY = "__wwtDomWatch";

/**
 * Installs the watch once per document (idempotent) and evaluates to it. Meaningful changes: nodes added or removed,
 * text changed, and the attributes that change what is shown or what can be done (class, style, hidden, open,
 * disabled, checked, value, src, href, aria-*, role). Changes inside the focused text field (typing, its own
 * autocomplete markup) do not count.
 */
export const DOM_WATCH_EXPR = `(() => {
  const k = ${JSON.stringify(DOM_WATCH_KEY)};
  let w = globalThis[k];
  if (w && w.doc === document) return w;
  const now = performance.now();
  w = { doc: document, version: 0, lastAt: now, installedAt: now, contentAt: now - 1e9 };
  const editing = (n) => {
    const a = document.activeElement;
    if (!a || a === document.body) return false;
    if (!(a.isContentEditable || a.nodeName === "INPUT" || a.nodeName === "TEXTAREA")) return false;
    return a === n || (n && a.contains(n));
  };
  const ATTR = /^(class|style|hidden|open|disabled|checked|selected|value|src|href|aria-[a-z-]+|role)$/;
  try {
    new MutationObserver((recs) => {
      let m = 0, c = 0;
      for (const r of recs) {
        if (editing(r.target)) continue;
        if (r.type === "characterData") { m++; c++; }
        else if (r.type === "childList") { if (r.addedNodes.length || r.removedNodes.length) { m++; c++; } }
        else if (ATTR.test(r.attributeName || "")) m++;
      }
      if (m) { w.version += m; w.lastAt = performance.now(); }
      if (c) w.contentAt = w.lastAt;
    }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  } catch (e) { w.broken = true; }
  globalThis[k] = w;
  return w;
})()`;

/** Synchronous read of the watch: `{ version, idleMs, ageMs, hidden, doc, url, view }` (idle since the last change, age of the watch, document, URL, scroll and viewport). */
export const DOM_STATUS_EXPR = `(() => {
  const w = ${DOM_WATCH_EXPR};
  const now = performance.now();
  return { version: w.version, idleMs: Math.round(now - w.lastAt), contentIdleMs: Math.round(now - w.contentAt), ageMs: Math.round(now - w.installedAt), hidden: !!document.hidden, broken: !!w.broken, doc: performance.timeOrigin, url: location.href, view: scrollX + "," + scrollY + "," + innerWidth + "x" + innerHeight };
})()`;

/** Waits two animation frames (awaitPromise) and evaluates to the watch's version; the daemon bounds the wait (hidden tabs get no frames). */
export const DOM_FRAMES_EXPR = `new Promise((resolve) => {
  const w = ${DOM_WATCH_EXPR};
  requestAnimationFrame(() => requestAnimationFrame(() => resolve({ version: w.version })));
})`;

/** Arguments of one settle wait (the `quiet` read probe). */
export interface SettleArgs {
  /** No change for this long counts as settled (ms, 0–1000). */
  quietMs: number;
  /** Longest wait (ms, 0–2000); past it the answer is "not settled". */
  capMs: number;
  /** How long ago the action started (ms, 0–600000): requests and changes before it do not count. */
  sinceMs: number;
  /** While a counted request is still open the wait may go on until this (ms, 0–2000; default `capMs`). */
  netCapMs?: number;
  /** More hosts to leave out (suffix match), at most 50. */
  ignoreHosts?: string[];
}

/** Answer of one settle wait. */
export interface SettleResult {
  /** True when the page was quiet for `quietMs`; false when the cap ran out first. */
  settled: boolean;
  /** Why not settled: the DOM kept changing, or requests were still open. */
  reason?: "dom" | "network" | "error";
  /** Time spent waiting (ms). */
  waitedMs: number;
  /** DOM version at the end (see {@link DOM_WATCH_EXPR}). */
  version?: number;
  /** Counted requests still open at the end. */
  pending?: number;
  /** Requests left out as tracking while waiting. */
  ignored?: number;
  /** The document (its `performance.timeOrigin`): another value = another document, whatever the version. */
  doc?: number;
  /**
   * True when the page reacted to the action: content changed (nodes added / removed, text changed; attribute-only
   * changes such as a pressed-button class do not count) or a counted request started since the action.
   */
  reacted?: boolean;
  /** URL, scroll and viewport at the end (`"x,y,WxH"`). */
  url?: string;
  view?: string;
}

/** Default "quiet for" (ms). */
export const SETTLE_QUIET_MS = 60;
/** Default cap while a counted request is open, from the end of the action (ms). */
export const SETTLE_NET_CAP_MS = 1000;
/** Hard upper bound of one wait (ms). */
export const SETTLE_CAP_MAX_MS = 2000;

const HOST_RE = /^[a-z0-9.-]{1,120}$/i;

/** Checks the `quiet` probe arguments key by key; the clean copy or an error. */
export function settleArgs(args: unknown): SettleArgs | { error: string } {
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "settle arguments must be an object" };
  const a = args as Record<string, unknown>;
  const int = (v: unknown, max: number) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;
  if (!int(a.quietMs, 1000) || !int(a.capMs, SETTLE_CAP_MAX_MS) || !int(a.sinceMs, 600_000)) return { error: "bad settle arguments" };
  if (a.netCapMs !== undefined && !int(a.netCapMs, SETTLE_CAP_MAX_MS)) return { error: "bad settle arguments" };
  const extra = Object.keys(a).find((k) => !["quietMs", "capMs", "sinceMs", "netCapMs", "ignoreHosts"].includes(k));
  if (extra) return { error: `bad settle argument ${JSON.stringify(extra.slice(0, 40))}` };
  let ignoreHosts: string[] | undefined;
  if (a.ignoreHosts !== undefined) {
    if (!Array.isArray(a.ignoreHosts) || a.ignoreHosts.length > 50 || !a.ignoreHosts.every((h) => typeof h === "string" && HOST_RE.test(h))) return { error: "bad settle ignoreHosts" };
    ignoreHosts = (a.ignoreHosts as string[]).map((h) => h.toLowerCase());
  }
  return { quietMs: a.quietMs as number, capMs: a.capMs as number, sinceMs: a.sinceMs as number, ...(a.netCapMs !== undefined ? { netCapMs: a.netCapMs as number } : {}), ...(ignoreHosts ? { ignoreHosts } : {}) };
}

/**
 * Hosts whose requests are not waited for (suffix match on the request's host): analytics, ads, tag managers, session
 * recorders. Used only to decide how long to wait; never for success or failure, snapshot content or error text.
 */
export const TRACKING_HOSTS: readonly string[] = [
  "google-analytics.com",
  "analytics.google.com",
  "googletagmanager.com",
  "googleadservices.com",
  "doubleclick.net",
  "googlesyndication.com",
  "adservice.google.com",
  "facebook.net",
  "connect.facebook.net",
  "criteo.com",
  "criteo.net",
  "omtrdc.net",
  "demdex.net",
  "hotjar.com",
  "hotjar.io",
  "amplitude.com",
  "mixpanel.com",
  "segment.io",
  "segment.com",
  "branch.io",
  "appsflyer.com",
  "clarity.ms",
  "taboola.com",
  "outbrain.com",
  "scorecardresearch.com",
  "newrelic.com",
  "nr-data.net",
  "datadoghq.com",
  "browser-intake-datadoghq.com",
  "wcs.naver.net",
  "lcs.naver.com",
  "tivan.naver.com",
  "pixel.kakao.com",
  "stat.tiara.kakao.com",
  "analytics.kakao.com",
  "bat.bing.com",
  "ads.linkedin.com",
  "px.ads.linkedin.com",
  "analytics.tiktok.com",
  "ct.pinterest.com",
];

/** Paths that are tracking on hosts that also serve real content. */
const TRACKING_PATHS: ReadonlyArray<[string, RegExp]> = [
  ["facebook.com", /^\/tr\b/],
  ["google.com", /^\/(pagead|ads)\//],
];

const hostMatch = (host: string, list: readonly string[]) => list.some((h) => host === h || host.endsWith(`.${h}`));

/** True when the URL is a tracking request (see {@link TRACKING_HOSTS}); `extra` adds hosts, `off` turns the list off. */
export function isTrackingUrl(url: string, extra: readonly string[] = [], off = false): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (extra.length && hostMatch(host, extra)) return true;
  if (off) return false;
  if (hostMatch(host, TRACKING_HOSTS)) return true;
  return TRACKING_PATHS.some(([h, p]) => (host === h || host.endsWith(`.${h}`)) && p.test(u.pathname));
}
