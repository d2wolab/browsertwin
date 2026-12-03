/**
 * The task log (hardened plan S4): who did what to which Space, as JSONL.
 *
 * Recorded: Space created/closed, tab set changes (origins only), ownership changes (hand-off, take-over,
 * give-back, with reason key and source), raw CDP use by agent scripts (method names and counts, never
 * parameters), permission handling, Chrome exits, recovery and clean-up actions.
 *
 * Never recorded: URLs beyond scheme and host, typed text and key values, cookies and passwords,
 * page content, titles, snapshot bodies, CDP parameters and results. The log API has no parameter that
 * could carry them; {@link scrubFields} and {@link FORBIDDEN_FIELD_NAMES} are a second line of defence.
 *
 * Line format: `{"v":1,"t":<epoch ms>,"ev":"<event>", ...fields}`.
 *
 * @module
 */

import type { CdpMux, ChromeExitInfo, ControlEvent, InterceptContext, Space, SpaceRegistry, TabsChangedEvent, Unsubscribe } from "@wwt/protocol";

import { cleanText, FORBIDDEN_FIELD_NAMES, originOf, scrubFields } from "./sanitize.js";
import type { LogFields } from "./sanitize.js";
import type { LineSink } from "./writer.js";

/** Version of the line format. */
export const TASKLOG_VERSION = 1;

/** CDP methods whose use is also written immediately (besides the periodic usage summary). */
export const SENSITIVE_CDP =
  /^(Network\.(.*[Cc]ookie.*|getResponseBody.*|setExtraHTTPHeaders)|Storage\.|Fetch\.|Security\.|IO\.|Browser\.|Debugger\.|Target\.(createTarget|closeTarget|attachToTarget|exposeDevToolsProtocol)|Emulation\.setUserAgentOverride|Page\.(printToPDF|setBypassCSP)|Runtime\.addBinding)/;

/** Methods whose `params.url` contributes an origin (never the URL). */
const URL_PARAM_METHODS = new Set(["Page.navigate", "Target.createTarget", "Page.navigateToHistoryEntry"]);

/** Options of {@link TaskLog}. */
export interface TaskLogOptions {
  /** Where lines go. */
  sink: LineSink;
  /** Clock. */
  now?: () => number;
  /** How often the raw-CDP usage summary is written (default 30 s, `0` = only on {@link TaskLog.close}). */
  usageIntervalMs?: number;
}

/** Options of {@link TaskLog.auditCdp}. */
export interface CdpAuditOptions {
  /** Profile of that Chrome (written with each record). */
  profileId: string;
  /** Called with the Space of every SDK command (feeds the idle clock of the clean-up). */
  onActivity?: (spaceId: number) => void;
}

/** The task log. */
export class TaskLog {
  private readonly sink: LineSink;
  private readonly now: () => number;
  private readonly usage = new Map<string, { spaceId?: number; profileId: string; methods: Map<string, number> }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly lastTabs = new Map<number, string>();
  private offs: Unsubscribe[] = [];
  private closed = false;

  constructor(options: TaskLogOptions) {
    this.sink = options.sink;
    this.now = options.now ?? Date.now;
    const every = options.usageIntervalMs ?? 30_000;
    if (every > 0) {
      this.timer = setInterval(() => this.flushUsage(), every);
      this.timer.unref?.();
    }
  }

  /** Writes one record. A record with a forbidden field name is replaced by `log.rejected`. */
  event(ev: string, fields: LogFields = {}): void {
    if (this.closed) return;
    const bad = Object.keys(fields).find((k) => FORBIDDEN_FIELD_NAMES.includes(k.toLowerCase()));
    if (bad !== undefined) {
      this.sink.append(JSON.stringify({ v: TASKLOG_VERSION, t: this.now(), ev: "log.rejected", rejectedEvent: cleanText(ev, 64), field: cleanText(bad, 64) }));
      return;
    }
    this.sink.append(JSON.stringify({ v: TASKLOG_VERSION, t: this.now(), ev, ...scrubFields(fields) }));
  }

  // ---------------------------------------------------------------- daemon, Chrome

  /** Daemon started. */
  daemonStart(info: { version: string; pid: number; resumed?: boolean }): void {
    this.event("daemon.start", { version: info.version, pid: info.pid, previousRunUnclean: info.resumed ?? false });
  }

  /** Daemon stops (clean shutdown). */
  daemonStop(reason: string): void {
    this.event("daemon.stop", { reason });
  }

  /** Chrome exited. */
  chromeExit(info: ChromeExitInfo): void {
    this.event("chrome.exit", { profile: info.profileId, code: info.code, signal: info.signal, expected: info.expected });
  }

  /** Permission handling: the default-deny step of a profile (names of denied and failed permissions). */
  permissionDefaults(profileId: string, report: { denied?: readonly string[]; failed?: readonly { name: string }[] }): void {
    this.event("permission.default-deny", { profile: profileId, denied: [...(report.denied ?? [])], failed: (report.failed ?? []).map((f) => f.name) });
  }

  /** A permission request was handed to the user or answered (reason key, never the page). */
  permissionRequest(spaceId: number, permission: string, outcome: "denied" | "handed-to-user" | "granted"): void {
    this.event("permission.request", { spaceId, permission, outcome });
  }

  // ---------------------------------------------------------------- Spaces

  /** Subscribes to a Space registry (create, close, tabs, ownership). */
  attachRegistry(registry: SpaceRegistry): Unsubscribe {
    const offs = [
      registry.events.on("created", (s: Space) =>
        this.event("space.created", { spaceId: s.id, name: s.name, createdBy: s.createdBy, ownership: s.ownership, profile: s.profileId }),
      ),
      registry.events.on("closed", (e) => {
        this.lastTabs.delete(e.spaceId);
        this.event("space.closed", { spaceId: e.spaceId });
      }),
      registry.events.on("tabsChanged", (e: TabsChangedEvent) => {
        const origins = [...new Set(e.tabs.map((t) => originOf(t.url)))].slice(0, 10);
        const key = `${e.tabs.length}|${origins.join(",")}`;
        if (this.lastTabs.get(e.spaceId) === key) return;
        this.lastTabs.set(e.spaceId, key);
        this.event("space.tabs", { spaceId: e.spaceId, tabCount: e.tabs.length, origins });
      }),
      registry.events.on("control", (e: ControlEvent) => this.control(e)),
    ];
    const off = (): void => offs.forEach((f) => f());
    this.offs.push(off);
    return off;
  }

  /** Ownership change: hand-off, take-over, give-back, completion, claim. */
  control(e: ControlEvent): void {
    this.event("space.control", {
      spaceId: e.spaceId,
      from: e.from,
      to: e.to,
      reason: e.reason,
      source: e.source,
      by: e.by,
      waiters: e.waiters,
      interruptedMethod: e.interrupted?.method,
      userScrolled: e.userScrolled,
      navigated: e.changes?.navigated.length,
      openedTabs: e.changes?.openedTabs.length,
      closedTabs: e.changes?.closedTabs.length,
      ...(e.stall ? { stall: { kind: e.stall.kind, method: e.stall.method, ms: e.stall.ms } } : {}),
    });
  }

  // ---------------------------------------------------------------- raw CDP

  /**
   * Records every CDP command an SDK client sends through this mux: method names and counts per Space
   * (summary), and sensitive methods immediately. Parameters are never read, except `params.url` of
   * navigation methods, which is reduced to its origin. Commands the mux denies by default never reach
   * interceptors and are therefore not seen here.
   */
  auditCdp(mux: CdpMux, options: CdpAuditOptions): Unsubscribe {
    const off = mux.registerInterceptor("*", (ctx: InterceptContext) => {
      const method = ctx.command.method;
      this.noteCdp(options.profileId, ctx.spaceId, method, URL_PARAM_METHODS.has(method) ? (ctx.command.params as { url?: unknown } | undefined)?.url : undefined, ctx.command.sessionId === undefined);
      if (ctx.spaceId !== undefined) options.onActivity?.(ctx.spaceId);
      return undefined;
    });
    this.offs.push(off);
    return off;
  }

  /** Counting entry used by {@link auditCdp} (exported for tests and for non-mux sources). */
  noteCdp(profileId: string, spaceId: number | undefined, method: string, url?: unknown, browserLevel = false): void {
    const key = `${profileId}|${spaceId ?? ""}`;
    let u = this.usage.get(key);
    if (!u) {
      u = { ...(spaceId !== undefined ? { spaceId } : {}), profileId, methods: new Map() };
      this.usage.set(key, u);
    }
    u.methods.set(method, (u.methods.get(method) ?? 0) + 1);
    if (SENSITIVE_CDP.test(method)) {
      this.event("cdp.sensitive", { spaceId, profile: profileId, method, browserLevel, origin: url !== undefined ? originOf(url) : undefined });
    }
  }

  /** Writes and clears the CDP usage summary. */
  flushUsage(): void {
    for (const u of this.usage.values()) {
      const methods: Record<string, number> = {};
      let total = 0;
      for (const [m, n] of u.methods) {
        methods[m] = n;
        total += n;
      }
      this.event("cdp.usage", { spaceId: u.spaceId, profile: u.profileId, total, methods });
    }
    this.usage.clear();
  }

  // ---------------------------------------------------------------- lifecycle

  /** Writes the pending summary, stops timers and subscriptions, closes the sink. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.flushUsage();
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const off of this.offs.splice(0)) off();
    await this.sink.close();
  }

  /** Resolves when written lines are on disk. */
  flush(): Promise<void> {
    return this.sink.flush();
  }
}
