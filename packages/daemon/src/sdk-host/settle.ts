/**
 * Smart settle, daemon side: waits until a tab has stopped changing after an action, or a cap runs out.
 *
 * - DOM: the watch in the daemon's isolated world (`DOM_WATCH_EXPR`, `@wwt/protocol` settle.ts), read with short
 *   synchronous probes from here (Node timers are not throttled in hidden tabs, page timers are).
 * - Network: the tab's internal session with `Network.enable` (events only; bodies are not kept). Counted: document,
 *   script, XHR and fetch requests started since the action, minus tracking hosts ({@link isTrackingUrl}), until their
 *   response headers come (then body chunks still count as activity). Images, fonts, media, beacons, web sockets and
 *   event streams are not waited for.
 * - Then two animation frames without a DOM change (bounded: hidden tabs draw none).
 *
 * The answer always says whether it settled or ran into the cap (and why). Engine only: no window, no app.
 * @module
 */

import { DOM_FRAMES_EXPR, DOM_STATUS_EXPR, DOM_WATCH_EXPR, isTrackingUrl, type InternalSession, type SettleArgs, type SettleResult } from "@wwt/protocol";

/** Request types that are waited for. */
const COUNTED_TYPES: ReadonlySet<string> = new Set(["Document", "Script", "XHR", "Fetch"]);
/** Requests older than this are dropped from the open list (lost events, long polls). */
const STALE_MS = 30_000;
/** Poll step while waiting (ms). */
const STEP_MS = 15;
/** A DOM change at least this old has been drawn (two frames at 60 Hz plus slack). */
const FRAMES_DRAWN_MS = 50;
/** Longest wait for the two frames (ms). */
const FRAMES_MS = 60;

interface Req {
  at: number;
  /** Counted type, not a tracking host of the daemon list. */
  counted: boolean;
  host: string;
  /** Headers came: no longer waited for (a body the page never reads keeps a request open in Chrome); body chunks still count as activity. */
  responded?: boolean;
}

/** Open requests and last activity of one tab. */
class TabNet {
  readonly open = new Map<string, Req>();
  /** Last start or end of a counted request. */
  lastAt = 0;
  /** Last start of a counted request. */
  lastStartAt = 0;
  /** Tracking requests seen (left out). */
  ignored = 0;
  constructor(readonly off: () => void) {}

  /** Counted requests open that started at `since` or later; `extra` hosts (per call) left out. */
  pending(since: number, now: number, extra: readonly string[]): number {
    let n = 0;
    for (const [id, r] of this.open) {
      if (now - r.at > STALE_MS) this.open.delete(id);
      else if (r.counted && !r.responded && r.at >= since && !(extra.length && extra.some((h) => r.host === h || r.host.endsWith(`.${h}`)))) n++;
    }
    return n;
  }
}

/** Options of {@link Settler}. */
export interface SettlerOptions {
  /** Internal session of a tab. */
  session(targetId: string): Promise<InternalSession>;
  /** Isolated-world evaluation in the tab. */
  evaluate(targetId: string, expression: string, options?: { awaitPromise?: boolean }): Promise<unknown>;
  /** More hosts to leave out (daemon option / `WWT_TRACKING_HOSTS_EXTRA`). */
  extraHosts?: readonly string[];
  /** Turn the built-in tracking list off (`WWT_TRACKING_HOSTS=off`). */
  trackingOff?: boolean;
  /** Clock (tests). */
  now?: () => number;
  log?: (...args: unknown[]) => void;
}

/** The page facts of a watch read that go into the answer. */
const facts = (st: { doc?: number; url?: string; view?: string }) => ({
  ...(typeof st.doc === "number" ? { doc: st.doc } : {}),
  ...(typeof st.url === "string" ? { url: st.url } : {}),
  ...(typeof st.view === "string" ? { view: st.view } : {}),
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function bounded<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]).finally(() => clearTimeout(timer));
}

/** Settle waits for the tabs of one daemon. */
export class Settler {
  private readonly nets = new Map<string, Promise<TabNet | undefined>>();
  private readonly now: () => number;

  constructor(private readonly opts: SettlerOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * Starts watching a tab (DOM watch + network events), once; called before an action (the `state` probe) so the
   * requests the action starts are seen. Never throws.
   */
  async watch(targetId: string): Promise<void> {
    await Promise.all([this.net(targetId), this.opts.evaluate(targetId, `void ${DOM_WATCH_EXPR}`).catch(() => undefined)]);
  }

  /** Forgets a tab (closed). */
  forget(targetId: string): void {
    const p = this.nets.get(targetId);
    this.nets.delete(targetId);
    void p?.then((n) => n?.off());
  }

  private net(targetId: string): Promise<TabNet | undefined> {
    let p = this.nets.get(targetId);
    if (!p) {
      p = this.attach(targetId);
      this.nets.set(targetId, p);
    }
    return p;
  }

  private async attach(targetId: string): Promise<TabNet | undefined> {
    try {
      const session = await this.opts.session(targetId);
      const extra = this.opts.extraHosts ?? [];
      const off = this.opts.trackingOff ?? false;
      let net: TabNet | undefined;
      const unsubscribe = session.onEvent((e) => {
        if (!net) return;
        const p = (e.params ?? {}) as { requestId?: string; type?: string; request?: { url?: string } };
        const id = p.requestId;
        if (typeof id !== "string") return;
        const t = this.now();
        if (e.method === "Network.requestWillBeSent") {
          if (net.open.has(id)) return; // redirect: same request
          const url = String(p.request?.url ?? "");
          const tracking = isTrackingUrl(url, extra, off);
          if (tracking) net.ignored++;
          const counted = !tracking && COUNTED_TYPES.has(String(p.type ?? "")) && !url.startsWith("data:");
          let host = "";
          try {
            host = new URL(url).hostname.toLowerCase();
          } catch {
            host = "";
          }
          net.open.set(id, { at: t, counted, host });
          if (counted) net.lastAt = net.lastStartAt = t;
        } else if (e.method === "Network.responseReceived" || e.method === "Network.dataReceived") {
          const r = net.open.get(id);
          if (r) r.responded = true;
          if (r?.counted) net.lastAt = t;
        } else if (e.method === "Network.loadingFinished" || e.method === "Network.loadingFailed") {
          const r = net.open.get(id);
          net.open.delete(id);
          if (r?.counted) net.lastAt = t;
        }
      });
      net = new TabNet(() => {
        unsubscribe();
        void session.send("Network.disable").catch(() => undefined);
      });
      await session.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
      return net;
    } catch (e) {
      this.opts.log?.("settle: network watch failed", e);
      this.nets.delete(targetId);
      return undefined;
    }
  }

  /** Waits until the tab is quiet (see the module) or the cap runs out. */
  async wait(targetId: string, args: SettleArgs): Promise<SettleResult> {
    const t0 = this.now();
    const deadline = t0 + args.capMs;
    const netDeadline = t0 + Math.max(args.capMs, args.netCapMs ?? 0);
    const since = t0 - args.sinceMs;
    const net = await this.net(targetId);
    const extra = args.ignoreHosts ?? [];
    const ignoredBefore = net?.ignored ?? 0;
    let lastVersion: number | undefined;
    let reason: SettleResult["reason"] = "dom";
    let pending = 0;
    let reacted = false;
    for (;;) {
      const now = this.now();
      let st: { version: number; idleMs: number; contentIdleMs?: number; ageMs: number; hidden?: boolean; broken?: boolean; doc?: number; url?: string; view?: string } | undefined;
      try {
        st = (await this.opts.evaluate(targetId, DOM_STATUS_EXPR)) as typeof st;
      } catch {
        st = undefined;
      }
      if (!st || typeof st.version !== "number") return { settled: false, reason: "error", waitedMs: this.now() - t0 };
      lastVersion = st.version;
      const sinceAction = now - since;
      if (!reacted && ((typeof st.contentIdleMs === "number" && st.contentIdleMs < sinceAction && st.contentIdleMs < st.ageMs) || (net && net.lastStartAt >= since))) reacted = true;
      pending = net ? net.pending(since, now, extra) : 0;
      const domIdle = Math.min(st.idleMs, st.ageMs, now - since);
      const netIdle = net ? now - Math.max(net.lastAt, since) : now - since;
      if (!pending && domIdle >= args.quietMs && netIdle >= args.quietMs) {
        // Frames were drawn since a change that old (foreground tab); only a recent change needs the two-frame check.
        // quietMs 0 is a plain read of the watch (the DOM version mark of the snapshot delta): no frame wait.
        if (args.quietMs === 0 || Math.min(st.idleMs, st.ageMs) >= FRAMES_DRAWN_MS || st.hidden) return { settled: true, waitedMs: this.now() - t0, version: st.version, ...facts(st), reacted, ...(net ? { ignored: net.ignored - ignoredBefore } : {}) };
        const f = (await bounded(this.opts.evaluate(targetId, DOM_FRAMES_EXPR, { awaitPromise: true }).catch(() => undefined), FRAMES_MS)) as { version?: number } | undefined;
        if (!f || f.version === st.version) {
          return { settled: true, waitedMs: this.now() - t0, version: f?.version ?? st.version, ...facts(st), reacted, ...(net ? { ignored: net.ignored - ignoredBefore } : {}) };
        }
        lastVersion = f.version;
      }
      reason = pending ? "network" : "dom";
      // While a request is open: up to netDeadline. Once one answered late: long enough for the change it brings.
      const end = pending ? netDeadline : Math.max(deadline, Math.min(netDeadline, (net?.lastAt ?? 0) >= since ? net!.lastAt + 2 * args.quietMs : 0));
      if (this.now() >= end) break;
      const need = Math.max(args.quietMs - domIdle, args.quietMs - netIdle, 0);
      await sleep(Math.max(1, Math.min(end - this.now(), pending ? STEP_MS : Math.max(STEP_MS, Math.min(need, 50)))));
    }
    return { settled: false, reason, reacted, waitedMs: this.now() - t0, ...(lastVersion !== undefined ? { version: lastVersion } : {}), pending, ...(net ? { ignored: net.ignored - ignoredBefore } : {}) };
  }
}
