/**
 * OwnershipController — the control state machine and the I5
 * {@link SpaceControl} implementation.
 *
 * States: `agent` / `agentDelegatedToUser(reason)` / `user` (after complete,
 * and user windows). Transitions:
 *
 * | #   | trigger                                   | source          | to                    |
 * |-----|-------------------------------------------|-----------------|-----------------------|
 * | T1a | app `ownership.takeOver`                  | `app`           | delegated(manual)     |
 * | T1b | extension toolbar / shortcut              | `window-button` | delegated(manual)     |
 * | T1c | direct input in the window                | `window-input`  | delegated(manual)     |
 * | T1d | input from the app's live view            | `viewer-input`  | delegated(manual)     |
 * | T2  | `runtime.handOffTaskSpace()`              | `agent`         | delegated(manual)     |
 * | T3a | app `ownership.giveBack`                  | `app`           | agent (by user)       |
 * | T3b | extension toolbar / shortcut              | `window-button` | agent (by user)       |
 * | T4a | `runtime.takeOverTaskSpace()` (2 s quiet) | `agent`         | agent (by agent)      |
 * | T5  | `runtime.completeTaskSpace()`             | `agent`         | user                  |
 * | T6  | stall watcher (`WWT_STALL_HANDOFF=on`)    | `system`        | delegated(reason key) |
 * | —   | `runtime.claimTaskSpace()`                | `agent`         | agent                 |
 *
 * Take-over moment: the state flips synchronously first (the
 * gate closes before anything else runs), commands already in Chrome are left
 * alone, unmatched `mousePressed`/`keyDown` get one release each, and the cut
 * command is reported as `interrupted`.
 *
 * @module
 */

import { TAKEOVER_MAX_WAIT_MS, TAKEOVER_QUIET_MS, USER_CONTROL_REASONS } from "@wwt/protocol";
import type {
  AgentInputLog,
  ControlEvent,
  ControlSource,
  ExtensionBridge,
  InputWatcher,
  InterruptedCommand,
  SpaceControl,
  SpaceId,
  SpaceOwnership,
  StallDiagnostic,
  ToolbarActionEvent,
  Unsubscribe,
  UserControlReason,
  UserInputEvent,
  UserTabActionEvent,
} from "@wwt/protocol";

import type { SpaceRecord, SpaceStore } from "../spaces/store.js";
import type { TabTrackerHooks } from "../spaces/tab-tracker.js";
import { ChangeTracker } from "./changes.js";
import { AgentInputState } from "./input-state.js";
import type { ReleaseCommand } from "./input-state.js";

/** How long a tab action the agent itself caused is not taken as user input. */
export const AGENT_TAB_ACTION_GRACE_MS = 1500;

/** Options. */
export interface OwnershipControllerOptions {
  store: SpaceStore;
  /** Script processes that probed control of a Space recently. */
  waiters: (spaceId: SpaceId) => number;
  /** Sends release commands outside the gate (the Space's mux `browserCall`). */
  sendRelease?: (space: SpaceRecord, command: ReleaseCommand) => Promise<unknown>;
  /** AgentInputLog of the humanizer, for in-flight detection. */
  inputLog?: AgentInputLog;
  /** Called after every transition (focus emulation, overlay, badge). Must not throw. */
  onTransition?: (space: SpaceRecord, event: ControlEvent) => void;
  /** T4a quiet period (default {@link TAKEOVER_QUIET_MS}). */
  quietMs?: number;
  /** T4a upper bound (default {@link TAKEOVER_MAX_WAIT_MS}). */
  maxWaitMs?: number;
  now?: () => number;
  log?: (message: string, error?: unknown) => void;
}

/** Ownership state machine shared by the SDK host, the mux gate and the UI. */
export class OwnershipController implements SpaceControl {
  /** Agent input bookkeeping (fed by the `Input.*` interceptor). */
  readonly inputs: AgentInputState;
  /** Change recording while not `agent`. */
  readonly changes = new ChangeTracker();

  private readonly store: SpaceStore;
  private readonly opts: OwnershipControllerOptions;
  private readonly now: () => number;
  private readonly log: (message: string, error?: unknown) => void;
  private readonly lastUserInput = new Map<SpaceId, number>();
  private readonly pendingScroll = new Set<SpaceId>();
  private readonly expectedTargets = new Map<string, number>();
  private readonly expectedSpaces = new Map<SpaceId, number>();
  /** Agent tab creations / activations still running through the extension, per Space (see {@link beginAgentTabAction}). */
  private readonly inflight = new Map<SpaceId, number>();
  /** Tabs whose `activated` was taken as the agent's during an in-flight action (bounded). */
  private readonly inflightActivated = new Set<string>();
  /**
   * Tabs the daemon itself created, by target id. Their extension `created` report is the
   * agent's however late it arrives (under load it came after {@link AGENT_TAB_ACTION_GRACE_MS}); a tab the user
   * opens always has a new target id. `firstActivation`: the one `activated` that comes with the creation
   * (a new Space window's only tab) is the agent's too.
   */
  private readonly agentCreated = new Map<string, { firstActivation: boolean }>();
  private readonly unsubs: Unsubscribe[] = [];

  constructor(options: OwnershipControllerOptions) {
    this.opts = options;
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.inputs = new AgentInputState(this.now);
    this.log = options.log ?? ((m, e) => console.error(`[ownership] ${m}`, e ?? ""));
  }

  // ------------------------------------------------------------ gate

  /** True when the Space owning `targetId` (or the given Space) is agent-controlled. */
  isAgentInControl(targetId: string): boolean {
    const s = this.store.spaceRecordOfTarget(targetId);
    return !s || s.ownership === "agent";
  }

  /** Gate check for a Space: `undefined` when open, else the reason key. */
  blockedReason(space: SpaceRecord): UserControlReason | undefined {
    return space.ownership === "agent" ? undefined : (space.reason ?? "manual_takeover");
  }

  // ------------------------------------------------------------ SpaceControl (user side)

  async takeOver(
    spaceId: SpaceId,
    source: ControlSource,
    detail: { interruptedHint?: InterruptedCommand; reason?: UserControlReason; stall?: StallDiagnostic } = {},
  ): Promise<ControlEvent | undefined> {
    const space = this.store.record(spaceId);
    if (!space || space.ownership !== "agent") return undefined;
    if (source !== "agent" && source !== "system") this.noteUserActivity(spaceId);
    const reason = detail.reason && (USER_CONTROL_REASONS as readonly string[]).includes(detail.reason) ? detail.reason : "manual_takeover";
    return this.delegate(space, source, reason, detail.interruptedHint, detail.stall);
  }

  async giveBack(spaceId: SpaceId, source: ControlSource): Promise<ControlEvent> {
    const space = this.store.record(spaceId);
    if (!space) throw new Error(`no task space ${spaceId}`);
    if (space.ownership === "agentDelegatedToUser") return this.returnToAgent(space, source, "user");
    // Already agent (or a user Space): nothing changes, the "returned" notice is re-sent.
    const event: ControlEvent = {
      spaceId,
      from: space.ownership,
      to: space.ownership,
      source,
      at: this.now(),
      by: "user",
      waiters: this.opts.waiters(spaceId),
      changes: { activeChanged: false, navigated: [], openedTabs: [], closedTabs: [], ...(space.activeTargetId ? { activeTargetId: space.activeTargetId } : {}) },
    };
    this.emit(space, event);
    return event;
  }

  ack(spaceId: SpaceId): void {
    const space = this.store.record(spaceId);
    if (space) this.store.setResumePending(space, false);
  }

  noteUserScroll(spaceId: SpaceId): void {
    this.pendingScroll.add(spaceId);
    this.noteUserActivity(spaceId);
  }

  // ------------------------------------------------------------ agent side (SDK)

  /** T2 `handOffTaskSpace`. */
  handOff(space: SpaceRecord): ControlEvent | undefined {
    if (space.ownership !== "agent") return undefined;
    return this.delegate(space, "agent", "manual_takeover");
  }

  /**
   * T4a `takeOverTaskSpace`: waits until the user has been quiet for `quietMs`, then returns control to the agent.
   * The wait is bounded by `maxWaitMs`, but the bound never overrides the user: when they are still giving input
   * when it ends, the space stays theirs and the result is `"user-active"` (the agent gets "under user control").
   */
  async agentTakeOver(space: SpaceRecord): Promise<ControlEvent | undefined | "user-active"> {
    const quiet = this.opts.quietMs ?? TAKEOVER_QUIET_MS;
    const maxWait = this.opts.maxWaitMs ?? TAKEOVER_MAX_WAIT_MS;
    const start = this.now();
    for (;;) {
      if (space.ownership === "agent" || !this.store.record(space.id)) return undefined;
      const last = this.lastUserInput.get(space.id);
      const now = this.now();
      if (last === undefined || now - last >= quiet) break;
      if (now - start >= maxWait) return "user-active";
      await sleep(Math.max(5, Math.min(quiet - (now - last), maxWait - (now - start))));
    }
    if ((space.ownership as SpaceOwnership) === "agent" || !this.store.record(space.id)) return undefined;
    return this.returnToAgent(space, "agent", "agent");
  }

  /** `claimTaskSpace`: `user` / `agent` → agent. A space delegated to the user goes through {@link agentTakeOver} (host). */
  claim(space: SpaceRecord): ControlEvent | undefined {
    if (space.ownership === "agent") return undefined;
    this.changes.drop(space.id);
    return this.transition(space, "agent", "agent", { by: "agent" });
  }

  /** T5 `completeTaskSpace`: → user. */
  complete(space: SpaceRecord): ControlEvent | undefined {
    if (space.ownership === "user") return undefined;
    this.changes.drop(space.id);
    return this.transition(space, "user", "agent");
  }

  /** Forget a removed Space. */
  forget(spaceId: SpaceId): void {
    this.changes.drop(spaceId);
    this.lastUserInput.delete(spaceId);
    this.pendingScroll.delete(spaceId);
    this.expectedSpaces.delete(spaceId);
  }

  // ------------------------------------------------------------ user activity

  /** Records user activity (T4a quiet period). */
  noteUserActivity(spaceId: SpaceId, at = this.now()): void {
    this.lastUserInput.set(spaceId, at);
  }

  /**
   * Starts an agent tab creation/activation that goes through the extension. Until the returned `end()`, the Space's
   * `created`/`activated` reports are the agent's; `end()` then re-arms the usual grace from that moment, for reports
   * still queued. Windows 19 (tab-limit 3/3): `activated` of the new tab came 1661 ms after the start, 7 ms before
   * `bridge.createTab` returned — after the start-based grace and before the tab was registered as agent-created.
   */
  beginAgentTabAction(spaceId: SpaceId, targetId?: string): () => void {
    this.inflight.set(spaceId, (this.inflight.get(spaceId) ?? 0) + 1);
    this.expectAgentTabAction({ spaceId, ...(targetId ? { targetId } : {}) });
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.inflight.get(spaceId) ?? 1) - 1;
      if (n > 0) this.inflight.set(spaceId, n);
      else this.inflight.delete(spaceId);
      this.expectAgentTabAction({ spaceId, ...(targetId ? { targetId } : {}) });
    };
  }

  /** Marks a tab action the agent is about to cause (not a take-over for a short while). */
  expectAgentTabAction(target: { targetId?: string; spaceId?: SpaceId }, ms = AGENT_TAB_ACTION_GRACE_MS): void {
    const until = this.now() + ms;
    if (target.targetId) this.expectedTargets.set(target.targetId, until);
    if (target.spaceId !== undefined) this.expectedSpaces.set(target.spaceId, until);
  }

  /**
   * Diagnostics (`WWT_CONTROL_DIAG`): how much of the agent-tab-action grace is left for a tab event (ms, negative =
   * expired), without consuming anything (unlike {@link isAgentTabAction}).
   */
  tabActionGrace(spaceId: SpaceId, targetId: string): { target: number | null; space: number | null; created: boolean; inflight: number } {
    const now = this.now();
    const t = this.expectedTargets.get(targetId);
    const s = this.expectedSpaces.get(spaceId);
    return { target: t === undefined ? null : t - now, space: s === undefined ? null : s - now, created: this.agentCreated.has(targetId), inflight: this.inflight.get(spaceId) ?? 0 };
  }

  /** Records a tab the daemon created (see {@link agentCreated}); forgotten when the tab closes. */
  agentCreatedTab(targetId: string, options: { firstActivation?: boolean } = {}): void {
    // Its first activation may already have been reported (and taken as the agent's) while the creation ran.
    const seen = this.inflightActivated.delete(targetId);
    this.agentCreated.set(targetId, { firstActivation: options.firstActivation === true && !seen });
    if (this.agentCreated.size > 4096) this.agentCreated.delete(this.agentCreated.keys().next().value!);
  }

  /**
   * True while a tab action on `targetId` (or anywhere in the Space) was just caused by the agent
   * (createTab, activateTarget, closeTarget). UI wiring outside this controller (the UI module's
   * attachUi) must check it before turning a userTabAction into a take-over. With `kind`, the
   * `created` report of a tab the daemon created (and its first `activated` when recorded so) is
   * the agent's whenever it arrives.
   */
  isAgentTabAction(spaceId: SpaceId, targetId: string, kind?: UserTabActionEvent["kind"]): boolean {
    // A tab the agent is creating or activating right now reports `created`/`activated` before the call returns
    // (Windows: up to 3 s; the target id is not known yet). Other kinds (close, typed navigation, Back) stay the person's.
    if ((kind === "created" || kind === "activated") && (this.inflight.get(spaceId) ?? 0) > 0) {
      if (kind === "activated") {
        this.inflightActivated.add(targetId);
        if (this.inflightActivated.size > 256) this.inflightActivated.delete(this.inflightActivated.values().next().value!);
      }
      return true;
    }
    const created = this.agentCreated.get(targetId);
    if (created && kind === "created") return true;
    if (created?.firstActivation && kind === "activated") {
      created.firstActivation = false;
      return true;
    }
    const now = this.now();
    const t = this.expectedTargets.get(targetId);
    if (t !== undefined && t >= now) return true;
    const s = this.expectedSpaces.get(spaceId);
    return s !== undefined && s >= now;
  }

  /**
   * True while the daemon is creating a tab in this Space (`beginAgentTabAction`, from the extension call to its answer).
   * The extension reports the new tab before that answer, when `agentCreatedTab` has not been recorded yet.
   */
  agentTabActionInFlight(spaceId: SpaceId): boolean {
    return (this.inflight.get(spaceId) ?? 0) > 0;
  }

  /** True for a tab the daemon itself created (such a tab is never the person's). */
  wasCreatedByAgent(targetId: string): boolean {
    return this.agentCreated.has(targetId);
  }

  /** Handles one InputWatcher `userInput`. */
  onUserInput(e: UserInputEvent): void {
    if (e.kind === "wheel") {
      this.noteUserScroll(e.spaceId);
      return;
    }
    this.noteUserActivity(e.spaceId, e.at);
    void this.takeOver(e.spaceId, e.source === "viewer" ? "viewer-input" : "window-input").catch((err) => this.log("takeOver failed", err));
  }

  /** Handles one InputWatcher `userTabAction`. */
  onUserTabAction(e: UserTabActionEvent): void {
    if (this.isAgentTabAction(e.spaceId, e.targetId, e.kind)) return;
    this.noteUserActivity(e.spaceId, e.at);
    void this.takeOver(e.spaceId, "window-input").catch((err) => this.log("takeOver failed", err));
  }

  /** Handles one toolbar button / shortcut press of a Space window. */
  onToolbar(space: SpaceRecord | undefined, e: ToolbarActionEvent): void {
    if (!space) return;
    const action = e.action === "toggle" ? (space.ownership === "agent" ? "takeOver" : "giveBack") : e.action;
    if (action === "takeOver") void this.takeOver(space.id, "window-button").catch((err) => this.log("takeOver failed", err));
    else if (space.ownership === "agentDelegatedToUser") void this.giveBack(space.id, "window-button").catch((err) => this.log("giveBack failed", err));
  }

  /** Subscribes to an InputWatcher. */
  attachInputWatcher(watcher: InputWatcher, options: { activityOnly?: boolean } = {}): Unsubscribe {
    // activityOnly: another module turns input into take-overs; only the T4a quiet clock is fed here.
    const a = watcher.on("userInput", (e) => (options.activityOnly ? this.noteUserActivity(e.spaceId, e.at) : this.onUserInput(e)));
    const b = watcher.on("userTabAction", (e) => {
      if (!options.activityOnly) return this.onUserTabAction(e);
      if (!this.isAgentTabAction(e.spaceId, e.targetId, e.kind)) this.noteUserActivity(e.spaceId, e.at);
    });
    const off = () => {
      a();
      b();
    };
    this.unsubs.push(off);
    return off;
  }

  /** Subscribes to one Chrome's toolbar button. */
  attachToolbar(bridge: ExtensionBridge, browserKey: string): Unsubscribe {
    const off = bridge.onToolbarAction((e) => this.onToolbar(this.store.byWindow(browserKey, e.windowId), e));
    this.unsubs.push(off);
    return off;
  }

  /** Tracker hooks that feed change recording while not `agent`. */
  trackerHooks(): TabTrackerHooks {
    return {
      tabOpened: (space, tab) => {
        if (space.ownership === "agent") return;
        this.changes.opened(space.id, tab.targetId);
        // Without the extension a tab the user opens is the one they look at.
        space.activeTargetId = tab.targetId;
      },
      tabClosed: (space, targetId) => {
        this.inputs.forget(targetId);
        this.agentCreated.delete(targetId);
        if (space.ownership !== "agent") this.changes.closed(space.id, targetId);
      },
      navigated: (space, targetId, from, to) => {
        if (space.ownership !== "agent") this.changes.navigated(space.id, targetId, from, to);
      },
      realActivated: (space, targetId) => {
        // The logical active tab follows what the user looks at while they have control.
        if (space.ownership !== "agent") space.activeTargetId = targetId;
      },
      spaceGone: (space) => this.forget(space.id),
    };
  }

  /** Unsubscribes everything. */
  dispose(): void {
    for (const u of this.unsubs.splice(0)) u();
  }

  // ------------------------------------------------------------ internals

  private delegate(
    space: SpaceRecord,
    source: ControlSource,
    reason: UserControlReason,
    hint?: InterruptedCommand,
    stall?: StallDiagnostic,
  ): ControlEvent {
    // Gate first: compute what was cut, then flip the state before any await.
    const targets = [...space.targetIds];
    const interrupted = source === "agent" ? undefined : (hint ?? this.inputs.interrupted(targets, this.opts.inputLog));
    const releases = this.inputs.takeReleases(targets);
    const extra: Partial<ControlEvent> = { reason };
    if (interrupted) extra.interrupted = interrupted;
    if (stall) extra.stall = stall;
    const event = this.transition(space, "agentDelegatedToUser", source, extra);
    if (releases.length && this.opts.sendRelease) {
      for (const r of releases) {
        void this.opts.sendRelease(space, r).catch((err) => this.log(`release ${r.method} failed`, err));
      }
    }
    return event;
  }

  private returnToAgent(space: SpaceRecord, source: ControlSource, by: "user" | "agent"): ControlEvent {
    const waiters = this.opts.waiters(space.id);
    const changes = this.changes.end(space.id, space.activeTargetId);
    const event = this.transition(space, "agent", source, { by, waiters, changes });
    if (by === "user" && waiters === 0) this.store.setResumePending(space, true);
    return event;
  }

  private transition(space: SpaceRecord, to: SpaceOwnership, source: ControlSource, extra: Partial<ControlEvent> = {}): ControlEvent {
    const from = space.ownership;
    if (from === "agent" && to === "agentDelegatedToUser") this.changes.begin(space.id, space.activeTargetId);
    this.store.setOwnership(space, to, extra.reason);
    space.lastSource = source;
    const event: ControlEvent = { spaceId: space.id, from, to, source, at: this.now(), ...extra };
    if (to === "agentDelegatedToUser") event.reason = space.reason;
    else delete event.reason;
    if (this.pendingScroll.delete(space.id)) event.userScrolled = true;
    this.emit(space, event);
    return event;
  }

  private emit(space: SpaceRecord, event: ControlEvent): void {
    this.store.events.emit("control", event);
    try {
      this.opts.onTransition?.(space, event);
    } catch (error) {
      this.log("onTransition threw", error);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
