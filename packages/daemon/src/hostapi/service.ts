/**
 * HostApiService (I11): serves host API connections on the
 * I1 socket. After `hello{client:'hostapi'}` + `welcome` (done by the IPC server),
 * JSON frames carry JSON-RPC 2.0 and binary frames carry screen frames
 * (`encodeScreenFrame`). Authentication is the IPC server's token check; this
 * module never opens a port of its own.
 *
 * Notifications (after `spaces.subscribe`) come from the I5 registry events:
 *   created/tabsChanged/stateChanged → `space.changed`
 *   closed                           → `space.closed`
 *   control (state changed)          → `control.changed`, then `space.changed`
 *   control (with `changes`)         → `control.returned` (give-back, T3/T4a; also the
 *                                      re-notice of a give-back on an `agent` Space)
 * plus `dialog.opened`, `download.started` (observed CDP events), `screencast.changed`
 * (stream owner only) and `setup.completed`.
 *
 * Generic by design: no app names, no app-specific Space names or guards.
 *
 * @module
 */

import { HOSTAPI_ERROR, HOSTAPI_METHODS, HOSTAPI_VERSION, encodeScreenFrame } from "@wwt/protocol";
import type {
  ControlEvent,
  HostApiNotification,
  HostApiNotifications,
  HostSpace,
  JsonRpcFailure,
  JsonRpcNotification,
  JsonRpcSuccess,
  Space,
  SpaceId,
  SpaceTab,
  Unsubscribe,
} from "@wwt/protocol";

import type { IpcConnection } from "../ipc/server.js";
import type { HostApiDeps, HostBrowser, ScreencastOptions } from "./deps.js";
import { validAddress } from "../channel/hub.js";
import { BarAskError } from "./bar-asks.js";
import { BarFeed } from "./bar-feed.js";
import { HostApiError, invalidParams, notAvailable, read, spaceNotFound } from "./errors.js";
import { InputRelay } from "./input-relay.js";
import { HostProfiles, mapped } from "./profiles.js";
import { Screencaster, frontTarget } from "./screencaster.js";
import type { StreamSink } from "./screencaster.js";
import { WindowControl } from "./window-control.js";

/** Options of {@link HostApiService}. */
export interface HostApiServiceOptions extends HostApiDeps {
  /** Screencaster tuning. */
  screencast?: ScreencastOptions;
  /** Platform (tests). */
  platform?: NodeJS.Platform;
}

/** Extra method answered besides the I11 table: version and method list. */
export const HOSTAPI_HELLO = "hostapi.hello";

type Handler = (params: Record<string, unknown>, session: HostSession) => Promise<unknown> | unknown;

/** One host API connection. */
export class HostSession implements StreamSink {
  /** `undefined` = not subscribed; empty set = every Space. */
  subscription?: Set<SpaceId>;

  constructor(readonly connection: IpcConnection) {}

  get open(): boolean {
    return this.connection.open;
  }

  /** Whether notifications about `spaceId` go to this connection. */
  wants(spaceId: SpaceId): boolean {
    return this.subscription !== undefined && (this.subscription.size === 0 || this.subscription.has(spaceId));
  }

  notify<N extends HostApiNotification>(method: N, params: HostApiNotifications[N]): void {
    const msg: JsonRpcNotification<HostApiNotifications[N]> = { jsonrpc: "2.0", method, params };
    this.connection.send(msg as unknown as Record<string, unknown>);
  }

  frame(header: Parameters<StreamSink["frame"]>[0], jpeg: Buffer): void {
    this.connection.sendBinary(encodeScreenFrame(header, jpeg));
  }

  changed(params: HostApiNotifications["screencast.changed"]): void {
    this.notify("screencast.changed", params);
  }
}

/** Host API: one instance per daemon. */
export class HostApiService {
  readonly screencaster: Screencaster;
  readonly input: InputRelay;
  readonly windows: WindowControl;
  readonly profiles: HostProfiles;
  private readonly sessions = new Set<HostSession>();
  /** `spaces.rename` labels; dropped when the Space closes (never persisted, never shown to scripts). */
  private readonly labels = new Map<SpaceId, string>();
  /** {@link HostApiService.onNamesChanged} listeners. */
  private readonly nameListeners = new Set<(spaceId?: SpaceId) => void>();
  private readonly tabs = new Map<SpaceId, SpaceTab[]>();
  private readonly hooked = new Map<HostBrowser["mux"], Unsubscribe>();
  private readonly openDialogs = new Set<string>();
  private readonly downloads = new Set<string>();
  private readonly offs: Unsubscribe[] = [];
  private readonly handlers: Record<string, Handler>;
  /** What the floating bars show (`bar.poll`). */
  readonly bar: BarFeed;
  private disposed = false;

  constructor(private readonly deps: HostApiServiceOptions) {
    this.screencaster = new Screencaster(
      {
        registry: deps.registry,
        browser: deps.browser,
        now: deps.now,
        log: deps.log,
        onWindowState: (spaceId) => this.spaceChanged(spaceId),
      },
      deps.screencast,
    );
    this.input = new InputRelay({
      registry: deps.registry,
      control: deps.control,
      screencaster: this.screencaster,
      onViewerInput: deps.onViewerInput,
      now: deps.now,
    });
    this.windows = new WindowControl({
      registry: deps.registry,
      control: deps.control,
      browser: deps.browser,
      foreground: deps.foreground,
      platform: deps.platform,
      log: deps.log,
    });
    this.profiles = new HostProfiles({ ...deps, registry: deps.registry });
    this.bar = new BarFeed({ ...(deps.channel ? { channel: deps.channel } : {}), registry: deps.registry, browser: deps.browser, labelOf: (id) => this.labels.get(id), ...(deps.callerOf ? { callerOf: deps.callerOf } : {}), ...(deps.isUserTab ? { isUserTab: deps.isUserTab } : {}), ...(deps.asks ? { asks: deps.asks } : {}), ...(deps.display === false ? { display: false } : {}), now: deps.now, log: deps.log });
    this.handlers = this.buildHandlers();
    const ev = deps.registry.events;
    this.offs.push(
      ev.on("created", (s) => {
        this.hookBrowser(s.profileId);
        this.spaceChanged(s.id);
      }),
      ev.on("closed", (e) => {
        this.tabs.delete(e.spaceId);
        this.screencaster.onSpaceClosed(e.spaceId);
        this.labels.delete(e.spaceId);
        this.broadcast(e.spaceId, "space.closed", { spaceId: e.spaceId });
        this.bar.closed(e.spaceId);
      }),
      ev.on("tabsChanged", (e) => {
        this.tabs.set(e.spaceId, e.tabs.map((t) => ({ ...t })));
        this.screencaster.onTabsChanged(e.spaceId);
        this.spaceChanged(e.spaceId);
      }),
      ev.on("stateChanged", (e) => this.spaceChanged(e.spaceId)),
      ev.on("control", (e) => this.onControl(e)),
      // created / tabs / state / control: the bars show all of these
      ev.on("created", () => this.bar.bump()),
      ev.on("tabsChanged", () => this.bar.bump()),
      ev.on("stateChanged", () => this.bar.bump()),
      ev.on("control", () => this.bar.bump()),
    );
    const offEntry = deps.trust?.onEntry?.((e) => this.bar.action(e));
    if (offEntry) this.offs.push(offEntry);
    if (deps.setup) {
      this.offs.push(
        deps.setup.onCompleted((e) => this.notifySetupCompleted(e)),
      );
    }
    for (const s of deps.registry.list()) this.hookBrowser(s.profileId);
  }

  /**
   * Takes over a `hello{client:'hostapi'}` connection (after `welcome`).
   * Composition calls this from the IPC server's `onConnection`.
   */
  handleConnection(connection: IpcConnection): HostSession {
    const session = new HostSession(connection);
    this.sessions.add(session);
    connection.onRequest((msg) => void this.onMessage(session, msg));
    connection.onBinary(() => {
      // Apps send no binary frames in hostapi/1; ignore.
    });
    connection.onClose(() => {
      this.sessions.delete(session);
      for (const id of this.screencaster.streamsOf(session)) this.input.forget(id);
      void this.screencaster.dropSink(session);
    });
    return session;
  }

  /** True while at least one connection is subscribed (`hasHostSubscriber`). */
  hasSubscriber(): boolean {
    for (const s of this.sessions) if (s.open && s.subscription !== undefined) return true;
    return false;
  }

  private trust(): NonNullable<HostApiDeps["trust"]> {
    if (!this.deps.trust) throw notAvailable("site rules are not available in this daemon build");
    return this.deps.trust;
  }

  private loginHelper(): NonNullable<HostApiDeps["login"]> {
    if (!this.deps.login) throw notAvailable("the sign-in helper is not available in this daemon build");
    return this.deps.login;
  }

  /** Pushes `setup.completed` to subscribers (`SetupHost.notifyCompleted`). */
  notifySetupCompleted(payload: { profileId: string; account?: string }): void {
    const params: HostApiNotifications["setup.completed"] = { profileId: payload.profileId };
    if (payload.account !== undefined) params.account = payload.account;
    for (const s of this.sessions) if (s.open && s.subscription !== undefined) s.notify("setup.completed", params);
  }

  /** Space as reported to apps. */
  hostSpace(space: Space): HostSpace {
    const tabs = this.tabsOf(space);
    const h: HostSpace = {
      id: space.id,
      name: space.name,
      createdBy: space.createdBy,
      ownership: space.ownership,
      stateText: space.stateText,
      resumePending: space.resumePending,
      profileId: space.profileId,
      tabs,
    };
    if (space.reason !== undefined) h.reason = space.reason;
    if (space.activeTargetId !== undefined) h.activeTargetId = space.activeTargetId;
    const real = frontTarget(space);
    if (real !== undefined) h.realActiveTargetId = real;
    const min = this.screencaster.isMinimized(space.id);
    if (min !== undefined) h.minimized = min;
    const label = this.labels.get(space.id);
    if (label) h.label = label;
    const caller = this.deps.callerOf?.(space.id);
    if (caller) h.caller = caller;
    return h;
  }

  /** The person's label for a Space (`spaces.rename`), if any (tab group titles). */
  labelOf(spaceId: SpaceId): string | undefined {
    return this.labels.get(spaceId);
  }

  /**
   * Called after a display name may have changed: a Space label (`spaces.rename`, with its id) or a profile
   * role (`profiles.setRole` / `profiles.create`, without an id). Returns the unsubscribe function.
   */
  onNamesChanged(listener: (spaceId?: SpaceId) => void): Unsubscribe {
    this.nameListeners.add(listener);
    return () => this.nameListeners.delete(listener);
  }

  private namesChanged(spaceId?: SpaceId): void {
    for (const l of this.nameListeners) {
      try {
        l(spaceId);
      } catch {
        // display only
      }
    }
  }

  /** Direct call of a method (tests, CLI commands). Throws {@link HostApiError}. */
  async call(method: string, params: Record<string, unknown> = {}, session?: HostSession): Promise<unknown> {
    const handler = Object.hasOwn(this.handlers, method) ? this.handlers[method] : undefined;
    if (!handler) throw new HostApiError(HOSTAPI_ERROR.METHOD_NOT_FOUND, `method not found: ${method}`);
    return handler(params, session ?? DETACHED);
  }

  /** Stops streams and listeners. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    for (const off of this.hooked.values()) off();
    this.hooked.clear();
    await this.screencaster.dispose();
    for (const s of this.sessions) s.connection.close();
    this.sessions.clear();
    this.bar.dispose();
  }

  // ------------------------------------------------------------ JSON-RPC

  private async onMessage(session: HostSession, msg: unknown): Promise<void> {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
      return this.reply(session, fail(null, HOSTAPI_ERROR.INVALID_REQUEST, "expected one JSON-RPC 2.0 request object (no batches)"));
    }
    const req = msg as Record<string, unknown>;
    const id = typeof req.id === "number" || typeof req.id === "string" ? req.id : undefined;
    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return this.reply(session, fail(id ?? null, HOSTAPI_ERROR.INVALID_REQUEST, 'expected {"jsonrpc":"2.0","id","method","params"}'));
    }
    if (id === undefined) return; // notifications from the app are not used in hostapi/1
    let params: Record<string, unknown>;
    try {
      params = read.object(req.params);
    } catch (error) {
      return this.reply(session, fail(id, HOSTAPI_ERROR.INVALID_PARAMS, (error as Error).message));
    }
    try {
      const result = await this.call(req.method, params, session);
      const ok: JsonRpcSuccess = { jsonrpc: "2.0", id, result: result ?? {} };
      this.reply(session, ok);
    } catch (error) {
      if (error instanceof HostApiError) return this.reply(session, fail(id, error.code, error.message, error.data));
      this.deps.log?.(`hostapi: ${req.method} failed: ${(error as Error).message}`);
      this.reply(session, fail(id, HOSTAPI_ERROR.INTERNAL, (error as Error).message ?? "internal error"));
    }
  }

  private reply(session: HostSession, msg: JsonRpcSuccess | JsonRpcFailure): void {
    session.connection.send(msg as unknown as Record<string, unknown>);
  }

  private buildHandlers(): Record<string, Handler> {
    const space = (p: Record<string, unknown>): Space => {
      const id = read.spaceId(p);
      const s = this.deps.registry.get(id);
      if (!s) throw spaceNotFound(id);
      return s;
    };
    const empty = {};
    return {
      [HOSTAPI_HELLO]: () => ({ version: HOSTAPI_VERSION, methods: [...HOSTAPI_METHODS], daemonVersion: this.deps.version ?? "0.0.0" }),
      "bar.poll": async (p) => {
        const seq = p.seq === undefined ? undefined : p.seq;
        if (seq !== undefined && !Number.isInteger(seq)) throw invalidParams("seq must be an integer");
        const wait = p.waitMs === undefined ? 0 : p.waitMs;
        if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) throw invalidParams("waitMs must be a number of ms");
        return this.bar.poll(seq as number | undefined, wait);
      },
      "bar.place": (p) => {
        const id = p.spaceId as number;
        if (!Number.isInteger(id)) throw invalidParams("spaceId must be an integer");
        const n = (k: "x" | "y" | "width" | "height" | "windowWidth" | "windowHeight") => {
          const v = (p as Record<string, unknown>)[k];
          if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > 100_000) throw invalidParams(`${k} must be a number`);
          return Math.round(v);
        };
        this.bar.place(id, { x: n("x"), y: n("y"), width: n("width"), height: n("height"), windowWidth: n("windowWidth"), windowHeight: n("windowHeight") });
        return empty;
      },
      // Ghost approval: only the person's answer to the open question, inside its time window; never automatic.
      "bar.confirm": (p) => {
        const s = space(p);
        const asks = this.deps.asks;
        if (!asks?.features.confirm) throw notAvailable("ghost approval is off in this engine (WWT_BAR_CONFIRM)");
        if (typeof p.id !== "string" || !p.id || p.id.length > 100) throw invalidParams("id must be the question's id");
        if (p.answer !== "approve" && p.answer !== "cancel") throw invalidParams('answer must be "approve" or "cancel"');
        try {
          return { answer: asks.answer(s.id, p.id, p.answer) };
        } catch (e) {
          if (e instanceof BarAskError) throw e.kind === "not-available" ? notAvailable(e.message) : invalidParams(e.message);
          throw e;
        }
      },
      // The person turns the "popups closed" line off (or on) for a site. Nothing is closed by the engine.
      "bar.popupsOff": (p) => {
        space(p);
        const asks = this.deps.asks;
        if (!asks?.features.popups) throw notAvailable("the popups line is off in this engine (WWT_BAR_POPUPS)");
        if (typeof p.site !== "string" || !/^[A-Za-z0-9.:[\]-]{1,200}$/.test(p.site)) throw invalidParams("site must be a host such as shop.example.com");
        if (typeof p.off !== "boolean") throw invalidParams("off must be true or false");
        return asks.popupsOff(p.site.toLowerCase(), p.off);
      },
      // "Go to that window": only on the person's press; the window must hold a tab of this space.
      "bar.focusWindow": async (p) => {
        const s = space(p);
        if (!Number.isInteger(p.windowId)) throw invalidParams("windowId must be an integer");
        const w = this.bar.snapshot().spaces.find((x) => x.id === s.id)?.windows?.find((x) => x.windowId === p.windowId);
        const target = w?.tabs.find((t) => t.agent)?.targetId ?? w?.tabs[0]?.targetId;
        if (!target) throw invalidParams("that window holds no tab of this space");
        await this.windows.show(s.id, target, "app");
        return empty;
      },
      "channel.post": (p) => {
        // What the person typed in the bar: the only way in with origin "user".
        const hub = this.deps.channel;
        if (!hub) throw notAvailable("the message channel is not available in this daemon build");
        const to = p.to === undefined ? "agent" : p.to;
        if (typeof to !== "string" || !validAddress(to) || to === "user") throw invalidParams('to must be "agent" or "space:<id>"');
        if (typeof p.body !== "string" || !p.body.trim()) throw invalidParams("body must be non-empty text");
        const spaceId = p.spaceId === undefined ? undefined : read.spaceId(p);
        const m = hub.post({ from: "user", to, origin: "user", body: p.body, ...(spaceId !== undefined ? { spaceId } : {}) });
        return { id: m.id };
      },
      "task.stop": async (p) => {
        const s = space(p);
        // No run is cancelled yet (the in-page bar's stop does the same): the person takes control, which blocks the
        // agent's next call. Pressed on the bar, so it counts as the window's button.
        if (s.ownership === "agent") await this.deps.control.takeOver(s.id, "window-button");
        return { ownership: this.deps.registry.get(s.id)?.ownership ?? s.ownership };
      },
      "spaces.list": async () => {
        await this.refreshTabs();
        return { version: HOSTAPI_VERSION, spaces: this.deps.registry.list().map((s) => this.hostSpace(s)) };
      },
      "spaces.subscribe": (p, session) => {
        if (session === DETACHED) throw notAvailable("spaces.subscribe needs a connection");
        const ids = p.spaceIds;
        if (ids !== undefined && (!Array.isArray(ids) || !ids.every((i) => Number.isInteger(i)))) {
          throw invalidParams("spaceIds must be an array of integers");
        }
        session.subscription = new Set((ids as number[] | undefined) ?? []);
        return { subscribed: true };
      },
      "screencast.start": async (p, session) => {
        if (session === DETACHED) throw notAvailable("screencast.start needs a connection");
        const id = read.spaceId(p);
        const target = p.targetId === undefined ? undefined : read.string(p, "targetId");
        return this.screencaster.start(session, id, Screencaster.params(p), target);
      },
      "screencast.stop": async (p) => {
        const streamId = read.string(p, "streamId");
        await this.screencaster.stop(streamId);
        this.input.forget(streamId);
        return empty;
      },
      "screencast.ack": (p) => {
        this.screencaster.ack(read.string(p, "streamId"), read.int(p, "seq"));
        return empty;
      },
      "input.mouse": async (p) => (await this.input.mouse(p), empty),
      "input.wheel": async (p) => (await this.input.wheel(p), empty),
      "input.key": async (p) => (await this.input.key(p), empty),
      "input.text": async (p) => (await this.input.text(p), empty),
      "window.show": async (p) => {
        const s = space(p);
        const target = p.targetId === undefined ? undefined : read.string(p, "targetId");
        await this.windows.show(s.id, target, "app");
        return empty;
      },
      "tabs.activate": async (p) => {
        const s = space(p);
        await this.windows.activateTab(s.id, read.string(p, "targetId"));
        return empty;
      },
      "setup.start": async (p) => {
        if (!this.deps.setup && !this.deps.profilesService) throw notAvailable("first-run setup is not available in this daemon build");
        const profileId = p.profileId === undefined ? undefined : read.string(p, "profileId");
        const sites = p.sites;
        if (sites !== undefined && (!Array.isArray(sites) || !sites.every((x) => typeof x === "string"))) {
          throw invalidParams("sites must be an array of strings");
        }
        const svc = this.deps.profilesService;
        if (svc) {
          const r = await mapped(() => svc.startSetup({ profileId, sites: sites as string[] | undefined }));
          return { spaceId: r.spaceId };
        }
        return this.deps.setup!.start({ profileId, sites: sites as string[] | undefined });
      },
      "ownership.takeOver": async (p) => {
        const s = space(p);
        await this.deps.control.takeOver(s.id, p.bar === true ? "window-button" : "app");
        return { ownership: this.deps.registry.get(s.id)?.ownership ?? s.ownership };
      },
      "ownership.giveBack": async (p) => {
        const s = space(p);
        // `bar: true`: pressed on the floating bar, i.e. the window's own button
        const e = await this.deps.control.giveBack(s.id, p.bar === true ? "window-button" : "app");
        return { ownership: e.to, waiters: e.waiters ?? 0 };
      },
      "control.ack": (p) => {
        const s = space(p);
        this.deps.control.ack(s.id);
        return empty;
      },
      "profiles.list": () => this.profiles.list(),
      "profiles.setRetention": (p) => this.profiles.setRetention(p),
      "profiles.remove": (p) => this.profiles.remove(p),
      "profiles.setRole": async (p) => {
        const r = await this.profiles.setRole(p);
        this.namesChanged();
        return r;
      },
      "profiles.create": async (p) => {
        const r = await this.profiles.create(p);
        this.namesChanged();
        return r;
      },
      "login.sites": () => this.loginHelper().sites(),
      "login.open": (p) => {
        const profileId = p.profileId === undefined ? undefined : read.string(p, "profileId");
        const item = (x: unknown): boolean =>
          typeof x === "string" || (!!x && typeof x === "object" && typeof (x as { site?: unknown }).site === "string");
        if (!Array.isArray(p.sites) || !p.sites.every(item)) throw invalidParams("sites must be an array of addresses or {site}");
        const sites = (p.sites as (string | { site: string })[]).map((x) => (typeof x === "string" ? x : x.site));
        return mapped(() => this.loginHelper().open({ profileId, sites }));
      },
      "login.mark": (p) => {
        const profileId = p.profileId === undefined ? undefined : read.string(p, "profileId");
        if (!Array.isArray(p.keys) || !p.keys.every((x) => typeof x === "string")) throw invalidParams("keys must be an array of strings");
        if (typeof p.done !== "boolean") throw invalidParams("done must be true or false");
        const keys = p.keys as string[];
        const done = p.done;
        return mapped(() => this.loginHelper().mark({ profileId, keys, done }));
      },
      "login.forget": (p) => {
        const profileId = p.profileId === undefined ? undefined : read.string(p, "profileId");
        if (!Array.isArray(p.keys) || !p.keys.every((x) => typeof x === "string")) throw invalidParams("keys must be an array of strings");
        const keys = p.keys as string[];
        return mapped(() => this.loginHelper().forget({ profileId, keys }));
      },
      "login.done": (p) => {
        const profileId = p.profileId === undefined ? undefined : read.string(p, "profileId");
        if (!Array.isArray(p.marked) || !p.marked.every((x) => typeof x === "string")) throw invalidParams("marked must be an array of strings");
        const marked = p.marked as string[];
        return mapped(() => this.loginHelper().done({ profileId, marked }));
      },
      "rules.get": () => this.trust().state(),
      "rules.set": async (p) => {
        const sites = (p.sites ?? {}) as unknown;
        if (typeof p.default !== "string" || !sites || typeof sites !== "object" || !Array.isArray(p.confirmWords)) throw invalidParams("rules need default, sites and confirmWords");
        const r = await this.trust().set({ default: p.default, sites: sites as Record<string, string>, confirmWords: (p.confirmWords as unknown[]).map(String), ...(typeof p.maskNumbers === "boolean" ? { maskNumbers: p.maskNumbers } : {}), ...(typeof p.strictSubrequests === "boolean" ? { strictSubrequests: p.strictSubrequests } : {}) });
        return { ...r, state: this.trust().state() };
      },
      "actions.recent": (p) => {
        const limit = p.limit === undefined ? undefined : Number(p.limit);
        return { entries: this.trust().recent(Number.isInteger(limit) ? limit : undefined) };
      },
      "spaces.rename": (p) => {
        const s = space(p);
        if (typeof p.label !== "string") throw invalidParams("label must be a string");
        const label = p.label.trim().slice(0, 60);
        if (label && label !== s.name) this.labels.set(s.id, label);
        else this.labels.delete(s.id);
        this.spaceChanged(s.id);
        this.namesChanged(s.id);
        return label && label !== s.name ? { label } : {};
      },
    };
  }

  // ------------------------------------------------------------ notifications

  private broadcast<N extends HostApiNotification>(spaceId: SpaceId, method: N, params: HostApiNotifications[N]): void {
    for (const s of this.sessions) if (s.open && s.wants(spaceId)) s.notify(method, params);
  }

  private spaceChanged(spaceId: SpaceId): void {
    const space = this.deps.registry.get(spaceId);
    if (!space || !this.anyWants(spaceId)) return;
    const h = this.hostSpace(space);
    const params: HostApiNotifications["space.changed"] = { space: h, tabs: h.tabs, ownership: h.ownership, stateText: h.stateText };
    if (h.reason !== undefined) params.reason = h.reason;
    this.broadcast(spaceId, "space.changed", params);
  }

  private onControl(e: ControlEvent): void {
    if (e.from !== e.to) {
      const params: HostApiNotifications["control.changed"] = { spaceId: e.spaceId, ownership: e.to, source: e.source, at: e.at };
      if (e.reason !== undefined) params.reason = e.reason;
      if (e.interrupted) params.interrupted = { ...e.interrupted };
      if (e.userScrolled) params.userScrolled = true;
      if (e.stall) params.stall = { kind: e.stall.kind, method: e.stall.method, ms: e.stall.ms };
      this.broadcast(e.spaceId, "control.changed", params);
    }
    if (e.changes) {
      this.broadcast(e.spaceId, "control.returned", {
        spaceId: e.spaceId,
        by: e.by ?? "user",
        waiters: e.waiters ?? 0,
        changes: structuredClone(e.changes),
      });
    }
    if (e.from !== e.to) this.spaceChanged(e.spaceId);
  }

  private anyWants(spaceId: SpaceId): boolean {
    for (const s of this.sessions) if (s.open && s.wants(spaceId)) return true;
    return false;
  }

  /** Observes JS dialogs and downloads of a profile's Chrome (read-only). */
  private hookBrowser(profileId: string): void {
    const browser = this.deps.browser(profileId);
    if (!browser || this.hooked.has(browser.mux)) return;
    const mux = browser.mux;
    const off = mux.onBrowserEvent((event) => {
      const p = (event.params ?? {}) as Record<string, unknown>;
      switch (event.method) {
        case "Page.javascriptDialogOpening": {
          const targetId = event.sessionId ? mux.sessionTarget(event.sessionId) : undefined;
          const space = targetId ? this.deps.registry.spaceOfTarget(targetId) : undefined;
          if (!targetId || !space || this.openDialogs.has(targetId)) return;
          this.openDialogs.add(targetId);
          const type = String(p.type ?? "alert") as HostApiNotifications["dialog.opened"]["type"];
          const params: HostApiNotifications["dialog.opened"] = { spaceId: space.id, targetId, type, message: String(p.message ?? "") };
          if (typeof p.defaultPrompt === "string" && type === "prompt") params.defaultPrompt = p.defaultPrompt;
          this.broadcast(space.id, "dialog.opened", params);
          return;
        }
        case "Page.javascriptDialogClosed": {
          const targetId = event.sessionId ? mux.sessionTarget(event.sessionId) : undefined;
          if (targetId) this.openDialogs.delete(targetId);
          return;
        }
        case "Browser.downloadWillBegin":
        case "Page.downloadWillBegin": {
          const guid = String(p.guid ?? "");
          if (!guid || this.downloads.has(guid)) return;
          const frameTarget = typeof p.frameId === "string" ? p.frameId : undefined;
          const targetId =
            (frameTarget && this.deps.registry.spaceOfTarget(frameTarget) ? frameTarget : undefined) ??
            (event.sessionId ? mux.sessionTarget(event.sessionId) : undefined);
          const space = targetId ? this.deps.registry.spaceOfTarget(targetId) : undefined;
          if (!targetId || !space) return;
          this.downloads.add(guid);
          if (this.downloads.size > 1000) this.downloads.delete(this.downloads.values().next().value as string);
          this.broadcast(space.id, "download.started", {
            spaceId: space.id,
            targetId,
            url: String(p.url ?? ""),
            suggestedFilename: String(p.suggestedFilename ?? ""),
            guid,
          });
          return;
        }
      }
    });
    this.hooked.set(mux, off);
  }

  // ------------------------------------------------------------ tab details

  private tabsOf(space: Space): SpaceTab[] {
    const known = new Map((this.tabs.get(space.id) ?? []).map((t) => [t.targetId, t]));
    return space.targetIds.map((targetId, index) => {
      const t = known.get(targetId);
      const tab: SpaceTab = { targetId, index, url: t?.url ?? "", title: t?.title ?? "" };
      if (t?.openerId) tab.openerId = t.openerId;
      return tab;
    });
  }

  /** Fills URL/title of tabs not reported by `tabsChanged` yet (`Target.getTargets`, browser level). */
  private async refreshTabs(): Promise<void> {
    const spaces = this.deps.registry.list();
    const missing = spaces.filter((s) => {
      const known = new Set((this.tabs.get(s.id) ?? []).map((t) => t.targetId));
      return s.targetIds.some((t) => !known.has(t));
    });
    const profiles = new Set(missing.map((s) => s.profileId));
    for (const profileId of profiles) {
      const browser = this.deps.browser(profileId);
      if (!browser) continue;
      let infos: { targetId: string; url?: string; title?: string; openerId?: string }[] = [];
      try {
        infos = (await browser.mux.browserCall("Target.getTargets"))?.targetInfos ?? [];
      } catch {
        continue;
      }
      const byId = new Map(infos.map((i) => [i.targetId, i]));
      for (const s of missing.filter((m) => m.profileId === profileId)) {
        const known = new Map((this.tabs.get(s.id) ?? []).map((t) => [t.targetId, t]));
        this.tabs.set(
          s.id,
          s.targetIds.map((targetId, index) => {
            const i = known.get(targetId) ?? byId.get(targetId);
            const tab: SpaceTab = { targetId, index, url: i?.url ?? "", title: i?.title ?? "" };
            if (i?.openerId) tab.openerId = i.openerId;
            return tab;
          }),
        );
      }
    }
  }
}

/** Placeholder session for direct calls (no connection). */
const DETACHED = new HostSession({
  client: "hostapi",
  open: false,
  send() {},
  sendBinary() {},
  onRequest() {},
  onBinary() {},
  onClose() {},
  close() {},
});

function fail(id: number | string | null, code: number, message: string, data?: unknown): JsonRpcFailure {
  const error: JsonRpcFailure["error"] = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}
