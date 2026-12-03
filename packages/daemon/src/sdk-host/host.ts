/**
 * SdkHost — the daemon's I3 {@link SdkHostService}, also exposing I5
 * {@link SpaceRegistry} (through its store) and {@link SpaceControl} (through
 * its ownership controller).
 *
 * One instance per daemon; several Chromes (one per profile) are supported
 * through {@link BrowserProvider}.
 *
 * @module
 */

import { ForegroundRescue } from "./foreground-tab.js";
import { ChannelHub, RECEIVE_MAX_MS, validAddress } from "../channel/hub.js";
import { uiText, SdkMessages, USER_STILL_ACTIVE, WAITER_WINDOW_MS, sdkCodedError, sdkError, overlayStateFor, settleArgs } from "@wwt/protocol";
import type {
  ChannelRequest,
  AgentInputLog,
  BrowserVersionResult,
  CdpClientHandle,
  ClientId,
  ControlEvent,
  CreateTabResult,
  SdkClientInfo,
  SdkClientSink,
  SdkErrorResult,
  SdkHostService,
  SdkProfileInfo,
  InputWatcher,
  ListProfilesResult,
  ListTabsResult,
  ListTaskSpacesResult,
  OverlayController,
  SnapshotEngine,
  SnapshotOptions,
  SnapshotResult,
  SpaceId,
  TaskSpaceRef,
  UserControlReason,
} from "@wwt/protocol";

import { OwnershipController } from "../ownership/controller.js";
import { cascadeBounds, desktopWindowPlan, parseWorkArea, WORK_AREA_EXPRESSION } from "../spaces/layout.js";
import type { Rect } from "../spaces/layout.js";
import { applyDefaultDeny } from "../spaces/permissions.js";
import type { DefaultDenyReport } from "../spaces/permissions.js";
import { SpaceStore, isValidSpaceId } from "../spaces/store.js";
import type { SpaceRecord, TabRecord } from "../spaces/store.js";
import { TabSessions } from "../spaces/tab-sessions.js";
import { pageProbeSource } from "./page-probes.js";
import { Settler } from "./settle.js";
import { TabTracker } from "../spaces/tab-tracker.js";
import type { TabTrackerHooks } from "../spaces/tab-tracker.js";
import type { BrowserHandle, BrowserProvider, ProfileSource } from "./browsers.js";
import { DialogTracker } from "./dialogs.js";
import { FocusEmulator } from "./focus.js";
import { FrameSessions } from "./frames.js";
import { installSdkInterceptors } from "./interceptors.js";
import { createSdkTrace, traceMark } from "./trace.js";
import { StallWatcher } from "./stall.js";
import type { StallKind, StallMode, StallRecord } from "./stall.js";
import type { SdkTrace } from "./trace.js";
import type { SdkInterceptors } from "./interceptors.js";
import type { KeyboardPointerMode } from "./keyboard-pointer.js";

/** Options of {@link SdkHost}. */
export interface SdkHostOptions {
  /** Profiles for `listProfiles` / `createTaskSpace(name, profileId)`. */
  profiles: ProfileSource;
  /** One Chrome per profile. */
  browsers: BrowserProvider;
  /** Snapshot engine. Without it `snapshot()` rejects `BTWIN_SNAPSHOT_FAILED`. */
  snapshotEngine?: SnapshotEngine;
  /** Overlay. */
  overlay?: OverlayController;
  /**
   * Hides the rich in-page layer around a capture that does not go through the CDP interceptors
   * (the snapshot engine uses `mux.browserCall`). Composition wires this to `ui.hideForCapture`.
   * Returns a restore function; no-op when unset or quiet style.
   */
  hideForCapture?: (targetId: string) => Promise<() => Promise<void>>;
  /** User input detection; the host subscribes the ownership controller. */
  inputWatcher?: InputWatcher;
  /**
   * Who wires the UI. `internal` (default): this host subscribes the InputWatcher and
   * toolbar to take-overs, watches tabs, paints overlay and badge. `external`: the UI module's `attachUi`
   * does all that through SpaceRegistry/SpaceControl; the host only feeds the T4a quiet clock from the
   * InputWatcher and still calls `overlay.moveCursor` for animationHighlightMouseToPosition.
   */
  uiWiring?: "internal" | "external";
  /** Humanizer input log, for `interrupted`. */
  inputLog?: AgentInputLog;
  /** Product version reported by `getBrowserVersion`. */
  productVersion?: string;
  /** Update check for `getBrowserVersion` (default: none). */
  updateAvailable?: () => boolean | Promise<boolean>;
  /** Place new Space windows in a cascade inside the work area (default true). */
  windowLayout?: boolean;
  /** Preferred size of new Space windows (default: Chrome's own default size); always clamped to the work area. */
  windowSize?: { width: number; height: number };
  /**
   * Opt-in only (default **false**): deny prompt-type permissions per profile with
   * `Browser.setPermission`. Off by default because it is visible to pages
   * (`Notification.permission === 'denied'` where a person's Chrome says `'default'`,
   * and some sites then behave differently). Only for a
   * user who explicitly chose it.
   */
  defaultDenyPermissions?: boolean;
  /**
   * Run the SDK's element probes (selector/locator resolution) in a daemon isolated world instead of the page's main
   * world. Default `true`; `false` keeps the SDK's own behaviour. The composed
   * daemon turns it off with `WWT_ISOLATE_PROBES=0`.
   */
  isolateElementProbes?: boolean;
  /**
   * The agent's pointer before element-targeted keyboard actions (`keyboard-pointer.ts`): read before every action.
   * Absent → `off` (the SDK's own behaviour). The composed daemon sets it from the wheel mode.
   */
  keyboardPointer?: () => KeyboardPointerMode;
  /** `false` turns off the clearer "covered" error texts (`obstruction.ts`). Default on. */
  obstructionHints?: boolean;
  /** `false` turns `blocked.ts` off. Default on. */
  blocked?: boolean;
  /** `false` keeps the SDK's retries for blocked actions (`blocked.ts`). Default on. */
  blockedFast?: boolean;
  /** `false` keeps the SDK's own hit rules (`cover-relay.ts`: label / same-name relay, move off a hover menu). Default on. */
  coverRelay?: boolean;
  /**
   * `WWT_USER_TABS=1`: Tabs the person opened in an agent Space window. They are left out of
   * `listTabs` and never become the agent's logical active tab (so `snapshot` stays on the agent's tab).
   * Absent → every Space tab is the agent's (default, the SDK behaviour).
   */
  hiddenTab?: (spaceId: SpaceId, targetId: string) => boolean;
  /** Why a Space is with the person because the extension went away (`extension-return.ts` `noteOf`). */
  controlNote?: (spaceId: SpaceId) => string | undefined;
  /**
   * stall watcher.
   * `observe` records through {@link SdkHostOptions.onStall} without changing ownership;
   * `on` performs T6 (`source:"system"`, contract reason key). Default `off`; the composed daemon defaults to
   * `observe` (`WWT_STALL_HANDOFF`).
   */
  stallMode?: StallMode;
  /** Receives stall records (`would_handoff` / `handoff` / `suppressed`). */
  onStall?: (record: StallRecord) => void;
  /** Stall watcher limits / cooldown / check interval (tests). */
  stallTuning?: { limits?: Partial<Record<StallKind, number>>; cooldownMs?: number; intervalMs?: number };
  /** Focus emulation on the operated tab of each agent Space (default true). */
  focusEmulation?: boolean;
  /** Longest one queued tab-event step holds its Space's chain (tests; default `DEFAULT_STEP_STALL_MS`). */
  trackerStepStallMs?: number;
  /** Badge on the extension action per Space window (default true when a bridge exists). */
  badges?: boolean;
  /** UI language of the badge text (default `ko`). */
  lang?: string;
  /** T4a quiet period / upper bound (tests). */
  takeoverQuietMs?: number;
  takeoverMaxWaitMs?: number;
  /** Timeout for the D-TAB 2nd-plan `window.open` tab to appear (default 3000 ms). */
  windowOpenTimeoutMs?: number;
  now?: () => number;
  log?: (message: string, error?: unknown) => void;
  /** Timing trace (default: from `WWT_SDK_TRACE`). */
  trace?: SdkTrace;
  /**
   * A refusal for `pageProbe` on a tab, or `undefined` to allow. Probes are fixed and read-only, so only
   * `block` sites (where agents may not even read) refuse them.
   */
  pageProbeRefusal?: (targetId: string) => string | undefined;
  /** A refusal for `createTab(url)` (a `block` site), or `undefined`. The method runs inside the daemon. */
  openRefusal?: (url: string) => string | undefined;
  /** A refusal for `snapshot` of a tab (a `block` site), or `undefined`. */
  readRefusal?: (targetId: string) => string | undefined;
  /**
   * Smart settle: watch tabs before actions (DOM watch, network events) and answer `quiet` probes. Default on;
   * `false` turns the watch off (a `quiet` probe then answers "not settled, error" at once and the worker falls back to
   * its fixed wait). `extraHosts` adds hosts that are never waited for; `trackingOff` drops the built-in list.
   */
  settle?: false | { extraHosts?: readonly string[]; trackingOff?: boolean };
  /** Every `state` probe's answer (the change report reads before and after each action); for the popups line. */
  onPageState?: (targetId: string, state: unknown) => void;
}

/** Longest `listTabs` waits for its Space's popups to be classified. */
const LIST_TABS_SPACE_WAIT_MS = 1000;
/** Longest `listTabs` waits for the extension's tab order and Chrome's target infos before answering from the store. */
const LIST_TABS_REFRESH_MAX_MS = 1500;
/**
 * The SDK's `taskSpace()` calls `listTabs` right after `createTaskSpace`.
 * (twice) right after `createTaskSpace`. Within this time of creation, while the Space still has only the tab the daemon
 * made (checked after the popup wait), `listTabs` skips the extension's tab-order query: it cost ~70–100 ms per call
 * (Chrome's `chrome.tabs.query` is slow while the new window is being set up) and could only report that same tab.
 * The popup wait and the `Target.getTargets` info refresh (URL/title without an event) still run.
 */
const FRESH_SPACE_LIST_MS = 1000;
/** Longest a Space lookup waits for a running restore before answering with what is there. */
const RESTORE_GATE_MAX_MS = 20_000;

interface Binding {
  key: string;
  handle: BrowserHandle;
  tracker: TabTracker;
  dialogs: DialogTracker;
  interceptors: SdkInterceptors;
  workArea?: Rect;
  permissions?: Promise<DefaultDenyReport>;
  offToolbar?: () => void;
}

interface ClientRecord {
  id: ClientId;
  sink: SdkClientSink;
  info: SdkClientInfo;
  selected?: SpaceId;
  /** Spaces selected since the last {@link SdkHostService.takeBarMessages} (the run's spaces). */
  used?: Set<SpaceId>;
  /** Aborted when the client closes: its channel waits end without taking a message. */
  gone?: AbortController;
  handles: Map<string, CdpClientHandle>;
  probes: Map<SpaceId, number>;
  closed: boolean;
  /** Trace only: CDP commands awaiting their reply (id → method, send time). */
  inflight?: Map<number, { method: string; at: number; type?: string }>;
}

/** Badge colours per ownership. */
export const BADGE_COLOR = { agent: "#2563eb", agentDelegatedToUser: "#d97706", user: "#6b7280" } as const;

/** Badge text and colour per ownership, the text in `lang`. */
export function badgeOf(ownership: keyof typeof BADGE_COLOR, lang: string = "ko"): { text: string; color: string } {
  const text = ownership === "agent" ? "AI" : ownership === "agentDelegatedToUser" ? uiText(lang, "bar.me") : "";
  return { text, color: BADGE_COLOR[ownership] };
}

const WINDOW_OPEN_SCHEMES = /^(https?:|about:blank)/i;

/** The daemon's SDK host. */
/** Longest hand-off message shown in the bar (characters). */
export const HANDOFF_MESSAGE_MAX = 280;

/**
 * The agent's hand-off message as plain text: control and direction-override characters out, spaces
 * collapsed, at most three lines, cut to {@link HANDOFF_MESSAGE_MAX}. `""` when none. The layer shows it with
 * `textContent`, never as markup.
 */
export function handOffText(message: unknown): string {
  if (typeof message !== "string") return "";
  const lines = message
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 3);
  const text = lines.join("\n");
  return text.length > HANDOFF_MESSAGE_MAX ? `${text.slice(0, HANDOFF_MESSAGE_MAX - 1)}…` : text;
}

export class SdkHost implements SdkHostService {
  /** Space model (I5 SpaceRegistry). */
  private readonly callers = new Map<ClientId, string>();
  private readonly spaceCallers = new Map<SpaceId, string>();
  readonly store: SpaceStore;
  /** Message channel shared by the bars, the agent and task spaces. */
  readonly channelHub = new ChannelHub();
  /** Ownership state machine (I5 SpaceControl). */
  readonly ownership: OwnershipController;
  /** Daemon page sessions. */
  readonly sessions: TabSessions;
  /** Focus emulation. */
  readonly focus: FocusEmulator;
  /** Smart settle; undefined when turned off. */
  readonly settler: Settler | undefined;
  /** Timing trace (`WWT_SDK_TRACE`, off by default). */
  readonly trace: SdkTrace;

  private readonly opts: SdkHostOptions;
  private readonly now: () => number;
  private readonly log: (message: string, error?: unknown) => void;
  private readonly bindings = new Map<string, Promise<Binding>>();
  private readonly ready = new Map<string, Binding>();
  /** Space id → creation time and first tab (see {@link FRESH_SPACE_LIST_MS}). */
  private readonly freshSpaces = new Map<number, { at: number; targetId: string }>();
  /** stall watcher. */
  readonly stall: StallWatcher;
  private readonly clients = new Map<ClientId, ClientRecord>();
  private readonly frames = new Map<string, FrameSessions>();

  constructor(options: SdkHostOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((m, e) => console.error(`[sdk-host] ${m}`, e ?? ""));
    this.store = new SpaceStore(this.now);
    this.sessions = new TabSessions((targetId) => {
      const tab = this.store.tab(targetId);
      return tab ? this.ready.get(tab.browserKey)?.handle.mux : undefined;
    });
    this.focus = new FocusEmulator(this.sessions, options.focusEmulation ?? true, this.log);
    this.settler =
      options.settle === false
        ? undefined
        : new Settler({
            session: (t) => this.sessions.get(t),
            evaluate: (t, e, o) => this.sessions.evaluateIsolated(t, e, o),
            extraHosts: options.settle?.extraHosts,
            trackingOff: options.settle?.trackingOff,
            log: (...a) => this.log(String(a[0]), a[1]),
          });
    this.ownership = new OwnershipController({
      store: this.store,
      waiters: (id) => this.waiters(id),
      inputLog: options.inputLog,
      quietMs: options.takeoverQuietMs,
      maxWaitMs: options.takeoverMaxWaitMs,
      now: this.now,
      log: this.log,
      sendRelease: (space, r) => {
        const b = this.ready.get(space.browserKey);
        if (!b) return Promise.resolve();
        options.inputLog?.append({
          targetId: r.targetId,
          kind: r.method === "Input.dispatchKeyEvent" ? "key" : "mouse",
          type: String(r.params.type),
          ...(typeof r.params.x === "number" ? { x: r.params.x as number, y: r.params.y as number } : {}),
          ...(typeof r.params.key === "string" ? { key: r.params.key as string } : {}),
          sentAt: this.now(),
          synthesized: true,
        });
        return b.handle.mux.browserCall(r.method, r.params, r.sessionId);
      },
      onTransition: (space, event) => this.afterTransition(space, event),
    });
    this.trace = options.trace ?? createSdkTrace();
    this.stall = new StallWatcher({
      mode: options.stallMode ?? "off",
      ownership: (id) => this.store.get(id)?.ownership,
      dialogOpen: (targetId) => [...this.ready.values()].some((b) => !!b.dialogs.get(targetId)),
      permissionState: (targetId, name) => this.permissionState(targetId, name),
      onRecord: (r) => {
        if (r.action === "suppressed") {
          this.log(`stall (suppressed:cooldown): Space ${r.spaceId} — ${r.method} (${r.kind}) unanswered ${r.ms}ms, reason ${r.reason}`);
        } else if (r.action === "handoff") {
          this.log(`stall (on): Space ${r.spaceId} handed to the user — ${r.method} (${r.kind}) unanswered ${r.ms}ms, reason ${r.reason}`);
        } else {
          this.log(`stall (observe): Space ${r.spaceId} would be handed to the user — ${r.method} (${r.kind}) unanswered ${r.ms}ms, reason ${r.reason}`);
        }
        options.onStall?.(r);
      },
      handOff: async (r) => {
        await this.ownership.takeOver(r.spaceId, "system", {
          reason: r.reason as UserControlReason,
          stall: { kind: r.kind, method: r.method, ms: r.ms },
        });
      },
      // Same error a new command gets under user control (gate in interceptors: reason key as message); the SDK
      // rejects the waiting command now instead of at its 15 s limit, and drops Chrome's late reply.
      endPending: (clientId, spaceId) => {
        const c = this.clients.get(clientId);
        if (!c || c.closed) return;
        const reason = this.store.get(spaceId)?.reason ?? "manual_takeover";
        c.sink.cdpSendError(reason, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
      },
      now: () => this.now(),
      ...(options.stallTuning ?? {}),
    });
    if (this.trace.enabled) this.traceMethods();
    if (options.inputWatcher) this.ownership.attachInputWatcher(options.inputWatcher, { activityOnly: options.uiWiring === "external" });
  }

  // =================================================================== browsers

  /**
   * Starts tracking a profile's Chrome (user windows become user Spaces).
   * Called by the composer at daemon start; `createTaskSpace` calls it lazily.
   */
  attachBrowser(profileId: string): Promise<void> {
    return this.binding(profileId).then(() => undefined);
  }

  /** The profile's Chrome went away: its Spaces close. */
  /** Keeps automatic Space ids above `ids` (recovery: ids of Spaces from a previous run that will be restored). */
  reserveSpaceIds(ids: Iterable<number>): void {
    this.store.reserveIds(ids);
  }

  detachBrowser(profileId: string): void {
    const b = this.ready.get(profileId);
    this.bindings.delete(profileId);
    this.ready.delete(profileId);
    if (b) {
      b.tracker.stop();
      b.dialogs.dispose();
      b.interceptors.dispose();
      b.offToolbar?.();
    }
    for (const c of this.clients.values()) c.handles.delete(profileId);
    for (const s of this.store.records()) if (s.browserKey === profileId) this.removeSpace(s);
  }

  /** Result of the default-deny step of a profile (tests, diagnostics). */
  permissionReport(profileId: string): Promise<DefaultDenyReport> | undefined {
    return this.ready.get(profileId)?.permissions;
  }

  private binding(profileId: string): Promise<Binding> {
    let p = this.bindings.get(profileId);
    if (!p) {
      p = this.install(profileId);
      this.bindings.set(profileId, p);
      p.catch(() => this.bindings.delete(profileId));
    }
    return p;
  }

  private async install(key: string): Promise<Binding> {
    const handle = await this.opts.browsers.ensure(key);
    const ownHooks = this.ownership.trackerHooks();
    const hooks: TabTrackerHooks = {
      spaceAppeared: (space) => {
        ownHooks.spaceAppeared?.(space);
        void this.paint(space);
      },
      spaceGone: (space) => {
        ownHooks.spaceGone?.(space);
        this.focus.forgetSpace(space.id);
      },
      tabOpened: (space, tab) => {
        ownHooks.tabOpened?.(space, tab);
        if (this.opts.uiWiring !== "external") void this.opts.inputWatcher?.watch(space.id, tab.targetId).catch((e) => this.log("watch failed", e));
      },
      tabClosed: (space, targetId) => {
        ownHooks.tabClosed?.(space, targetId);
        this.forgetTab(targetId);
        if (space.ownership === "agent" && this.focus.target(space.id) === targetId && space.activeTargetId) {
          void this.focus.set(space.id, space.activeTargetId);
        }
      },
      navigated: (space, targetId, from, to) => ownHooks.navigated?.(space, targetId, from, to),
      realActivated: (space, targetId) => ownHooks.realActivated?.(space, targetId),
    };
    const tracker = new TabTracker({ browserKey: key, mux: handle.mux, store: this.store, bridge: handle.bridge, hooks, log: this.log, ...(this.opts.trackerStepStallMs !== undefined ? { stepStallMs: this.opts.trackerStepStallMs } : {}), ...(this.trace.enabled ? { timeStep: <T>(name: string, fn: () => Promise<T>) => this.trace.time("tracker", name, fn, { browser: key }) } : {}) });
    const dialogs = new DialogTracker(handle.mux, {
      // SDK parity: the agent's navigation leaves without the "leave site?" dialog;
      // under user control Chrome's own dialog stays.
      autoAcceptBeforeUnload: (targetId) => this.store.spaceRecordOfTarget(targetId)?.ownership === "agent",
      log: this.log,
    });
    const binding: Binding = { key, handle, tracker, dialogs, interceptors: undefined as unknown as SdkInterceptors };
    binding.interceptors = installSdkInterceptors(handle.mux, {
      browserKey: key,
      store: this.store,
      ownership: this.ownership,
      tracker,
      dialogs,
      activate: (space, targetId) => this.activate(space, targetId),
      createTab: (space, url, activate) => this.openTab(space, url, activate),
      trace: this.trace,
      stall: this.stall,
      isolateElementProbes: this.opts.isolateElementProbes !== false,
      ...(this.opts.keyboardPointer ? { keyboardPointer: this.opts.keyboardPointer } : {}),
      obstructionHints: this.opts.obstructionHints !== false,
      blocked: this.opts.blocked !== false,
      blockedFast: this.opts.blockedFast !== false,
      coverRelay: this.opts.coverRelay !== false,
      foreground: new ForegroundRescue({
        bridge: () => handle.bridge,
        spaceOfTarget: (t) => {
          const s = this.store.spaceRecordOfTarget(t);
          return s ? { id: s.id, ownership: s.ownership, name: s.name } : undefined;
        },
        titleOf: (t) => this.store.tab(t)?.title,
        ...(this.opts.hiddenTab ? { isUserTab: this.opts.hiddenTab } : {}),
        log: this.log,
      }),
    });
    if (handle.bridge && this.opts.uiWiring !== "external") binding.offToolbar = this.ownership.attachToolbar(handle.bridge, key);
    // Chrome's own defaults (ask) stay untouched unless the user opted in.
    if (this.opts.defaultDenyPermissions === true) {
      binding.permissions = applyDefaultDeny((m, p) => handle.mux.browserCall(m, p));
      void binding.permissions.then((r) => {
        if (r.failed.length) this.log(`default-deny: ${r.failed.map((f) => `${f.name} (${f.message})`).join(", ")}`);
      });
    }
    this.ready.set(key, binding);
    await tracker.start();
    traceMark("binding.ready", { browser: key });
    return binding;
  }

  // =================================================================== clients

  openClient(clientId: ClientId, sink: SdkClientSink, info: SdkClientInfo = {}): void {
    if (this.clients.has(clientId)) throw new Error(`client already open: ${clientId}`);
    this.clients.set(clientId, { id: clientId, sink, info, handles: new Map(), probes: new Map(), closed: false });
  }

  /**
   * App the current run of a client came from (`RunRequest.caller`), or none. Spaces the client creates while it is set
   * remember it for the host API (`HostSpace.caller`, menu bar). Daemon-internal: not an SDK method, scripts cannot reach it.
   */
  setClientCaller(clientId: ClientId, caller: string | undefined): void {
    const clean = typeof caller === "string" ? caller.trim().slice(0, 40) : "";
    if (clean) this.callers.set(clientId, clean);
    else this.callers.delete(clientId);
  }

  /** {@link setClientCaller} value recorded for a Space when it was created. */
  callerOf(spaceId: SpaceId): string | undefined {
    return this.store.get(spaceId) ? this.spaceCallers.get(spaceId) : undefined;
  }

  async closeClient(clientId: ClientId): Promise<void> {
    this.callers.delete(clientId);
    const c = this.clients.get(clientId);
    if (!c) return;
    c.closed = true;
    c.gone?.abort();
    this.clients.delete(clientId);
    this.stall.forgetClient(clientId);
    for (const [key, h] of c.handles) {
      this.ready.get(key)?.interceptors.forgetClient(clientId);
      await h.close().catch((e) => this.log(`close CDP client ${clientId}`, e));
    }
    c.handles.clear();
  }

  useTaskSpace(clientId: ClientId, id: number): void {
    const c = this.client(clientId);
    c.selected = id;
    (c.used ??= new Set()).add(id);
    for (const h of c.handles.values()) h.selectSpace(id);
    const space = this.store.record(id);
    // A new run using the Space consumes a pending resume.
    if (space && space.ownership === "agent" && space.resumePending) this.store.setResumePending(space, false);
  }

  // =================================================================== SDK API

  private restoreGate: ((clientId: ClientId) => Promise<void> | undefined) | undefined;

  /** Recovery: Space lookups of other clients wait for a running restore. `undefined` removes the gate. */
  setRestoreGate(gate: ((clientId: ClientId) => Promise<void> | undefined) | undefined): void {
    this.restoreGate = gate;
  }

  private async afterRestore(clientId: ClientId): Promise<void> {
    const wait = this.restoreGate?.(clientId);
    if (!wait) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([wait.catch(() => undefined), new Promise<void>((r) => (timer = setTimeout(r, RESTORE_GATE_MAX_MS)))]);
    clearTimeout(timer);
  }

  async listTaskSpaces(clientId: ClientId): Promise<ListTaskSpacesResult> {
    this.client(clientId);
    await this.afterRestore(clientId);
    // Do not wait on tracker.idle(): agent Spaces are already in the store when
    // createTaskSpace returns. Waiting serialized parallel taskSpace() startups
    // on every other window's classify. A user window
    // that just opened may appear one event-loop turn later — acceptable for listing.
    const profiles = await this.profileList().catch(() => [] as SdkProfileInfo[]);
    return {
      taskSpaces: this.store.records().map((s) => {
        const profile = profiles.find((p) => p.id === s.profileId);
        const titles = this.store
          .tabsOf(s)
          .slice()
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((t) => t.title);
        return {
          id: s.id,
          taskId: s.name,
          name: s.name,
          createdBy: s.createdBy,
          ownership: s.ownership,
          profileId: s.profileId,
          ...(profile ? { profileName: profile.name } : {}),
          recentTabTitles: titles,
        };
      }),
    };
  }

  private rememberCaller(clientId: ClientId, spaceId: SpaceId): void {
    const caller = this.callers.get(clientId);
    if (!caller) return;
    if (this.spaceCallers.size > 256) for (const id of [...this.spaceCallers.keys()]) if (!this.store.get(id)) this.spaceCallers.delete(id);
    this.spaceCallers.set(spaceId, caller);
  }

  async createTaskSpace(clientId: ClientId, name: string, profileId?: string): Promise<TaskSpaceRef | SdkErrorResult> {
    this.client(clientId);
    await this.afterRestore(clientId);
    return this.newSpace(clientId, name, profileId, undefined);
  }

  /**
   * Daemon-internal (recovery; not an SDK method, scripts cannot reach it): like `createTaskSpace`, but
   * the Space gets `preferId` when that id is free at the moment the Space is recorded, otherwise the next automatic
   * id (the returned ref says which). An invalid `preferId` (not a positive safe integer) is `BTWIN_INVALID_ARGUMENT`,
   * before any window is made.
   */
  async createTaskSpaceWithId(clientId: ClientId, name: string, profileId: string | undefined, preferId: number): Promise<TaskSpaceRef | SdkErrorResult> {
    this.client(clientId);
    if (!isValidSpaceId(preferId)) return sdkError("BTWIN_INVALID_ARGUMENT", `invalid Space id: ${String(preferId)}`);
    return this.newSpace(clientId, name, profileId, preferId);
  }

  private async newSpace(clientId: ClientId, name: string, profileId: string | undefined, preferId: number | undefined): Promise<TaskSpaceRef | SdkErrorResult> {
    this.client(clientId);
    if (typeof name !== "string" || !name) return sdkError("BTWIN_INVALID_ARGUMENT", "btwinRuntime.createTaskSpace(name, profileId?) expects name to be a non-empty string.");
    const profiles = await this.profileList().catch(() => [] as SdkProfileInfo[]);
    const profile =
      profileId === undefined || profileId === "" || profileId === "default" ? profiles.find((p) => p.isDefault) : profiles.find((p) => p.id === profileId);
    if (!profile) return sdkError("BTWIN_PROFILE_NOT_FOUND", SdkMessages.profileNotFound());
    let b: Binding;
    try {
      b = await this.binding(profile.id);
    } catch (error) {
      this.log(`browser for ${profile.id} unavailable`, error);
      return sdkError("BTWIN_BROWSER_UNAVAILABLE", SdkMessages.noBrowser());
    }
    try {
      const { space, targetId, placed } = await b.tracker.creating(async () => {
        const index = this.store.records().filter((s) => s.browserKey === b.key && s.createdBy === "agent").length;
        const params: Record<string, unknown> = { url: "about:blank", newWindow: true, background: true };
        const want = this.opts.windowLayout !== false && b.workArea ? this.cascadeFor(b.workArea, index) : undefined;
        if (want) Object.assign(params, want);
        const { targetId } = (await b.handle.mux.browserCall("Target.createTarget", params)) as { targetId: string };
        // The extension reports this tab's created/activated like any tab action: it is the agent's,
        // also when the report arrives late under load.
        this.ownership.expectAgentTabAction({ targetId });
        this.ownership.agentCreatedTab(targetId, { firstActivation: true });
        const win = (await b.handle.mux.browserCall("Browser.getWindowForTarget", { targetId })) as { windowId: number; bounds?: Rect & { windowState?: string } };
        const space = this.store.create({
          name,
          createdBy: "agent",
          profileId: profile.id,
          browserKey: b.key,
          windowId: win.windowId,
          ...(preferId !== undefined && this.store.canUseId(preferId) ? { id: preferId } : {}),
        });
        this.ownership.expectAgentTabAction({ targetId, spaceId: space.id });
        this.rememberCaller(clientId, space.id);
        await b.tracker.adopt(space, targetId, { url: "about:blank", title: "" }, win.windowId);
        space.activeTargetId = targetId;
        space.realActiveTargetId = targetId;
        return { space, targetId, placed: want ? undefined : { index, bounds: win.bounds } };
      });
      if (placed && this.opts.windowLayout !== false) await this.placeFirstWindow(b, space, targetId, placed.index, placed.bounds);
      void this.focus.set(space.id, targetId);
      void this.paint(space);
      this.store.emitTabs(space);
      if (this.freshSpaces.size > 64) this.freshSpaces.clear();
      this.freshSpaces.set(space.id, { at: this.now(), targetId });
      return { id: space.id, taskId: space.name, name: space.name };
    } catch (error) {
      this.log("createTaskSpace failed", error);
      return sdkError("BTWIN_BROWSER_UNAVAILABLE", SdkMessages.noBrowser());
    }
  }

  async claimTaskSpace(clientId: ClientId, id: number, name?: string): Promise<TaskSpaceRef | SdkErrorResult> {
    this.client(clientId);
    await this.afterRestore(clientId);
    const space = this.store.record(id);
    if (!space) return sdkError("BTWIN_TASK_SPACE_NOT_FOUND", SdkMessages.claimNotFound(id));
    // A space the user has control of is not taken from them at once: the same quiet-period rule as
    // takeOverTaskSpace applies, and active input is never overridden.
    if (space.ownership === "agentDelegatedToUser" && (await this.ownership.agentTakeOver(space)) === "user-active") {
      return { ...sdkError("BTWIN_TASK_SPACE_USER_IN_CONTROL", "manual_takeover"), detail: USER_STILL_ACTIVE, spaceId: space.id } as SdkErrorResult;
    }
    if (name !== undefined && name !== "") space.name = name;
    this.ownership.claim(space);
    return { id: space.id, taskId: space.name, name: space.name };
  }

  async closeTaskSpace(clientId: ClientId): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    const b = this.ready.get(space.browserKey);
    const targets = [...space.targetIds];
    this.removeSpace(space);
    if (b) {
      await Promise.all(targets.map((targetId) => b.handle.mux.browserCall("Target.closeTarget", { targetId }).catch(() => undefined)));
    }
    return SdkMessages.closed(space.id);
  }

  async completeTaskSpace(clientId: ClientId): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    this.ownership.complete(space);
    return SdkMessages.completed(space.id);
  }

  async handOffTaskSpace(clientId: ClientId, message?: string): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, false);
    if ("error" in space) return space;
    // What the person should do: the agent's words, shown as BrowserTwin UI text (never as markup).
    const text = handOffText(message);
    const url = space.activeTargetId ? this.store.tab(space.activeTargetId)?.url : undefined;
    if (space.ownership === "agent") space.handOff = { message: text, ...(url ? { url } : {}), at: Date.now() };
    this.ownership.handOff(space);
    return SdkMessages.handedOff(space.id);
  }

  async takeOverTaskSpace(clientId: ClientId): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, false);
    if ("error" in space) return space;
    if ((await this.ownership.agentTakeOver(space)) === "user-active") {
      return { ...sdkError("BTWIN_TASK_SPACE_USER_IN_CONTROL", "manual_takeover"), detail: USER_STILL_ACTIVE, spaceId: space.id } as SdkErrorResult;
    }
    return SdkMessages.takenOver(space.id);
  }

  async setAgentTaskState(clientId: ClientId, state: string): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, true, true);
    if ("error" in space) return space;
    this.store.setStateText(space, String(state));
    void this.paint(space);
    return SdkMessages.stateUpdated(space.id);
  }

  async listProfiles(clientId: ClientId): Promise<ListProfilesResult> {
    this.client(clientId);
    return { profiles: await this.profileList().catch(() => []) };
  }

  async createTab(clientId: ClientId, url: string): Promise<CreateTabResult | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    const refused = this.opts.openRefusal?.(url);
    if (refused) return sdkError("BTWIN_OPERATION_FAILED", refused);
    try {
      return { targetId: await this.openTab(space, url, true) };
    } catch (error) {
      this.log("createTab failed", error);
      return sdkError("BTWIN_OPERATION_FAILED", `Failed to create tab: ${String((error as Error)?.message ?? error)}`);
    }
  }

  async listTabs(clientId: ClientId): Promise<ListTabsResult | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    const b = this.ready.get(space.browserKey);
    if (b) {
      // Do not wait on tracker.idle() / the global event chain: that serialized
      // every Space's window classify under parallel load.
      // Do wait (bounded) for popups this Space's pages just opened: they are classified on the opener's Space chain;
      // without the extension nothing else adopts them, and the SDK drops a discovered popup that listTabs does not
      // list (page-model #handleBrowserEvent). Only popups, not the whole chain (that broke the SDK's close-confirm
      // polling), and never other Spaces.
      await this.trace.time("listTabs", "popups", () => Promise.race([b.tracker.popupsSettled(space), new Promise<void>((r) => setTimeout(r, LIST_TABS_SPACE_WAIT_MS).unref?.())]));
      // Bounded: an extension or CDP reply that never comes must not hold the SDK's listTabs (and its close-confirm).
      const created = this.freshSpaces.get(space.id);
      const fresh = created !== undefined && this.now() - created.at < FRESH_SPACE_LIST_MS && space.targetIds.length === 1 && space.targetIds[0] === created.targetId;
      if (created && !fresh) this.freshSpaces.delete(space.id);
      await this.trace.time("listTabs", "refresh", () =>
        Promise.race([
          Promise.all([fresh ? Promise.resolve() : this.trace.time("listTabs", "refreshOrder", () => b.tracker.refreshOrder(space)), this.trace.time("listTabs", "refreshInfo", () => b.tracker.refreshInfo(space))]),
          new Promise<void>((r) => setTimeout(r, LIST_TABS_REFRESH_MAX_MS).unref?.()),
        ]),
      );
      await this.trace.time("listTabs", "freshUrls", () => b.tracker.waitForFreshUrls(space, 750, 3000, this.now));
    }
    // A tab Chrome already reported destroyed is not listed even while its queued removal waits (SDK close-confirm).
    // `hiddenTab`: Tabs the person opened are not the agent's either.
    const hidden = this.opts.hiddenTab;
    const live = this.store.tabsOf(space).filter((t) => !b?.tracker.isGone(t.targetId) && (!hidden || !hidden(space.id, t.targetId)));
    if (live.length && (!space.activeTargetId || !live.some((t) => t.targetId === space.activeTargetId))) {
      space.activeTargetId = live[live.length - 1]!.targetId;
    }
    const tabs = live.map((t, index) => ({ index, targetId: t.targetId, url: t.url, title: t.title, active: t.targetId === space.activeTargetId }));
    if (this.trace.enabled) this.trace.write({ kind: "tabs", name: "listTabs", client: clientId, tabs: tabs.map((t) => ({ id: t.targetId.slice(0, 6), url: t.url, active: t.active })) });
    return { tabs };
  }

  async snapshot(clientId: ClientId, options: SnapshotOptions = {}): Promise<SnapshotResult> {
    const space = this.scoped(clientId, true, options?.maxResultLength === 1);
    if ("error" in space) throw sdkCodedError(space.error_code, space.error);
    const hidden = this.opts.hiddenTab;
    if (hidden && space.activeTargetId && hidden(space.id, space.activeTargetId)) {
      // Never snapshot a tab the person opened; fall back to the agent's last tab.
      const agentTabs = space.targetIds.filter((t) => !hidden(space.id, t));
      if (agentTabs.length) space.activeTargetId = agentTabs[agentTabs.length - 1];
    }
    const targetId = space.activeTargetId;
    if (!targetId || !this.store.tab(targetId)) throw sdkCodedError("BTWIN_WEB_CONTENTS_UNAVAILABLE", "No active tab in the task space");
    const refusedRead = this.opts.readRefusal?.(targetId);
    if (refusedRead) throw sdkCodedError("BTWIN_SNAPSHOT_FAILED", refusedRead);
    const engine = this.opts.snapshotEngine;
    if (!engine) throw sdkCodedError("BTWIN_SNAPSHOT_FAILED", "Snapshot engine unavailable");
    const b = this.ready.get(space.browserKey);
    if (!b) throw sdkCodedError("BTWIN_BROWSER_UNAVAILABLE", SdkMessages.noBrowser());
    const abort = new AbortController();
    const offControl = this.store.events.on("control", (e) => {
      if (e.spaceId === space.id && e.to !== "agent") abort.abort(new Error("ownership changed"));
    });
    let restore: () => Promise<void> = async () => {};
    try {
      // Inside the try: a failing hide must still remove the control listener and end as an SDK error.
      if (this.opts.hideForCapture) restore = await this.opts.hideForCapture(targetId);
      const session = await this.sessions.get(targetId);
      let frames = this.frames.get(targetId);
      if (!frames) {
        frames = new FrameSessions(session);
        this.frames.set(targetId, frames);
      }
      await frames.start();
      return await engine.capture(
        {
          cdp: (method, params, sessionId) => b.handle.mux.browserCall(method, params, sessionId ?? session.sessionId),
          pageSessionId: session.sessionId,
          frameSessions: frames.map,
          targetId,
          signal: abort.signal,
        },
        options ?? {},
      );
    } catch (error) {
      if ((error as { error_code?: string })?.error_code) throw error;
      throw sdkCodedError("BTWIN_SNAPSHOT_FAILED", String((error as Error)?.message ?? error));
    } finally {
      await restore().catch(() => {});
      offControl();
    }
  }

  /** See `SdkHostService.controlNote` (protocol). */
  controlNote(spaceId: number): string | undefined {
    try {
      return this.opts.controlNote?.(spaceId);
    } catch {
      return undefined;
    }
  }

  /** See `SdkHostService.actionHint` (protocol). The newest hint across this host's browsers. */
  /** See {@link SdkHostService.channel}. */
  async channel(clientId: ClientId, request: ChannelRequest): Promise<unknown> {
    const c = this.client(clientId);
    const me = c.selected !== undefined ? `space:${c.selected}` : "agent";
    if (request.op === "send") {
      if (!validAddress(request.to)) throw new TypeError(`channel.send: "to" must be "user", "agent" or "space:<id>"`);
      if (typeof request.body !== "string" || !request.body.trim()) throw new TypeError("channel.send: the message must be non-empty text");
      // origin is ours to set: a script never writes as the person
      const origin = request.page === true ? "page" : request.to === "user" ? "agent" : "space";
      const m = this.channelHub.post({ from: me, to: request.to, origin, body: request.body, ...(c.selected !== undefined ? { spaceId: c.selected } : {}) });
      return { id: m.id };
    }
    if (request.from !== undefined && !validAddress(request.from)) throw new TypeError(`channel.receive: "from" must be "user", "agent" or "space:<id>"`);
    const timeoutMs = Math.max(0, Math.min(Number(request.timeoutMs) || 0, RECEIVE_MAX_MS));
    const to = c.selected !== undefined ? ["agent", `space:${c.selected}`] : ["agent"];
    return (await this.channelHub.receive(to, { ...(request.from !== undefined ? { from: request.from } : {}), timeoutMs, signal: (c.gone ??= new AbortController()).signal })) ?? null;
  }

  /** See {@link SdkHostService.takeBarMessages}. */
  takeBarMessages(clientId: ClientId): { body: string; spaceId?: number }[] {
    const c = this.clients.get(clientId);
    if (!c) return [];
    const spaces = new Set(c.used);
    if (c.selected !== undefined) spaces.add(c.selected);
    c.used = undefined;
    return this.channelHub.takeBarMessages(spaces).map((m) => ({ body: m.body, ...(m.spaceId !== undefined ? { spaceId: m.spaceId } : {}) }));
  }

  actionHint(clientId: ClientId): { text: string; at: number } | undefined {
    let best: { text: string; at: number } | undefined;
    for (const b of this.ready.values()) {
      const h = b.interceptors.actionHint(clientId);
      if (h && (!best || h.at > best.at)) best = h;
    }
    return best;
  }

  /**
   * See `SdkHostService.pageProbe` (protocol). Only the fixed probes of `page-probes.ts` run (no code from the script:
   * this internal session does not pass the CDP guard). Internal tab session: no SDK command, no ref change, no stall
   * watch.
   */
  async pageProbe(clientId: ClientId, targetId: string, probe: string, args?: unknown): Promise<unknown> {
    // `quiet` (smart settle): numbers only, run by the daemon's settler (DOM watch + network), no page code.
    const quiet = probe === "quiet" ? settleArgs(args) : undefined;
    if (quiet && "error" in quiet) throw new Error(quiet.error);
    const source = quiet ? undefined : pageProbeSource(probe, args);
    if (!quiet && !source) throw new Error(`unknown probe ${JSON.stringify(String(probe).slice(0, 40))}`);
    const space = this.scoped(clientId, true);
    if ("error" in space) throw sdkCodedError(space.error_code, space.error);
    const tab = this.store.tab(targetId);
    if (!tab || tab.spaceId !== space.id) throw new Error("the page is not in the selected task space");
    const refused = this.opts.pageProbeRefusal?.(targetId);
    if (refused) throw new Error(refused);
    if (quiet) return this.settler ? this.settler.wait(targetId, quiet) : { settled: false, reason: "error", waitedMs: 0 };
    // The state probe runs before every reported action: start the settle watch then, so the action's requests are seen.
    if (probe === "state" && this.settler) {
      const [state] = await Promise.all([this.sessions.evaluateIsolated(targetId, source!), this.settler.watch(targetId)]);
      this.notePageState(targetId, probe, state);
      return state;
    }
    const value = await this.sessions.evaluateIsolated(targetId, source!);
    this.notePageState(targetId, probe, value);
    // The `layers` answer also lists the windows and tabs this page opened that are still open (read only).
    if (probe === "layers" && value && typeof value === "object") return { ...(value as object), windows: this.openedBy(targetId) };
    return value;
  }

  /** Tabs of the same space opened by `targetId` (window.open, target=_blank), still open: URL, title, own window or not. */
  openedBy(targetId: string): Array<{ url: string; title: string; newWindow: boolean }> {
    const tab = this.store.tab(targetId);
    const space = tab ? this.store.record(tab.spaceId) : undefined;
    if (!tab || !space) return [];
    return this.store
      .tabsOf(space)
      .filter((t) => t.openerId === targetId && t.targetId !== targetId)
      .slice(0, 10)
      .map((t) => ({ url: t.url.slice(0, 300), title: t.title.slice(0, 80), newWindow: t.windowId !== tab.windowId }));
  }

  private notePageState(targetId: string, probe: string, value: unknown): void {
    if (probe !== "state" || !this.opts.onPageState) return;
    try {
      this.opts.onPageState(targetId, value);
    } catch (e) {
      this.log("onPageState failed", e);
    }
  }

  async animationHighlightMouseToPosition(clientId: ClientId, x: number, y: number): Promise<string | SdkErrorResult> {
    const space = this.scoped(clientId, true);
    if ("error" in space) return space;
    if (this.opts.overlay && space.activeTargetId) {
      await this.opts.overlay.moveCursor(space.activeTargetId, x, y).catch((e) => this.log("moveCursor failed", e));
    }
    return SdkMessages.highlightShown(space.id);
  }

  sendCDPMessage(clientId: ClientId, message: string): void {
    const c = this.client(clientId);
    const fail = (msg: string, code: string): void => {
      setImmediate(() => {
        if (!c.closed) c.sink.cdpSendError(msg, code);
      });
    };
    if (typeof message !== "string") return fail("btwinRuntime.sendCDPMessage(message) expects message to be a string.", "BTWIN_INVALID_ARGUMENT");
    const space = this.scoped(clientId, true);
    if ("error" in space) return fail(space.error, space.error_code);
    const b = this.ready.get(space.browserKey);
    if (!b) return fail(SdkMessages.noBrowser(), "BTWIN_CDP_CHANNEL_UNAVAILABLE");
    let h = c.handles.get(b.key);
    if (!h) {
      h = b.handle.mux.openClient(
        clientId,
        {
          message: (payload) => {
            if (this.trace.enabled) this.traceReply(c, payload);
            this.stall.replied(c.id, payload);
            if (!c.closed) c.sink.cdpMessage(payload);
          },
          sendError: (m, code) => {
            if (!c.closed) c.sink.cdpSendError(m, code);
          },
        },
        { kind: "sdk", label: c.info.pid ? `pid ${c.info.pid}` : clientId },
      );
      h.selectSpace(c.selected);
      c.handles.set(b.key, h);
    }
    if (this.trace.enabled) this.traceSend(c, message);
    h.send(message);
  }

  async getBrowserVersion(clientId: ClientId): Promise<BrowserVersionResult> {
    this.client(clientId);
    let updateAvailable = false;
    try {
      updateAvailable = !!(await this.opts.updateAvailable?.());
    } catch {
      updateAvailable = false;
    }
    return { currentVersion: this.opts.productVersion ?? "0.0.0", updateAvailable };
  }

  // =================================================================== helpers for other modules

  /** Waiters of a Space. */
  waiters(spaceId: SpaceId): number {
    const now = this.now();
    let n = 0;
    for (const c of this.clients.values()) {
      const at = c.probes.get(spaceId);
      if (at !== undefined && now - at <= WAITER_WINDOW_MS) n++;
    }
    return n;
  }

  /** `permissions.query({name}).state` of a tab, read in its isolated world (stall check), at most 1 s. */
  private async permissionState(targetId: string, name: string): Promise<string | undefined> {
    if (!this.store.tab(targetId)) return undefined;
    const read = this.sessions
      .evaluateIsolated(targetId, `navigator.permissions.query({ name: ${JSON.stringify(name)} }).then((s) => s.state, () => undefined)`, { awaitPromise: true })
      .then((v) => (typeof v === "string" ? v : undefined));
    return Promise.race([read, new Promise<undefined>((r) => setTimeout(() => r(undefined), 1000).unref?.())]);
  }

  /** Waits until every browser's target events are processed (tests). */
  async settle(): Promise<void> {
    await Promise.all([...this.ready.values()].map((b) => b.tracker.idle()));
  }

  /** Releases everything. */
  async dispose(): Promise<void> {
    this.channelHub.dispose();
    for (const id of [...this.clients.keys()]) await this.closeClient(id);
    for (const key of [...this.ready.keys()]) this.detachBrowser(key);
    this.stall.dispose();
    this.ownership.dispose();
    await this.sessions.dispose();
  }

  // =================================================================== internals

  /** Trace: remembers when a client CDP command was handed to the mux (id → method, time). */
  private traceSend(c: ClientRecord, message: string): void {
    try {
      const m = JSON.parse(message) as { id?: number; method?: string; sessionId?: string; params?: { type?: string } };
      if (typeof m.id !== "number") return;
      c.inflight ??= new Map();
      c.inflight.set(m.id, { method: String(m.method), at: performance.now(), ...(m.params?.type ? { type: String(m.params.type) } : {}) });
    } catch {
      /* not JSON: the mux reports it */
    }
  }

  /** Trace: records the reply time of a client CDP command. */
  private traceReply(c: ClientRecord, payload: string): void {
    const id = /^\{"id":(\d+)/.exec(payload)?.[1];
    if (!id) return;
    const sent = c.inflight?.get(Number(id));
    if (!sent) return;
    c.inflight!.delete(Number(id));
    this.trace.write({ kind: "cdp", name: sent.method, ...(sent.type ? { type: sent.type } : {}), client: c.id, ms: Math.round(performance.now() - sent.at), phase: "reply", error: payload.includes('"error":{') || undefined });
  }

  /** Wraps the async SDK methods with the timing trace. */
  private traceMethods(): void {
    const names = ["listTaskSpaces", "createTaskSpace", "claimTaskSpace", "closeTaskSpace", "completeTaskSpace", "handOffTaskSpace", "takeOverTaskSpace", "setAgentTaskState", "createTab", "listTabs", "snapshot", "animationHighlightMouseToPosition"] as const;
    const self = this as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    for (const name of names) {
      const orig = self[name].bind(this);
      self[name] = (clientId: unknown, ...rest: unknown[]) => this.trace.time("sdk", name, () => orig(clientId, ...rest), { client: clientId });
    }
  }

  private client(clientId: ClientId): ClientRecord {
    const c = this.clients.get(clientId);
    if (!c) throw sdkCodedError("BTWIN_TASK_HOST_DISCONNECTED", `Unknown client ${clientId}`);
    return c;
  }

  private scoped(clientId: ClientId, gated: boolean, probe = false): SpaceRecord | SdkErrorResult {
    const c = this.client(clientId);
    if (c.selected === undefined) return sdkError("BTWIN_TASK_SPACE_NOT_SELECTED", SdkMessages.notSelected());
    const space = this.store.record(c.selected);
    if (!space) return sdkError("BTWIN_TASK_SPACE_NOT_FOUND", SdkMessages.doesNotExist(c.selected));
    if (gated) {
      const reason = this.ownership.blockedReason(space);
      if (reason) {
        if (probe) c.probes.set(space.id, this.now());
        return sdkError("BTWIN_TASK_SPACE_USER_IN_CONTROL", reason);
      }
    }
    return space;
  }

  private profileList(): Promise<SdkProfileInfo[]> {
    return this.opts.profiles.list();
  }

  /** Logical activation; real activation through the extension; focus emulation follows. */
  private async activate(space: SpaceRecord, targetId: string): Promise<void> {
    space.activeTargetId = targetId;
    const b = this.ready.get(space.browserKey);
    if (b?.handle.bridge?.available() && space.realActiveTargetId !== targetId && !this.userTabInFront(space)) {
      // While the extension works the Space's activations are the agent's; the grace counts from when it finished
      // (Windows: the `activated` report can come well after the request).
      const end = this.ownership.beginAgentTabAction(space.id, targetId);
      try {
        await b.handle.bridge.activateTab(targetId);
        space.realActiveTargetId = targetId;
      } catch (error) {
        this.log(`activateTab(${targetId}) failed`, error);
      } finally {
        end();
      }
    }
    if (space.ownership === "agent") await this.focus.set(space.id, targetId);
    this.store.emitTabs(space);
  }

  /**
   * Opens a tab in a Space window:
   * 1. extension `chrome.tabs.create({windowId, url, active})`;
   * 2. without it, `window.open(url,'_blank','noopener,noreferrer')` with a user
   *    gesture in a daemon isolated world of a tab of that window (D-TAB run:
   *    lands in the same window, becomes its active tab, no OS focus change);
   * 3. otherwise a new background window attributed to the Space.
   * `Target.createTarget` without `newWindow` is not used: Chrome 157 put the tab
   * into an unrelated window and ignores a `windowId` parameter (D-TAB run).
   */
  /** `hiddenTab`: The person is looking at a tab they opened — the agent must not bring its own tab to the front (R4). */
  private userTabInFront(space: SpaceRecord): boolean {
    const hidden = this.opts.hiddenTab;
    return !!hidden && !!space.realActiveTargetId && hidden(space.id, space.realActiveTargetId);
  }

  private async openTab(space: SpaceRecord, url: string, activate: boolean): Promise<string> {
    const b = this.ready.get(space.browserKey);
    if (!b) throw new Error("browser unavailable");
    // With a user tab in front the new agent tab opens in the background (it is still the agent's active tab).
    const front = activate && !this.userTabInFront(space);
    this.ownership.expectAgentTabAction({ spaceId: space.id });
    let targetId: string | undefined;
    if (b.handle.bridge?.available()) {
      const end = this.ownership.beginAgentTabAction(space.id);
      try {
        targetId = await b.handle.bridge.createTab(space.windowId, url, front);
        this.ownership.agentCreatedTab(targetId, { firstActivation: front });
      } finally {
        end();
      }
      if (targetId) this.ownership.expectAgentTabAction({ targetId, spaceId: space.id });
    } else if (WINDOW_OPEN_SCHEMES.test(url)) {
      targetId = await this.openViaWindowOpen(b, space, url).catch((error) => {
        this.log("window.open path failed; using a new window", error);
        return undefined;
      });
    }
    let windowId: number | undefined;
    if (!targetId) {
      ({ targetId } = (await b.tracker.creating(() => b.handle.mux.browserCall("Target.createTarget", { url, newWindow: true, background: true }))) as { targetId: string });
      this.ownership.agentCreatedTab(targetId, { firstActivation: true });
      windowId = ((await b.handle.mux.browserCall("Browser.getWindowForTarget", { targetId })) as { windowId: number }).windowId;
      this.store.addWindow(space, windowId);
    }
    const tab = await b.tracker.adopt(space, targetId, undefined, windowId);
    if (!tab) throw new Error(`tab ${targetId} closed while opening`);
    if (activate || !space.activeTargetId) {
      space.activeTargetId = targetId;
      if (front || !activate) space.realActiveTargetId = targetId;
      if (space.ownership === "agent") void this.focus.set(space.id, targetId);
    }
    this.store.emitTabs(space);
    return targetId;
  }

  private async openViaWindowOpen(b: Binding, space: SpaceRecord, url: string): Promise<string> {
    const source = [space.realActiveTargetId, space.activeTargetId, ...space.targetIds].find(
      (t): t is string => !!t && this.store.tab(t)?.windowId === space.windowId,
    );
    if (!source) throw new Error("no tab in the Space window");
    const before = new Set(space.targetIds);
    const appeared = b.tracker.waitForTab((t: TabRecord) => t.spaceId === space.id && !before.has(t.targetId), this.opts.windowOpenTimeoutMs ?? 3000);
    await this.sessions.evaluateIsolated(source, `void window.open(${JSON.stringify(url)}, "_blank", "noopener,noreferrer")`, { userGesture: true });
    const tab = await appeared;
    if (!tab) throw new Error("window.open did not create a tab");
    return tab.targetId;
  }

  /** Bounds for the `index`-th new Space window: the configured size, else a desktop-layout size for the work area. */
  private cascadeFor(workArea: Rect, index: number): Rect {
    if (this.opts.windowSize) return cascadeBounds(workArea, index, this.opts.windowSize, { size: this.opts.windowSize });
    const plan = desktopWindowPlan(workArea);
    return cascadeBounds(workArea, index, plan.size, { size: plan.size, slots: plan.slots });
  }

  /** First window of a browser: learn the work area, then move the window into the cascade. */
  private async placeFirstWindow(b: Binding, space: SpaceRecord, targetId: string, index: number, bounds?: Rect & { windowState?: string }): Promise<void> {
    try {
      if (!b.workArea) b.workArea = parseWorkArea(await this.sessions.evaluateIsolated(targetId, WORK_AREA_EXPRESSION));
      if (!b.workArea || !bounds || (bounds.windowState && bounds.windowState !== "normal")) return;
      const next = this.cascadeFor(b.workArea, index);
      await b.handle.mux.browserCall("Browser.setWindowBounds", { windowId: space.windowId, bounds: next });
    } catch (error) {
      this.log("window placement skipped", error);
    }
  }

  private afterTransition(space: SpaceRecord, event: ControlEvent): void {
    if (event.to === "agent" && event.from === "agentDelegatedToUser") this.stall.noteReturned(space.id);
    void this.focus.set(space.id, event.to === "agent" ? space.activeTargetId : undefined);
    void this.paint(space);
  }

  /** Overlay border + badge for a Space. */
  private async paint(space: SpaceRecord): Promise<void> {
    if (this.opts.uiWiring === "external") return;
    const state = space.createdBy === "user" && space.ownership === "user" ? "idle" : overlayStateFor(space.ownership);
    await this.opts.overlay?.setSpaceState(space.id, state, space.stateText).catch((e) => this.log("overlay failed", e));
    const bridge = this.ready.get(space.browserKey)?.handle.bridge;
    if (bridge?.available() && (this.opts.badges ?? true)) {
      const badge = badgeOf(space.ownership, this.opts.lang);
      await bridge.setBadge(space.windowId, badge.text, badge.color).catch((e) => this.log("badge failed", e));
      if (bridge.setTitle) await bridge.setTitle(space.windowId, space.stateText).catch((e) => this.log("title failed", e));
    }
  }

  private forgetTab(targetId: string): void {
    this.settler?.forget(targetId);
    this.sessions.drop(targetId);
    this.frames.delete(targetId);
    this.focus.forgetTarget(targetId);
    if (this.opts.uiWiring !== "external") {
      this.opts.inputWatcher?.unwatch(targetId);
      this.opts.overlay?.forget(targetId);
    }
    for (const b of this.ready.values()) b.dialogs.forget(targetId);
  }

  private removeSpace(space: SpaceRecord): void {
    const targets = [...space.targetIds];
    this.store.remove(space.id);
    this.ownership.forget(space.id);
    this.focus.forgetSpace(space.id);
    for (const t of targets) this.forgetTab(t);
  }
}
