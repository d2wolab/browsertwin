/**
 * FakeSdkHost — reference {@link SdkHostService} + {@link SpaceRegistry} +
 * {@link SpaceControl} over FakeMux/FakeChrome, implementing the behaviour of
 * the native contract (12 items) so other modules can develop against it.
 *
 * Also: {@link createFakeSdkRuntime} (an in-process stand-in for SdkProxy:
 * what a script sees as `globalThis.btwinRuntime`) and {@link FakeExtensionBridge}.
 *
 * Simplifications versus the product: canned snapshot unless a
 * SnapshotEngine is injected, no humanizer, no T4a quiet period, permissions
 * not modelled.
 *
 * @module
 */

import { CDP_COOKIE_DUMP_METHODS, CDP_DENIED_METHODS, CDP_DENIED_PREFIXES, CDP_ERROR, CDP_TARGET_NOT_IN_SPACE, cdpMethodNotFoundMessage } from "../cdp-mux.js";
import type { CdpClientHandle, CdpMux, InterceptDecision } from "../cdp-mux.js";
import {
  SDK_METHODS,
  SdkMessages,
  sdkCodedError,
  sdkError,
  validateSdkArgs,
} from "../sdk-host.js";
import type {
  BrowserVersionResult,
  ClientId,
  CreateTabResult,
  SdkClientInfo,
  SdkClientSink,
  SdkErrorResult,
  SdkHostService,
  SdkNativeRuntime,
  SdkProfileInfo,
  ListProfilesResult,
  ListTabsResult,
  ListTaskSpacesResult,
  TaskSpaceRef,
} from "../sdk-host.js";
import type { SnapshotEngine, SnapshotOptions, SnapshotResult } from "../snapshot.js";
import { WAITER_WINDOW_MS } from "../space.js";
import type {
  ControlEvent,
  ControlSource,
  InterruptedCommand,
  Space,
  SpaceControl,
  SpaceEventMap,
  SpaceEvents,
  SpaceId,
  SpaceRegistry,
  SpaceTab,
  Unsubscribe,
} from "../space.js";
import type { ExtensionBridge, ExtensionTabEvent, ExtensionTabInfo, NotificationClickEvent, ToolbarActionEvent } from "../ui.js";
import { FakeChrome } from "./fake-chrome.js";
import { FakeMux } from "./fake-mux.js";

/** Tiny typed event emitter implementing {@link SpaceEvents}. */
export class FakeSpaceEvents implements SpaceEvents {
  private readonly map = new Map<string, Set<(p: unknown) => void>>();

  on<K extends keyof SpaceEventMap>(event: K, listener: (payload: SpaceEventMap[K]) => void): Unsubscribe {
    const set = this.map.get(event) ?? new Set();
    set.add(listener as (p: unknown) => void);
    this.map.set(event, set);
    return () => set.delete(listener as (p: unknown) => void);
  }

  /** Emits synchronously. */
  emit<K extends keyof SpaceEventMap>(event: K, payload: SpaceEventMap[K]): void {
    for (const l of this.map.get(event) ?? []) l(payload);
  }
}

/** {@link ExtensionBridge} backed by FakeChrome's model (always available). */
export class FakeExtensionBridge implements ExtensionBridge {
  private readonly tabListeners = new Set<(e: ExtensionTabEvent) => void>();
  private readonly toolbarListeners = new Set<(e: ToolbarActionEvent) => void>();
  private readonly notificationListeners = new Set<(e: NotificationClickEvent) => void>();
  /** Notifications shown, latest per Space. */
  readonly notifications = new Map<SpaceId, { title: string; message: string; at: number }>();
  /** Badges set per window. */
  readonly badges = new Map<number, { text: string; color: string }>();

  constructor(private readonly chrome: FakeChrome) {}

  available(): boolean {
    return true;
  }

  async createTab(windowId: number, url: string, active: boolean): Promise<string> {
    const t = this.chrome.openTab(windowId, url, { active });
    this.fire({ kind: "created", targetId: t.targetId, windowId, at: Date.now() });
    return t.targetId;
  }

  async activateTab(targetId: string): Promise<void> {
    const t = this.chrome.targets.get(targetId);
    if (!t) throw new Error(`no tab ${targetId}`);
    this.chrome.activeTab.set(t.windowId, targetId);
  }

  async moveTab(targetId: string, windowId: number): Promise<void> {
    const t = this.chrome.targets.get(targetId);
    if (!t) throw new Error(`no tab ${targetId}`);
    t.windowId = windowId;
  }

  async queryTabs(windowId: number): Promise<ExtensionTabInfo[]> {
    const active = this.chrome.activeTab.get(windowId);
    return this.chrome.tabsOf(windowId).map((t, index) => ({ targetId: t.targetId, index, active: t.targetId === active, url: t.url, title: t.title }));
  }

  onTabEvent(listener: (event: ExtensionTabEvent) => void): Unsubscribe {
    this.tabListeners.add(listener);
    return () => this.tabListeners.delete(listener);
  }

  onToolbarAction(listener: (event: ToolbarActionEvent) => void): Unsubscribe {
    this.toolbarListeners.add(listener);
    return () => this.toolbarListeners.delete(listener);
  }

  async setBadge(windowId: number, text: string, color: string): Promise<void> {
    this.badges.set(windowId, { text, color });
  }

  async notify(spaceId: SpaceId, title: string, message: string): Promise<void> {
    this.notifications.set(spaceId, { title, message, at: Date.now() });
  }

  onNotificationClick(listener: (event: NotificationClickEvent) => void): Unsubscribe {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  /** Test helper: simulate a click on the notification of a Space. */
  clickNotification(spaceId: SpaceId): void {
    for (const l of this.notificationListeners) l({ spaceId, at: Date.now() });
  }

  /** Test helper: simulate a tab event. */
  fire(event: ExtensionTabEvent): void {
    for (const l of this.tabListeners) l(event);
  }

  /** Test helper: simulate a toolbar button press. */
  pressToolbar(event: ToolbarActionEvent): void {
    for (const l of this.toolbarListeners) l(event);
  }
}

interface ClientRecord {
  id: ClientId;
  sink: SdkClientSink;
  info: SdkClientInfo;
  selected?: SpaceId;
  cdp: CdpClientHandle;
  lastProbeAt: Map<SpaceId, number>;
}

/** Options of {@link FakeSdkHost}. */
export interface FakeSdkHostOptions {
  /** Browser to drive (default: new FakeChrome). */
  chrome?: FakeChrome;
  /** Mux (default: FakeMux over `chrome`). */
  mux?: CdpMux;
  /** Profiles (default one `default`). */
  profiles?: SdkProfileInfo[];
  /** Real snapshot engine to use instead of the canned snapshot. */
  snapshotEngine?: SnapshotEngine;
  /** Reported product version. */
  productVersion?: string;
}

/** The canned snapshot of the fake (valid snapshot grammar). */
export function cannedSnapshot(tab: { url: string; title: string }): SnapshotResult {
  const content =
    "root\n" +
    "  heading\n" +
    `    text ${JSON.stringify(tab.title || "Fake page")}\n` +
    "  paragraph\n" +
    "    text \"Fake content at\"\n" +
    `    anchor [ref=1, url=${tab.url}]\n` +
    "      text \"self\"\n" +
    "  button [ref=2]\n" +
    "    text \"OK\"\n" +
    "  textbox \"Query\" [ref=3, loc=css:input[name=\"q\"]]\n" +
    "  iframe [ref=4]\n" +
    "    root\n" +
    "      button [ref=5]\n" +
    "        text \"Frame action\"\n";
  return {
    content,
    refs: [
      { refId: 1, backendNodeId: 11, role: "anchor", name: "" },
      { refId: 2, backendNodeId: 12, role: "button", name: "" },
      { refId: 3, backendNodeId: 13, role: "textbox", name: "Query", loc: 'css:input[name="q"]' },
      { refId: 4, backendNodeId: 14, role: "iframe", name: "" },
      { refId: 5, backendNodeId: 8, role: "button", name: "", frameId: "FAKEFRAME0001" },
    ],
  };
}

/**
 * Reference SDK host. Behaviour follows the native contract.
 */
export class FakeSdkHost implements SdkHostService, SpaceRegistry, SpaceControl {
  /** Browser model. */
  readonly chrome: FakeChrome;
  /** Mux. */
  readonly mux: CdpMux;
  /** Extension bridge. */
  readonly bridge: FakeExtensionBridge;
  /** Space events. */
  readonly events = new FakeSpaceEvents();
  /** All ControlEvents emitted, for assertions. */
  readonly controlLog: ControlEvent[] = [];

  private readonly spaces = new Map<SpaceId, Space>();
  private readonly clients = new Map<ClientId, ClientRecord>();
  private readonly automated = new Map<string, { automated: boolean; virtualRuntime: boolean }>();
  private readonly profiles: SdkProfileInfo[];
  private readonly snapshotEngine?: SnapshotEngine;
  private readonly productVersion: string;
  private nextSpace = 1;
  private pendingScroll = new Set<SpaceId>();
  private ready: Promise<void>;

  constructor(options: FakeSdkHostOptions = {}) {
    this.chrome = options.chrome ?? new FakeChrome();
    this.mux = options.mux ?? new FakeMux(this.chrome);
    this.bridge = new FakeExtensionBridge(this.chrome);
    this.profiles = options.profiles ?? [{ id: "default", name: "Default", isDefault: true }];
    this.snapshotEngine = options.snapshotEngine;
    this.productVersion = options.productVersion ?? "0.0.0-fake";
    this.installInterceptors();
    this.ready = this.mux.browserCall("Target.setDiscoverTargets", { discover: true }).then(() => undefined, () => undefined);
  }

  // ---------------------------------------------------------------- clients

  openClient(clientId: ClientId, sink: SdkClientSink, info: SdkClientInfo = {}): void {
    if (this.clients.has(clientId)) throw new Error(`client already open: ${clientId}`);
    const cdp = this.mux.openClient(clientId, { message: (p) => sink.cdpMessage(p), sendError: (m, c) => sink.cdpSendError(m, c) });
    this.clients.set(clientId, { id: clientId, sink, info, cdp, lastProbeAt: new Map() });
  }

  async closeClient(clientId: ClientId): Promise<void> {
    const c = this.clients.get(clientId);
    if (!c) return;
    this.clients.delete(clientId);
    await c.cdp.close();
  }

  useTaskSpace(clientId: ClientId, id: number): void {
    const c = this.client(clientId);
    c.selected = id;
    c.cdp.selectSpace(id);
    const space = this.spaces.get(id);
    if (space?.resumePending && space.ownership === "agent") this.setResumePending(space, false);
  }

  // ---------------------------------------------------------------- SDK API

  async listTaskSpaces(clientId: ClientId): Promise<ListTaskSpacesResult> {
    this.client(clientId);
    await this.ready;
    return {
      taskSpaces: [...this.spaces.values()].map((s) => {
        const profile = this.profiles.find((p) => p.id === s.profileId);
        return {
          id: s.id,
          taskId: s.name,
          name: s.name,
          createdBy: s.createdBy,
          ownership: s.ownership,
          profileId: s.profileId,
          profileName: profile?.name,
          recentTabTitles: this.tabs(s).map((t) => t.title).reverse(),
        };
      }),
    };
  }

  async createTaskSpace(clientId: ClientId, name: string, profileId?: string): Promise<TaskSpaceRef | SdkErrorResult> {
    this.client(clientId);
    let profile: SdkProfileInfo | undefined;
    if (profileId === undefined || profileId === "" || profileId === "default") profile = this.profiles.find((p) => p.isDefault);
    else profile = this.profiles.find((p) => p.id === profileId);
    if (!profile) return sdkError("BTWIN_PROFILE_NOT_FOUND", SdkMessages.profileNotFound());
    const space = await this.newSpace(name, "agent", profile.id);
    return { id: space.id, taskId: space.name, name: space.name };
  }

  async claimTaskSpace(clientId: ClientId, id: number, name?: string): Promise<TaskSpaceRef | SdkErrorResult> {
    this.client(clientId);
    const space = this.spaces.get(id);
    if (!space) return sdkError("BTWIN_TASK_SPACE_NOT_FOUND", SdkMessages.claimNotFound(id));
    if (name !== undefined) space.name = name;
    if (space.ownership !== "agent") this.transition(space, "agent", "agent", { by: "agent" });
    return { id: space.id, taskId: space.name, name: space.name };
  }

  async closeTaskSpace(clientId: ClientId): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    for (const t of [...space.targetIds]) this.chrome.closeTab(t);
    this.spaces.delete(space.id);
    this.events.emit("closed", { spaceId: space.id, at: Date.now() });
    return SdkMessages.closed(space.id);
  }

  async completeTaskSpace(clientId: ClientId): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    this.transition(space, "user", "agent");
    return SdkMessages.completed(space.id);
  }

  async handOffTaskSpace(clientId: ClientId): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, false);
    if ("error" in space) return space;
    if (space.ownership === "agent") this.transition(space, "agentDelegatedToUser", "agent", { reason: "manual_takeover" });
    return SdkMessages.handedOff(space.id);
  }

  async takeOverTaskSpace(clientId: ClientId): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, false);
    if ("error" in space) return space;
    if (space.ownership !== "agent") this.giveBackInternal(space, "agent", "agent");
    return SdkMessages.takenOver(space.id);
  }

  async setAgentTaskState(clientId: ClientId, state: string): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    space.stateText = state;
    this.events.emit("stateChanged", { spaceId: space.id, stateText: state, resumePending: space.resumePending });
    return SdkMessages.stateUpdated(space.id);
  }

  async listProfiles(clientId: ClientId): Promise<ListProfilesResult> {
    this.client(clientId);
    return { profiles: this.profiles.map((p) => ({ ...p })) };
  }

  async createTab(clientId: ClientId, url: string): Promise<CreateTabResult | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    const targetId = await this.bridge.createTab(space.windowId, url, true);
    this.syncTabs(space);
    space.activeTargetId = targetId;
    space.realActiveTargetId = targetId;
    this.emitTabs(space);
    return { targetId };
  }

  async listTabs(clientId: ClientId): Promise<ListTabsResult | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    this.syncTabs(space);
    return {
      tabs: this.tabs(space).map((t) => ({ index: t.index, targetId: t.targetId, url: t.url, title: t.title, active: t.targetId === space.activeTargetId })),
    };
  }

  async snapshot(clientId: ClientId, options: SnapshotOptions = {}): Promise<SnapshotResult> {
    const space = this.scoped(clientId, true, options.maxResultLength === 1);
    if ("error" in space) throw sdkCodedError(space.error_code, space.error);
    this.syncTabs(space);
    const targetId = space.activeTargetId;
    const tab = targetId ? this.chrome.targets.get(targetId) : undefined;
    if (!tab) throw sdkCodedError("BTWIN_WEB_CONTENTS_UNAVAILABLE", "No active tab in the task space");
    if (this.snapshotEngine) {
      const session = await this.mux.internalSession(tab.targetId);
      try {
        return await this.snapshotEngine.capture(
          { cdp: (m, p, s) => this.mux.browserCall(m, p, s ?? session.sessionId), pageSessionId: session.sessionId, frameSessions: new Map(), targetId: tab.targetId },
          options,
        );
      } finally {
        await session.detach();
      }
    }
    return cannedSnapshot(tab);
  }

  async animationHighlightMouseToPosition(clientId: ClientId, _x: number, _y: number): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    return SdkMessages.highlightShown(space.id);
  }

  sendCDPMessage(clientId: ClientId, message: string): void {
    const c = this.client(clientId);
    const space = this.scoped(clientId, true);
    if ("error" in space) {
      setImmediate(() => c.sink.cdpSendError(space.error_code === "BTWIN_TASK_SPACE_USER_IN_CONTROL" ? "Task space is under user control" : space.error, space.error_code));
      return;
    }
    c.cdp.send(message);
  }

  async getBrowserVersion(clientId: ClientId): Promise<BrowserVersionResult> {
    this.client(clientId);
    return { currentVersion: this.productVersion, updateAvailable: false };
  }

  // ---------------------------------------------------------------- SpaceRegistry

  list(): Space[] {
    return [...this.spaces.values()].map((s) => ({ ...s, targetIds: [...s.targetIds] }));
  }

  get(spaceId: SpaceId): Space | undefined {
    const s = this.spaces.get(spaceId);
    return s && { ...s, targetIds: [...s.targetIds] };
  }

  spaceOfTarget(targetId: string): Space | undefined {
    for (const s of this.spaces.values()) {
      this.syncTabs(s);
      if (s.targetIds.includes(targetId)) return this.get(s.id);
    }
    return undefined;
  }

  // ---------------------------------------------------------------- SpaceControl

  async takeOver(
    spaceId: SpaceId,
    source: ControlSource,
    detail: { interruptedHint?: InterruptedCommand; reason?: import("../sdk-host.js").UserControlReason; stall?: import("../space.js").StallDiagnostic } = {},
  ): Promise<ControlEvent | undefined> {
    const space = this.spaces.get(spaceId);
    if (!space || space.ownership !== "agent") return undefined;
    return this.transition(space, "agentDelegatedToUser", source, {
      reason: detail.reason ?? "manual_takeover",
      interrupted: detail.interruptedHint,
      ...(detail.stall ? { stall: detail.stall } : {}),
    });
  }

  async giveBack(spaceId: SpaceId, source: ControlSource): Promise<ControlEvent> {
    const space = this.spaces.get(spaceId);
    if (!space) throw new Error(`no space ${spaceId}`);
    return this.giveBackInternal(space, source, "user");
  }

  ack(spaceId: SpaceId): void {
    const space = this.spaces.get(spaceId);
    if (space?.resumePending) this.setResumePending(space, false);
  }

  noteUserScroll(spaceId: SpaceId): void {
    this.pendingScroll.add(spaceId);
  }

  // ---------------------------------------------------------------- test hooks

  /** Creates a user-owned Space (a window the user opened in Chrome). */
  async createUserSpace(name = "user window", url = "about:blank"): Promise<SpaceId> {
    const space = await this.newSpace(name, "user", this.profiles.find((p) => p.isDefault)?.id ?? "default", url);
    return space.id;
  }

  /** Clients currently open. */
  clientIds(): ClientId[] {
    return [...this.clients.keys()];
  }

  // ---------------------------------------------------------------- internals

  private client(clientId: ClientId): ClientRecord {
    const c = this.clients.get(clientId);
    if (!c) throw sdkCodedError("BTWIN_TASK_HOST_DISCONNECTED", `unknown client ${clientId}`);
    return c;
  }

  private scoped(clientId: ClientId, gated: boolean, probe = false): Space | SdkErrorResult {
    const c = this.client(clientId);
    if (c.selected === undefined) return sdkError("BTWIN_TASK_SPACE_NOT_SELECTED", SdkMessages.notSelected());
    const space = this.spaces.get(c.selected);
    if (!space) return sdkError("BTWIN_TASK_SPACE_NOT_FOUND", SdkMessages.doesNotExist(c.selected));
    if (gated && space.ownership !== "agent") {
      if (probe || space.ownership === "agentDelegatedToUser") c.lastProbeAt.set(space.id, Date.now());
      return sdkError("BTWIN_TASK_SPACE_USER_IN_CONTROL", space.reason ?? "manual_takeover");
    }
    return space;
  }

  private async newSpace(name: string, createdBy: "agent" | "user", profileId: string, url = "about:blank"): Promise<Space> {
    await this.ready;
    const { targetId } = await this.mux.browserCall("Target.createTarget", { url, newWindow: true, background: true });
    const { windowId } = await this.mux.browserCall("Browser.getWindowForTarget", { targetId });
    const space: Space = {
      id: this.nextSpace++,
      name,
      createdBy,
      ownership: createdBy === "agent" ? "agent" : "user",
      profileId,
      windowId,
      targetIds: [targetId],
      activeTargetId: targetId,
      realActiveTargetId: targetId,
      stateText: "",
      resumePending: false,
      createdAt: Date.now(),
    };
    this.spaces.set(space.id, space);
    this.events.emit("created", { ...space });
    return space;
  }

  private syncTabs(space: Space): void {
    const ids = this.chrome.tabsOf(space.windowId).map((t) => t.targetId);
    space.targetIds = ids;
    if (space.activeTargetId && !ids.includes(space.activeTargetId)) space.activeTargetId = ids[ids.length - 1];
    space.realActiveTargetId = this.chrome.activeTab.get(space.windowId);
  }

  private tabs(space: Space): SpaceTab[] {
    return this.chrome.tabsOf(space.windowId).map((t, index) => ({ targetId: t.targetId, index, url: t.url, title: t.title, openerId: t.openerId }));
  }

  private emitTabs(space: Space): void {
    this.events.emit("tabsChanged", { spaceId: space.id, tabs: this.tabs(space), activeTargetId: space.activeTargetId, realActiveTargetId: space.realActiveTargetId });
  }

  private waiters(space: Space): number {
    const now = Date.now();
    let n = 0;
    for (const c of this.clients.values()) {
      const at = c.lastProbeAt.get(space.id);
      if (at !== undefined && now - at <= WAITER_WINDOW_MS) n++;
    }
    return n;
  }

  private setResumePending(space: Space, value: boolean): void {
    space.resumePending = value;
    this.events.emit("stateChanged", { spaceId: space.id, stateText: space.stateText, resumePending: value });
  }

  private giveBackInternal(space: Space, source: ControlSource, by: "user" | "agent"): ControlEvent {
    const waiters = this.waiters(space);
    const event = this.transition(space, "agent", source, {
      by,
      waiters,
      changes: { activeTargetId: space.activeTargetId, activeChanged: false, navigated: [], openedTabs: [], closedTabs: [] },
    });
    if (by === "user" && waiters === 0) this.setResumePending(space, true);
    return event;
  }

  private transition(space: Space, to: Space["ownership"], source: ControlSource, extra: Partial<ControlEvent> = {}): ControlEvent {
    const from = space.ownership;
    space.ownership = to;
    space.reason = to === "agentDelegatedToUser" ? (extra.reason ?? "manual_takeover") : undefined;
    const event: ControlEvent = { spaceId: space.id, from, to, source, at: Date.now(), ...extra };
    if (to === "agentDelegatedToUser") event.reason = space.reason;
    if (this.pendingScroll.delete(space.id)) event.userScrolled = true;
    this.controlLog.push(event);
    this.events.emit("control", event);
    return event;
  }

  private sessionState(sessionId: string) {
    let s = this.automated.get(sessionId);
    if (!s) {
      s = { automated: false, virtualRuntime: false };
      this.automated.set(sessionId, s);
    }
    return s;
  }

  private spaceOf(clientSpace: SpaceId | undefined): Space | undefined {
    return clientSpace === undefined ? undefined : this.spaces.get(clientSpace);
  }

  private installInterceptors(): void {
    const mux = this.mux;
    const notFound = (method: string): InterceptDecision => ({ kind: "error", code: CDP_ERROR.METHOD_NOT_FOUND, message: cdpMethodNotFoundMessage(method) });

    // btwinAutomation.*
    mux.registerInterceptor("btwinAutomation.*", ({ command }) => {
      const sid = command.sessionId;
      switch (command.method) {
        case "btwinAutomation.ping":
          return { kind: "respond", result: { result: "pong" } };
        case "btwinAutomation.enable":
          if (sid) this.sessionState(sid).automated = true;
          return { kind: "respond", result: {} };
        case "btwinAutomation.disable":
          return (async (): Promise<InterceptDecision> => {
            if (sid) {
              const s = this.sessionState(sid);
              s.automated = false;
              if (s.virtualRuntime) {
                s.virtualRuntime = false;
                await mux.browserCall("Runtime.enable", {}, sid).catch(() => {});
              }
            }
            return { kind: "respond", result: {} };
          })();
        default:
          return notFound(command.method);
      }
    });
    // virtual Runtime.enable on automated sessions
    mux.registerInterceptor("Runtime.enable", ({ command }) => {
      const sid = command.sessionId;
      if (!sid) return undefined;
      const s = this.sessionState(sid);
      if (!s.automated) return undefined;
      s.virtualRuntime = true;
      return { kind: "respond", result: {} };
    });
    mux.registerInterceptor("Runtime.disable", ({ command }) => {
      const sid = command.sessionId;
      if (!sid) return undefined;
      const s = this.sessionState(sid);
      if (s.virtualRuntime) {
        s.virtualRuntime = false;
        return { kind: "respond", result: {} };
      }
      return undefined;
    });
    // S3 cookie dump block + denied methods
    for (const m of CDP_COOKIE_DUMP_METHODS) {
      mux.registerInterceptor(m, ({ command }) => {
        if (m === "Network.getCookies" && Array.isArray(command.params?.urls) && command.params!.urls.length > 0) return undefined;
        return notFound(m);
      });
    }
    for (const m of CDP_DENIED_METHODS) mux.registerInterceptor(m, () => notFound(m));
    for (const p of CDP_DENIED_PREFIXES) mux.registerInterceptor(`${p}*`, ({ command }) => notFound(command.method));
    mux.registerInterceptor("Target.setAutoAttach", ({ command }) => (command.sessionId ? undefined : notFound(command.method)));
    // Never steal OS focus: logical activation only
    mux.registerInterceptor("Target.activateTarget", ({ command, spaceId }) => {
      const space = this.spaceOf(spaceId);
      const targetId = String(command.params?.targetId ?? "");
      if (space) {
        this.syncTabs(space);
        if (!space.targetIds.includes(targetId)) return { kind: "error", code: CDP_ERROR.SERVER_ERROR, message: CDP_TARGET_NOT_IN_SPACE };
        space.activeTargetId = targetId;
        void this.bridge.activateTab(targetId).then(() => this.syncTabs(space));
      }
      return { kind: "respond", result: {} };
    });
    mux.registerInterceptor("Page.bringToFront", ({ targetId, spaceId }) => {
      const space = this.spaceOf(spaceId);
      if (space && targetId) space.activeTargetId = targetId;
      return { kind: "respond", result: {} };
    });
    // Space boundary for attach / close
    const boundary = (key: "targetId") => ({ command, spaceId }: { command: { params?: Record<string, unknown> }; spaceId?: SpaceId }): InterceptDecision | undefined => {
      const space = this.spaceOf(spaceId);
      if (!space) return undefined;
      this.syncTabs(space);
      return space.targetIds.includes(String(command.params?.[key] ?? "")) ? undefined : { kind: "error", code: CDP_ERROR.SERVER_ERROR, message: CDP_TARGET_NOT_IN_SPACE };
    };
    mux.registerInterceptor("Target.attachToTarget", boundary("targetId"));
    mux.registerInterceptor("Target.closeTarget", boundary("targetId"));
    // Session commands must stay in the selected Space (pages of other Spaces are refused;
    // child targets such as OOPIFs and workers are not page tabs and pass).
    mux.registerInterceptor("*", ({ targetId, spaceId }) => {
      if (!targetId) return undefined;
      const space = this.spaceOf(spaceId);
      if (!space || !this.chrome.targets.has(targetId)) return undefined;
      this.syncTabs(space);
      return space.targetIds.includes(targetId) ? undefined : { kind: "error", code: CDP_ERROR.SERVER_ERROR, message: CDP_TARGET_NOT_IN_SPACE };
    });
  }
}

/**
 * In-process stand-in for SdkProxy: the object a script sees as
 * `globalThis.btwinRuntime`. Methods are own, enumerable and writable; arguments are
 * validated synchronously; replies and callbacks are bounced through the event loop.
 *
 * @param host Host to talk to.
 * @param clientId Unique client id (one per simulated script process).
 * @param info Optional client info (pid …).
 */
export function createFakeSdkRuntime(host: SdkHostService, clientId: ClientId, info: SdkClientInfo = {}): SdkNativeRuntime & { close(): Promise<void> } {
  const runtime = {} as Record<string, unknown>;
  host.openClient(
    clientId,
    {
      cdpMessage: (payload) =>
        setImmediate(() => {
          const cb = runtime.onCDPMessage;
          if (typeof cb === "function") cb(payload);
        }),
      cdpSendError: (message, code) =>
        setImmediate(() => {
          const cb = runtime.onSendCDPMessageError;
          if (typeof cb === "function") cb(message, code);
        }),
    },
    info,
  );
  let selected: number | undefined;
  const bounce = <T>(p: Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => p.then((v) => setImmediate(() => resolve(v)), (e) => setImmediate(() => reject(e))));
  for (const method of SDK_METHODS) {
    let fn: (...args: unknown[]) => unknown;
    if (method === "useTaskSpace") {
      fn = (...args) => {
        validateSdkArgs(method, args);
        selected = args[0] as number;
        host.useTaskSpace(clientId, selected);
        return selected;
      };
    } else if (method === "sendCDPMessage") {
      fn = (...args) => {
        validateSdkArgs(method, args);
        host.sendCDPMessage(clientId, args[0] as string);
        return undefined;
      };
    } else {
      fn = (...args) => {
        validateSdkArgs(method, args);
        const impl = (host as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method];
        return bounce(Promise.resolve().then(() => impl.call(host, clientId, ...args)));
      };
    }
    Object.defineProperty(runtime, method, { value: fn, enumerable: true, writable: true, configurable: true });
  }
  runtime.onCDPMessage = undefined;
  runtime.onSendCDPMessageError = undefined;
  Object.defineProperty(runtime, "close", { value: () => host.closeClient(clientId), enumerable: false, writable: true, configurable: true });
  void selected;
  return runtime as SdkNativeRuntime & { close(): Promise<void> };
}
