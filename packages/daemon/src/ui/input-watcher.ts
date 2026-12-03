/**
 * InputWatcher (I7): reports user input in Space tabs that the agent did not
 * cause. Sources: the companion extension's content
 * script (default) or isolated-world polling (no extension, or forced by
 * `mode: 'isolated-poll'`). Browser-UI actions come from extension tab events
 * (or CDP target events without the extension) and are matched against the
 * {@link AgentActionLog}.
 *
 * @module
 */

import type {
  AgentInputLog,
  AgentInputRecord,
  CdpEvent,
  InputWatcher,
  InputWatcherEventMap,
  SpaceId,
  Unsubscribe,
  UserInputSource,
  UserTabActionKind,
} from "@wwt/protocol";

import { AgentActionLog } from "./agent-actions.js";
import type { BridgePageInput, BridgeTabEvent } from "./extension-bridge.js";
import { classifyInput, DEFAULT_MATCH, findAgentMatch, MATCH_LOOKBACK_MS, type MatchOptions, type PageInput } from "./input-match.js";
import { IsolatedWorldPoller, type PolledRecord, type PollSession } from "./isolated-poll.js";

/** Detection path for page input. */
export type InputWatchMode = "content-script" | "isolated-poll";

/** Bridge subset the watcher reads. */
export interface WatcherBridge {
  available(): boolean;
  onPageInput(listener: (e: BridgePageInput) => void): Unsubscribe;
  onTabEvent(listener: (e: BridgeTabEvent) => void): Unsubscribe;
  /** `false` when the extension is found gone, `true` when it works again (see `CdpExtensionBridge.onAvailability`). */
  onAvailability?(listener: (available: boolean) => void): Unsubscribe;
}

/** Options. */
export interface DaemonInputWatcherOptions {
  /** I4 log written by the humanizer. */
  agentLog: AgentInputLog;
  /** Agent tab actions (shared with the bridge and the observe interceptors). */
  actions?: AgentActionLog;
  /** Companion extension; when absent or unavailable the poller is used. */
  bridge?: WatcherBridge;
  /** Daemon-internal session of a tab (needed for polling). */
  session?: (targetId: string) => Promise<PollSession>;
  /** CDP browser events (fallback tab-action detection without the extension). */
  onBrowserEvent?: (listener: (e: CdpEvent) => void) => Unsubscribe;
  /** `content-script` (default when the bridge is available) or `isolated-poll`. */
  mode?: InputWatchMode;
  /** Matching tolerances. */
  match?: Partial<MatchOptions>;
  /** Re-check delay before reporting an unmatched event (covers log/append races). */
  recheckMs?: number;
  /** Minimum gap between two `wheel` reports for one tab. */
  wheelGapMs?: number;
  /** Clock. */
  now?: () => number;
}

interface Watched {
  spaceId: SpaceId;
  windowId?: number;
  poller?: IsolatedWorldPoller;
  lastWheel: number;
  agentCreated?: boolean;
}

const USER_TRANSITIONS = new Set(["typed", "auto_bookmark", "generated", "keyword", "keyword_generated", "reload"]);

/** InputWatcher implementation. */
export class DaemonInputWatcher implements InputWatcher {
  private readonly listeners: { [K in keyof InputWatcherEventMap]: Set<(p: InputWatcherEventMap[K]) => void> } = {
    userInput: new Set(),
    userTabAction: new Set(),
  };
  private readonly watched = new Map<string, Watched>();
  private readonly windows = new Map<number, SpaceId>();
  private readonly viewer: AgentInputRecord[] = [];
  private readonly offs: Unsubscribe[] = [];
  private readonly match: MatchOptions;
  private readonly now: () => number;
  readonly actions: AgentActionLog;
  /** Counters (tests, diagnostics). */
  readonly stats = { seen: 0, matchedAgent: 0, ignored: 0, reported: 0, tabActions: 0, strayKeys: 0 };
  private focusStolen: ((at: number) => boolean) | undefined;
  private diag: ((entry: Record<string, unknown> & { ev: string }) => void) | undefined;

  constructor(private readonly opts: DaemonInputWatcherOptions) {
    this.match = { ...DEFAULT_MATCH, ...opts.match };
    this.now = opts.now ?? Date.now;
    this.actions = opts.actions ?? new AgentActionLog(this.now);
    if (opts.bridge) {
      this.offs.push(opts.bridge.onPageInput((e) => this.onBridgeInput(e)));
      this.offs.push(opts.bridge.onTabEvent((e) => this.onTabEvent(e)));
      // The extension gone mid-run: tabs watched through the content script would see no more input,
      // so the person could no longer take over by using the page. They switch to polling and stay on it (no gap when
      // the extension comes back; input is then taken from the poller only, never counted twice).
      if (opts.bridge.onAvailability) this.offs.push(opts.bridge.onAvailability((up) => { if (!up) void this.pollWatched(); }));
    }
    if (opts.onBrowserEvent) this.offs.push(opts.onBrowserEvent((e) => this.onCdpEvent(e)));
  }

  /** Effective mode for a new watch. */
  mode(): InputWatchMode {
    if (this.opts.mode === "isolated-poll") return "isolated-poll";
    return this.opts.bridge?.available() ? "content-script" : "isolated-poll";
  }

  on<K extends keyof InputWatcherEventMap>(event: K, listener: (payload: InputWatcherEventMap[K]) => void): Unsubscribe {
    const set = this.listeners[event] as Set<(p: InputWatcherEventMap[K]) => void>;
    set.add(listener);
    return () => set.delete(listener);
  }

  async watch(spaceId: SpaceId, targetId: string): Promise<void> {
    const prev = this.watched.get(targetId);
    if (prev) {
      prev.spaceId = spaceId;
      return;
    }
    const w: Watched = { spaceId, lastWheel: 0 };
    this.watched.set(targetId, w);
    if (this.mode() === "isolated-poll" && this.opts.session) {
      const s = await this.opts.session(targetId);
      if (this.watched.get(targetId) !== w) return;
      w.poller = new IsolatedWorldPoller(s, (recs) => this.onPolled(targetId, recs));
      await w.poller.start();
    }
  }

  /** Starts polling every watched tab that has no poller (the content script is gone). */
  private async pollWatched(): Promise<void> {
    if (!this.opts.session) return;
    await Promise.all(
      [...this.watched.entries()].map(async ([targetId, w]) => {
        if (w.poller) return;
        try {
          const s = await this.opts.session!(targetId);
          if (this.watched.get(targetId) !== w || w.poller) return;
          const poller = new IsolatedWorldPoller(s, (recs) => this.onPolled(targetId, recs));
          w.poller = poller;
          await poller.start();
        } catch {
          // tab closed meanwhile; nothing to watch
        }
      }),
    );
  }

  unwatch(targetId: string): void {
    const w = this.watched.get(targetId);
    if (!w) return;
    this.watched.delete(targetId);
    void w.poller?.stop();
  }

  /** Whether a tab is watched. */
  isWatched(targetId: string): boolean {
    return this.watched.has(targetId);
  }

  /** Records a window → Space association (lets new tabs of the window be attributed). */
  noteWindow(windowId: number, spaceId: SpaceId): void {
    this.windows.set(windowId, spaceId);
  }

  /**
   * Input sent from the app's live view (T1d). The take-over is
   * already decided by its sender; this only suppresses the duplicate the
   * content script will see.
   */
  noteViewerInput(record: AgentInputRecord): void {
    this.viewer.push(record);
    if (this.viewer.length > 200) this.viewer.shift();
  }

  /** Stops everything. */
  dispose(): void {
    for (const off of this.offs) off();
    for (const t of [...this.watched.keys()]) this.unwatch(t);
  }

  /**
   * macOS FocusGuard: keys and pastes the page saw while the Space Chrome had taken the OS
   * foreground by itself (dialog/popup) were typed for another app; they never take over.
   */
  setFocusStolen(fn: ((at: number) => boolean) | undefined): void {
    this.focusStolen = fn;
  }

  /** `WWT_CONTROL_DIAG`: called for every page input reported (or dropped as a stray key) with its evidence. */
  setDiag(fn: ((entry: Record<string, unknown> & { ev: string }) => void) | undefined): void {
    this.diag = fn;
  }

  /** Evidence line for {@link setDiag}: the record, and the agent's recent input on the tab with its gap. */
  private diagEntry(ev: string, targetId: string, rec: PageInput, source: UserInputSource, w: Watched): Record<string, unknown> & { ev: string } {
    const recent = this.opts.agentLog.query(targetId, rec.at - 5000).slice(-4);
    const all = this.watchedAgentTail(rec.at);
    return {
      ev,
      spaceId: w.spaceId,
      targetId,
      source,
      rec,
      pageLag: this.now() - rec.at,
      agentTab: recent.map((r) => ({ kind: r.kind, type: r.type, x: r.x, y: r.y, key: r.key, dtSent: rec.at - r.sentAt, dtAck: r.ackAt === undefined ? null : rec.at - r.ackAt })),
      agentLastAnyTabMs: all,
      stolen: this.focusStolen?.(rec.at),
    };
  }

  /** Time since the latest agent input on any watched tab (ms), or null. */
  private watchedAgentTail(at: number): number | null {
    let best: number | null = null;
    for (const t of this.watched.keys()) {
      const r = this.opts.agentLog.query(t, at - 60_000).at(-1);
      if (r) {
        const d = at - (r.ackAt ?? r.sentAt);
        if (best === null || d < best) best = d;
      }
    }
    return best;
  }

  /** Feeds one page input (public for tests and other sources). */
  handlePageInput(targetId: string, rec: PageInput, source: UserInputSource): void {
    const w = this.watched.get(targetId);
    if (!w) return;
    this.stats.seen++;
    const cls = classifyInput(rec);
    if (!cls.kind) {
      this.stats.ignored++;
      return;
    }
    if (this.isAgent(targetId, rec)) {
      this.stats.matchedAgent++;
      return;
    }
    if (cls.kind === "wheel") {
      if (rec.at - w.lastWheel < (this.opts.wheelGapMs ?? 1000)) return;
      w.lastWheel = rec.at;
    }
    const report = () => {
      if (!this.watched.has(targetId)) return;
      if (this.isAgent(targetId, rec)) {
        this.stats.matchedAgent++;
        return;
      }
      if ((cls.kind === "key" || cls.kind === "paste") && this.focusStolen?.(rec.at)) {
        this.stats.strayKeys++;
        this.diag?.(this.diagEntry("input.stray", targetId, rec, source, w));
        return;
      }
      this.stats.reported++;
      this.diag?.(this.diagEntry(cls.kind === "wheel" ? "input.wheel" : "input.user", targetId, rec, source, w));
      this.emit("userInput", { spaceId: w.spaceId, targetId, kind: cls.kind!, source, at: rec.at });
    };
    // With a FocusGuard, wait long enough for its frontmost poll (50 ms) to have seen a steal.
    const base = this.opts.recheckMs ?? 40;
    const delay = this.focusStolen && (cls.kind === "key" || cls.kind === "paste") ? Math.max(base, 200) : base;
    if (delay > 0) setTimeout(report, delay);
    else report();
  }

  /**
   * Whether a pointer position seen by the page at `at` was the agent's (an agent
   * mouse record near it in the strict window). Used to arm the rich layer's bar
   * only for the user's pointer.
   */
  isAgentPointer(targetId: string, x: number, y: number, at: number): boolean {
    const recs = [...this.opts.agentLog.query(targetId, at - MATCH_LOOKBACK_MS), ...this.viewer.filter((r) => r.targetId === targetId)];
    return recs.some(
      (r) =>
        r.kind === "mouse" &&
        at >= r.sentAt - this.match.beforeSentMs &&
        at <= (r.ackAt ?? r.sentAt + this.match.pendingMaxMs) + this.match.afterAckMs &&
        (r.x === undefined || Math.abs(r.x - x) <= 3) &&
        (r.y === undefined || Math.abs(r.y - y) <= 3),
    );
  }

  private isAgent(targetId: string, rec: PageInput): boolean {
    const since = rec.at - MATCH_LOOKBACK_MS;
    const records = this.opts.agentLog.query(targetId, since);
    if (findAgentMatch(rec, records, this.match)) return true;
    const viewer = this.viewer.filter((r) => r.targetId === targetId && r.sentAt >= since);
    return findAgentMatch(rec, viewer, this.match) !== undefined;
  }

  private emit<K extends keyof InputWatcherEventMap>(event: K, payload: InputWatcherEventMap[K]): void {
    for (const l of this.listeners[event] as Set<(p: InputWatcherEventMap[K]) => void>) {
      try {
        l(payload);
      } catch {
        // listeners must not throw
      }
    }
  }

  private onBridgeInput(e: BridgePageInput): void {
    const w = this.watched.get(e.targetId);
    if (w && w.windowId === undefined) {
      w.windowId = e.windowId;
      this.windows.set(e.windowId, w.spaceId);
    }
    if (this.opts.mode === "isolated-poll") return; // forced polling: ignore the content script
    if (w?.poller) return; // tab is polled (watched before the bridge came up)
    this.handlePageInput(e.targetId, e.rec, "content-script");
  }

  private onPolled(targetId: string, recs: PolledRecord[]): void {
    for (const r of recs) {
      if (r.type === "visibility") {
        if ((r as { state: string }).state === "visible" && !this.opts.bridge?.available()) this.tabAction(targetId, "activated", r.at, ["activate", "create", "close"]);
        continue;
      }
      this.handlePageInput(targetId, r as PageInput, "isolated-poll");
    }
  }

  private spaceFor(targetId: string, windowId?: number): SpaceId | undefined {
    const w = this.watched.get(targetId);
    if (w) {
      if (windowId !== undefined && w.windowId === undefined) {
        w.windowId = windowId;
        this.windows.set(windowId, w.spaceId);
      }
      return w.spaceId;
    }
    return windowId !== undefined ? this.windows.get(windowId) : undefined;
  }

  private tabAction(targetId: string, kind: UserTabActionKind, at: number, expectedKinds: Parameters<AgentActionLog["take"]>[0], windowId?: number): void {
    const spaceId = this.spaceFor(targetId, windowId);
    if (spaceId === undefined) return;
    if (this.actions.take(expectedKinds, targetId, windowId)) return;
    this.stats.tabActions++;
    this.diag?.({ ev: "tab.unmatched", spaceId, kind, targetId, at, windowId, agentLastAnyTabMs: this.watchedAgentTail(at) });
    this.emit("userTabAction", { spaceId, kind, targetId, at });
  }

  private onTabEvent(e: BridgeTabEvent): void {
    const spaceId = this.spaceFor(e.targetId, e.windowId);
    if (spaceId === undefined) return;
    switch (e.kind) {
      case "created": {
        const agent = this.actions.take(["create"], e.targetId, e.windowId);
        if (agent) {
          const w = this.watched.get(e.targetId);
          if (w) w.agentCreated = true;
          this.agentCreated.add(e.targetId);
          return;
        }
        if (e.openerTargetId) {
          // Page-opened popup: the click that caused it is the signal.
          this.recentPopup.set(e.windowId, this.now());
          this.agentCreated.add(e.targetId);
          return;
        }
        this.stats.tabActions++;
        this.diag?.({ ev: "tab.unmatched", spaceId, kind: "created", targetId: e.targetId, at: e.at, windowId: e.windowId, agentLastAnyTabMs: this.watchedAgentTail(e.at) });
        this.emit("userTabAction", { spaceId, kind: "created", targetId: e.targetId, at: e.at });
        return;
      }
      case "removed":
        if (e.windowClosing) return; // the Space itself goes away
        this.tabAction(e.targetId, "removed", e.at, ["close"], e.windowId);
        return;
      case "activated":
        // Chrome activates a neighbour after a close, and new tabs/popups activate themselves.
        if (this.actions.recent(["create", "close"], 1500, e.windowId)) return;
        if (this.recentPopup.has(e.windowId) && this.now() - this.recentPopup.get(e.windowId)! < 1500) return;
        this.tabAction(e.targetId, "activated", e.at, ["activate"], e.windowId);
        return;
      case "committed": {
        const q = e.transitionQualifiers ?? [];
        const backForward = q.includes("forward_back");
        const typed = USER_TRANSITIONS.has(e.transitionType ?? "") || q.includes("from_address_bar");
        if (!backForward && !typed) return;
        if (this.agentCreated.delete(e.targetId)) return; // first commit of a tab the agent created
        this.tabAction(e.targetId, backForward ? "back-forward" : "navigated-typed", e.at, backForward ? ["navigate", "history", "scriptHistory", "reload", "create"] : ["navigate", "history", "reload", "create"], e.windowId);
        return;
      }
      default:
        return;
    }
  }

  private readonly agentCreated = new Set<string>();
  private readonly recentPopup = new Map<number, number>();

  private onCdpEvent(ev: CdpEvent): void {
    if (this.opts.bridge?.available()) return; // extension events are better
    const p = ev.params as { targetInfo?: { targetId: string; type: string; openerId?: string }; targetId?: string } | undefined;
    if (ev.method === "Target.targetCreated" && p?.targetInfo?.type === "page") {
      const info = p.targetInfo;
      const opener = info.openerId ? this.watched.get(info.openerId) : undefined;
      if (!opener) return; // window unknown without the extension: Space attribution is the host's
      if (this.actions.take(["create"], info.targetId)) return;
      // Popup from a watched tab: the triggering click is the signal.
    } else if (ev.method === "Target.targetDestroyed" && p?.targetId) {
      if (!this.watched.has(p.targetId)) return;
      this.tabAction(p.targetId, "removed", this.now(), ["close"]);
    }
  }
}
