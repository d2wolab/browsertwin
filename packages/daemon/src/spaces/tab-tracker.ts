/**
 * TabTracker — keeps the {@link SpaceStore} in sync with one Chrome.
 *
 * - `Target.targetCreated` (type `page`) → `Browser.getWindowForTarget` → the
 *   Space of that window. A popup opened into a new window joins its opener's
 *   Space (moved into the Space window when the extension is available).
 *   A window nobody created through the daemon becomes a user Space
 *   (`createdBy:'user', ownership:'user'`).
 * - `Target.targetInfoChanged` → URL/title; URL changes are reported as navigations.
 * - `Target.targetDestroyed` → tab removed; a Space without tabs is closed.
 * - Extension tab events → window order and the real active tab.
 *
 * Events are processed strictly in arrival order. While the daemon itself is
 * creating a Space window ({@link TabTracker.creating}) unknown windows wait so
 * the new window is not mistaken for a user window.
 *
 * @module
 */

import type { CdpEvent, CdpMux, ExtensionBridge, ExtensionTabEvent, Unsubscribe } from "@wwt/protocol";

import type { SpaceRecord, SpaceStore, TabRecord } from "./store.js";

/** Default for `TabTrackerOptions.stepStallMs`. */
export const DEFAULT_STEP_STALL_MS = 3000;

/** `Target.TargetInfo` subset. */
export interface TargetInfoLike {
  targetId: string;
  type: string;
  url?: string;
  title?: string;
  openerId?: string;
}

/** Notifications from the tracker to the SDK host / ownership controller. */
export interface TabTrackerHooks {
  /** A user window appeared as a new Space. */
  spaceAppeared?(space: SpaceRecord): void;
  /** A Space lost its last tab and was removed. */
  spaceGone?(space: SpaceRecord): void;
  /** A tab joined a Space. */
  tabOpened?(space: SpaceRecord, tab: TabRecord): void;
  /** A tab left a Space. */
  tabClosed?(space: SpaceRecord, targetId: string): void;
  /** Main URL of a tab changed. */
  navigated?(space: SpaceRecord, targetId: string, from: string, to: string): void;
  /** The extension reported a tab activation inside a Space window. */
  realActivated?(space: SpaceRecord, targetId: string): void;
}

/** Options. */
export interface TabTrackerOptions {
  /** Profile id of this Chrome. */
  browserKey: string;
  /** Mux of this Chrome. */
  mux: CdpMux;
  /** Store shared by all browsers. */
  store: SpaceStore;
  /** Extension bridge of this Chrome, if any. */
  bridge?: ExtensionBridge;
  /** Hooks. */
  hooks?: TabTrackerHooks;
  /** Error log (default console.error). */
  log?: (message: string, error?: unknown) => void;
  /** Optional timing wrapper for queue steps (diagnostics). */
  timeStep?: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  /** Longest one queued event step holds its chain before the next events go ahead (default 3000; 0 = no limit). */
  stepStallMs?: number;
}

const IGNORED_URL = /^(devtools|chrome-devtools):/i;

/** Keeps one browser's tabs and windows mapped to Spaces. */
export class TabTracker {
  readonly browserKey: string;
  private readonly mux: CdpMux;
  private readonly store: SpaceStore;
  private readonly bridge?: ExtensionBridge;
  private readonly hooks: TabTrackerHooks;
  private readonly log: (message: string, error?: unknown) => void;
  private readonly timeStep?: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  private readonly pendingCreates = new Set<Promise<unknown>>();
  /** Longest one queued event step holds its chain (0 = no limit). */
  private readonly stepStallMs: number;
  /** Steps that hit {@link stepStallMs} (diagnostics). */
  stalledSteps = 0;
  private readonly gone = new Set<string>();
  private readonly urlWaited = new Set<string>();
  private readonly tabWaiters = new Set<{ match: (t: TabRecord) => boolean; resolve: (t: TabRecord) => void }>();
  private readonly unsubs: Unsubscribe[] = [];
  /**
   * Event queues: each Space has its own chain so `idleForSpace` does not
   * wait for another Space's window classify. Untagged work (brand-new windows)
   * uses `unknownChain` and never blocks a Space tip.
   */
  private readonly spaceChains = new Map<number, Promise<void>>();
  private unknownChain: Promise<void> = Promise.resolve();
  /** Popups (new targets with an opener in a Space) still being classified, per opener Space. */
  private readonly pendingPopups = new Map<number, Set<Promise<void>>>();
  private started?: Promise<void>;

  constructor(options: TabTrackerOptions) {
    this.browserKey = options.browserKey;
    this.mux = options.mux;
    this.store = options.store;
    this.bridge = options.bridge;
    this.hooks = options.hooks ?? {};
    this.timeStep = options.timeStep;
    this.stepStallMs = options.stepStallMs ?? DEFAULT_STEP_STALL_MS;
    this.log = options.log ?? ((m, e) => console.error(`[spaces] ${m}`, e ?? ""));
  }

  /** Subscribes and turns discovery on (idempotent). Existing tabs are classified. */
  start(): Promise<void> {
    if (!this.started) {
      this.unsubs.push(this.mux.onBrowserEvent((e) => this.onEvent(e)));
      if (this.bridge) this.unsubs.push(this.bridge.onTabEvent((e) => this.onTabEvent(e)));
      this.started = this.mux.browserCall("Target.setDiscoverTargets", { discover: true }).then(
        () => this.idle(),
        (error) => this.log("Target.setDiscoverTargets failed", error),
      );
    }
    return this.started;
  }

  /** Stops listening. */
  stop(): void {
    for (const u of this.unsubs.splice(0)) u();
  }

  /** Resolves when every queued target event has been processed. */
  idle(): Promise<void> {
    return Promise.all([this.unknownChain, ...this.spaceChains.values()]).then(() => undefined);
  }

  /**
   * Resolves when queued events known to affect `space` have been processed.
   * Unlike {@link idle}, does not wait for classify of unrelated windows — so
   * parallel `createTaskSpace` / `listTabs` across Spaces do not serialize on
   * each other's `Browser.getWindowForTarget`.
   */
  idleForSpace(space: SpaceRecord): Promise<void> {
    return this.spaceChains.get(space.id) ?? Promise.resolve();
  }

  /**
   * Resolves when the popups this Space's pages opened (targets created with an opener in the Space) are classified.
   * Narrower than {@link idleForSpace}: `listTabs` waits only for these, so a popup the SDK just discovered is listed
   * without waiting for unrelated queued work.
   */
  /** Chrome reported the target destroyed (it may still be in the store until its queued removal ran). */
  isGone(targetId: string): boolean {
    return this.gone.has(targetId);
  }

  popupsSettled(space: SpaceRecord): Promise<void> {
    const set = this.pendingPopups.get(space.id);
    return set?.size ? Promise.allSettled([...set]).then(() => undefined) : Promise.resolve();
  }

  /**
   * Runs a daemon-side window creation. Target events for unknown windows wait
   * until it settles, so the window is attributed to the Space it creates.
   */
  creating<T>(fn: () => Promise<T>): Promise<T> {
    const p = fn();
    this.pendingCreates.add(p);
    const done = () => this.pendingCreates.delete(p);
    p.then(done, done);
    return p;
  }

  /** Resolves with the first tab added (now or later) matching `match`, or `undefined` after `timeoutMs`. */
  waitForTab(match: (t: TabRecord) => boolean, timeoutMs: number): Promise<TabRecord | undefined> {
    return new Promise((resolve) => {
      const entry = {
        match,
        resolve: (t: TabRecord) => {
          clearTimeout(timer);
          this.tabWaiters.delete(entry);
          resolve(t);
        },
      };
      const timer = setTimeout(() => {
        this.tabWaiters.delete(entry);
        resolve(undefined);
      }, timeoutMs);
      this.tabWaiters.add(entry);
    });
  }

  /**
   * Registers a tab the daemon just created in a known Space (no wait for the
   * target event). Reads URL/title from `Target.getTargetInfo` when not given.
   */
  async adopt(space: SpaceRecord, targetId: string, info?: Partial<TargetInfoLike>, windowId?: number): Promise<TabRecord | undefined> {
    const known = this.store.tab(targetId);
    if (known) return known;
    let ti: Partial<TargetInfoLike> = info ?? {};
    if (!info) {
      try {
        ti = ((await this.mux.browserCall("Target.getTargetInfo", { targetId })) as { targetInfo: TargetInfoLike }).targetInfo;
      } catch {
        ti = {};
      }
    }
    let win = windowId;
    if (win === undefined) {
      try {
        win = ((await this.mux.browserCall("Browser.getWindowForTarget", { targetId })) as { windowId: number }).windowId;
      } catch {
        win = space.windowId;
      }
    }
    if (this.gone.has(targetId) || !this.store.record(space.id)) return undefined;
    const existing = this.store.tab(targetId);
    if (existing) return existing;
    this.store.addTab(space, { targetId, windowId: win, url: ti.url ?? "", title: ti.title ?? "", ...(ti.openerId ? { openerId: ti.openerId } : {}) });
    const tab = this.store.tab(targetId)!;
    this.tabAdded(space, tab);
    return tab;
  }

  /**
   * Re-reads URL and title of a Space's tabs with one `Target.getTargets`.
   * `Target.targetInfoChanged` is not a reliable source for the document title
   * (the snapshot header showed the URL, which is Chrome's
   * placeholder title while a page loads), so `listTabs` refreshes before answering.
   */
  async refreshInfo(space: SpaceRecord): Promise<void> {
    let infos: TargetInfoLike[];
    try {
      infos = ((await this.mux.browserCall("Target.getTargets", {})) as { targetInfos?: TargetInfoLike[] }).targetInfos ?? [];
    } catch (error) {
      this.log("Target.getTargets failed", error);
      return;
    }
    for (const info of infos) if (info.type === "page" && space.targetIds.includes(info.targetId)) this.infoChangedNow(info);
  }

  /**
   * Waits (at most `timeoutMs`) until every tab of the Space opened in the last
   * `freshMs` has a URL. A popup opened by `target=_blank`/`window.open` is announced
   * with an empty URL before its first document commits; the SDK records its popup
   * notice with the URL `listTabs` reports then, and only later URL events refresh an
   * existing notice. Without the extension (no `pendingUrl`) this short wait keeps
   * that notice from staying empty.
   */
  async waitForFreshUrls(space: SpaceRecord, timeoutMs = 750, freshMs = 3000, now: () => number = Date.now): Promise<void> {
    const pending = () => this.store.tabsOf(space).filter((t) => !t.url && now() - t.createdAt < freshMs && !this.urlWaited.has(t.targetId));
    const first = pending();
    if (!first.length) return;
    // Each tab is waited for once: a tab that never gets a URL must not slow every listTabs.
    for (const t of first) this.urlWaited.add(t.targetId);
    const end = now() + timeoutMs;
    const stillBlank = () => first.some((t) => this.store.tab(t.targetId) && !this.store.tab(t.targetId)!.url);
    while (stillBlank() && now() < end) {
      await new Promise((r) => setTimeout(r, 25));
      // Prefer the extension's pendingUrl (often available before CDP commits) so
      // popup adoption for waitForEvent("popup") is not held for the full CDP wait
      // after a slower human click. Fall back to Target.getTargets.
      await Promise.all([this.refreshOrder(space), this.refreshInfo(space)]);
    }
  }

  /**
   * Refreshes window order and real active tab from the extension.
   * Also adopts tabs the extension already lists in this window but the tracker
   * has not classified yet — so `listTabs` need not wait on the event chain.
   */
  async refreshOrder(space: SpaceRecord): Promise<void> {
    if (!this.bridge?.available()) return;
    try {
      // The targets we already track here; the extension then skips its per-tab mapping wait
      // (~95 ms on every first listTabs of a new window) unless an unknown tab is in the window.
      const tabs = await this.bridge.queryTabs(space.windowId, space.targetIds);
      if (!this.store.record(space.id)) return;
      for (const t of tabs) {
        // A tab Chrome already destroyed can still be in the extension's list for a moment after a close: never
        // adopt it back (it would stay in the Space forever; SDK close-confirm polling then fails).
        if (this.store.tab(t.targetId) || this.gone.has(t.targetId)) continue;
        this.store.addTab(space, {
          targetId: t.targetId,
          windowId: space.windowId,
          url: t.url ?? "",
          title: t.title ?? "",
        });
        this.tabAdded(space, this.store.tab(t.targetId)!);
      }
      this.store.setOrder(
        space,
        [...tabs].sort((a, b) => a.index - b.index).map((t) => t.targetId),
      );
      // A tab that has not committed its first document has an empty CDP url; the
      // extension reports the URL being loaded (`pendingUrl`). Use it so the SDK's
      // popup notice gets the real URL (E2E "Page popup waiter and URL diagnostic").
      for (const t of tabs) {
        const rec = this.store.tab(t.targetId);
        if (rec && !rec.url && t.url) rec.url = t.url;
      }
      const active = tabs.find((t) => t.active);
      if (active && space.targetIds.includes(active.targetId)) space.realActiveTargetId = active.targetId;
    } catch (error) {
      this.log(`queryTabs(${space.windowId}) failed`, error);
    }
  }

  // ---------------------------------------------------------------- events

  /**
   * Enqueues work on the Space's own chain when `spaceId` is known, otherwise on
   * `unknownChain`. Chains run concurrently across Spaces so one window's
   * classify cannot stall another's {@link idleForSpace}.
   */
  private enqueue(fn: () => Promise<void> | void, name = "step", spaceId?: number): Promise<void> {
    const step = this.timeStep ? () => this.timeStep!(name, async () => fn()) : async () => fn();
    // A step that never settles (an extension call that is never answered, a CDP reply that never comes) must not
    // hold the chain: everything after it — `targetDestroyed` above all — would wait forever, and a closed tab would
    // stay listed (headful E2E: "page … did not close within 2000ms", then "Page budget reached"). After
    // `stepStallMs` the chain moves on; the step keeps running and is logged.
    const run = () => {
      const work = Promise.resolve()
        .then(step)
        .catch((error) => this.log("target event handling failed", error));
      if (!(this.stepStallMs > 0)) return work;
      let timer: NodeJS.Timeout | undefined;
      const stalled = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          this.stalledSteps++;
          this.log(`tracker step ${name} still running after ${this.stepStallMs}ms; the Space's next events go ahead`);
          resolve();
        }, this.stepStallMs);
        timer.unref?.();
      });
      return Promise.race([work.finally(() => clearTimeout(timer)), stalled]);
    };
    let done: Promise<void>;
    if (spaceId !== undefined) {
      const prev = this.spaceChains.get(spaceId) ?? Promise.resolve();
      done = prev.then(run);
      this.spaceChains.set(spaceId, done);
    } else {
      done = this.unknownChain = this.unknownChain.then(run);
    }
    return done;
  }

  /** Space id for an event when it is already attributable without CDP. */
  private spaceIdHint(info: { targetId?: string; openerId?: string }): number | undefined {
    const known = info.targetId ? this.store.spaceRecordOfTarget(info.targetId) : undefined;
    if (known) return known.id;
    if (info.openerId) return this.store.spaceRecordOfTarget(info.openerId)?.id;
    return undefined;
  }

  private onEvent(event: CdpEvent): void {
    if (event.sessionId) return; // only browser-level target events
    const info = (event.params?.targetInfo ?? {}) as TargetInfoLike;
    switch (event.method) {
      case "Target.targetCreated":
        if (info.type !== "page" || IGNORED_URL.test(info.url ?? "")) return;
        this.gone.delete(info.targetId);
        // Tag with opener/known Space when possible; a brand-new window stays
        // untagged so other Spaces' listTabs do not wait on its classify.
        {
          const hint = this.spaceIdHint(info);
          const done = this.enqueue(() => this.classify(info), "targetCreated", hint);
          if (hint !== undefined && info.openerId && !this.store.tab(info.targetId)) {
            let set = this.pendingPopups.get(hint);
            if (!set) this.pendingPopups.set(hint, (set = new Set()));
            set.add(done);
            void done.then(() => set!.delete(done));
          }
        }
        return;
      case "Target.targetInfoChanged":
        if (info.type !== "page") return;
        this.enqueue(() => this.infoChanged(info), "targetInfoChanged", this.spaceIdHint(info));
        return;
      case "Target.targetDestroyed": {
        const targetId = String(event.params?.targetId ?? "");
        this.gone.add(targetId);
        this.enqueue(() => this.destroyed(targetId), "targetDestroyed", this.store.spaceRecordOfTarget(targetId)?.id);
        return;
      }
      default:
        return;
    }
  }

  private onTabEvent(event: ExtensionTabEvent): void {
    const hinted = this.store.spaceRecordOfTarget(event.targetId) ?? this.store.byWindow(this.browserKey, event.windowId);
    this.enqueue(async () => {
      const space = this.store.spaceRecordOfTarget(event.targetId) ?? this.store.byWindow(this.browserKey, event.windowId);
      if (!space) return;
      if (event.kind === "activated" && space.targetIds.includes(event.targetId)) {
        space.realActiveTargetId = event.targetId;
        this.hooks.realActivated?.(space, event.targetId);
        this.store.emitTabs(space);
        return;
      }
      if (event.kind === "moved" || event.kind === "created" || event.kind === "removed") {
        await this.refreshOrder(space);
        this.store.emitTabs(space);
      }
    }, "tabEvent", hinted?.id);
  }

  private async classify(info: TargetInfoLike): Promise<void> {
    if (this.pendingCreates.size) await Promise.allSettled([...this.pendingCreates]);
    if (this.store.tab(info.targetId)) {
      this.infoChangedNow(info);
      return;
    }
    let windowId: number;
    try {
      windowId = ((await this.mux.browserCall("Browser.getWindowForTarget", { targetId: info.targetId })) as { windowId: number }).windowId;
    } catch {
      return; // target already gone or not a tab
    }
    if (this.gone.has(info.targetId) || this.store.tab(info.targetId)) return;
    let space = this.store.byWindow(this.browserKey, windowId);
    if (!space && info.openerId) {
      const openerSpace = this.store.spaceRecordOfTarget(info.openerId);
      if (openerSpace) {
        space = openerSpace;
        if (this.bridge?.available()) {
          try {
            await this.bridge.moveTab(info.targetId, openerSpace.windowId, -1);
            windowId = openerSpace.windowId;
          } catch (error) {
            this.log(`moveTab(${info.targetId}) failed; keeping its own window`, error);
          }
        }
      }
    }
    let appeared = false;
    if (!space) {
      space = this.store.create({
        name: info.title || "User window",
        createdBy: "user",
        profileId: this.browserKey,
        browserKey: this.browserKey,
        windowId,
      });
      appeared = true;
    }
    this.store.addTab(space, {
      targetId: info.targetId,
      windowId,
      url: info.url ?? "",
      title: info.title ?? "",
      ...(info.openerId ? { openerId: info.openerId } : {}),
    });
    if (appeared) this.hooks.spaceAppeared?.(space);
    this.tabAdded(space, this.store.tab(info.targetId)!);
  }

  private tabAdded(space: SpaceRecord, tab: TabRecord): void {
    this.hooks.tabOpened?.(space, tab);
    for (const w of [...this.tabWaiters]) if (w.match(tab)) w.resolve(tab);
    void this.refreshOrder(space).then(() => this.store.emitTabs(space));
    this.store.emitTabs(space);
  }

  private async infoChanged(info: TargetInfoLike): Promise<void> {
    this.infoChangedNow(info);
  }

  private infoChangedNow(info: TargetInfoLike): void {
    // An empty URL is Chrome's "nothing committed yet", never a navigation; it must not
    // overwrite a known URL (e.g. the extension's pendingUrl of a new popup).
    const url = info.url ? info.url : undefined;
    const before = this.store.updateTab(info.targetId, { url, title: info.title });
    if (!before) return;
    const space = this.store.spaceRecordOfTarget(info.targetId);
    if (!space) return;
    if (url !== undefined && url !== before.url) this.hooks.navigated?.(space, info.targetId, before.url, url);
    if ((url !== undefined && url !== before.url) || info.title !== before.title) this.store.emitTabs(space);
  }

  private async destroyed(targetId: string): Promise<void> {
    this.urlWaited.delete(targetId);
    const space = this.store.removeTab(targetId);
    if (!space) return;
    this.hooks.tabClosed?.(space, targetId);
    if (space.targetIds.length === 0) {
      this.store.remove(space.id);
      this.hooks.spaceGone?.(space);
      return;
    }
    this.store.emitTabs(space);
  }
}
