/**
 * I5 — Space model, ownership transitions and `ControlEvent`.
 *
 * A Space is one Chrome window. The Space registry owns the state and
 * emits {@link SpaceEventMap} events; the host API turns `control` events into
 * notifications (I11); the overlay reads state for the overlay/badge and
 * reports user input through {@link SpaceControl}.
 *
 * Frozen: only optional fields may be added.
 *
 * @module
 */

import type { SpaceCreatedBy, SpaceOwnership, UserControlReason } from "./sdk-host.js";

export type { SpaceCreatedBy, SpaceOwnership, UserControlReason } from "./sdk-host.js";

/** Numeric Space id (same value as the SDK `id`). */
export type SpaceId = number;

/** One tab of a Space. */
export interface SpaceTab {
  /** CDP target id. */
  targetId: string;
  /** 0-based position in the window (extension order, else creation order). */
  index: number;
  /** Current URL. */
  url: string;
  /** Current title. */
  title: string;
  /** Opener target id, if the tab was opened by another tab. */
  openerId?: string;
}

/** Daemon-side Space record. */
export interface Space {
  /** Numeric id, from 1 per daemon run. */
  id: SpaceId;
  /** Display name. */
  name: string;
  /** Creator. */
  createdBy: SpaceCreatedBy;
  /** Owner. */
  ownership: SpaceOwnership;
  /** Reason key while `ownership === 'agentDelegatedToUser'`. */
  reason?: UserControlReason;
  /** Profile id the window belongs to. */
  profileId: string;
  /** Chrome `windowId` (`Browser.getWindowForTarget`). */
  windowId: number;
  /** Tab target ids in window order. */
  targetIds: string[];
  /** Logical active tab (snapshot target, last createTab/activateTarget/user switch). */
  activeTargetId?: string;
  /** Tab that is really in front inside the window (may differ without the extension). */
  realActiveTargetId?: string;
  /** Last `setAgentTaskState` text (`""` when none). */
  stateText: string;
  /** Set by a give-back with `waiters == 0`; cleared by `control.ack` or a new run using the Space. */
  resumePending: boolean;
  /** Epoch ms. */
  createdAt: number;
  /**
   * While the person has control after `handOff({ message })`: what they should do (`""` = default
   * text), the address the tab was on when it was handed over, and the address it is on now.
   */
  handOff?: { message: string; url?: string; at: number; nowUrl?: string };
}

/** Where an ownership change came from. */
export type ControlSource = "app" | "window-button" | "window-input" | "viewer-input" | "agent" | "system";

/** All {@link ControlSource} values. */
export const CONTROL_SOURCES: readonly ControlSource[] = [
  "app",
  "window-button",
  "window-input",
  "viewer-input",
  "agent",
  "system",
];

/** Agent command cut short by a take-over. */
export interface InterruptedCommand {
  /** Tab the command targeted. */
  targetId: string;
  /** CDP method (e.g. `Input.dispatchKeyEvent`). */
  method: string;
  /** Epoch ms. */
  at: number;
}

/** A navigation that happened while the user had control. */
export interface NavigationChange {
  /** Tab. */
  targetId: string;
  /** URL before. */
  from: string;
  /** URL after. */
  to: string;
}

/** Changes collected while not `agent`, reported on give-back. */
export interface ControlChanges {
  /** Logical active tab at give-back. */
  activeTargetId?: string;
  /** Whether the active tab differs from the one at take-over. */
  activeChanged: boolean;
  /** Main-frame navigations. */
  navigated: NavigationChange[];
  /** Tabs opened. */
  openedTabs: string[];
  /** Tabs closed. */
  closedTabs: string[];
}

/** Stall-watcher diagnostic attached to a system hand-off. Not shown to the user. */
export interface StallDiagnostic {
  /** Stall kind. */
  kind: "input" | "immediate" | "navigation" | "permission";
  /** CDP / SDK method that stalled. */
  method: string;
  /** How long it had been unanswered (ms). */
  ms: number;
}

/** One ownership transition. */
export interface ControlEvent {
  /** Space. */
  spaceId: SpaceId;
  /** State before. */
  from: SpaceOwnership;
  /** State after. */
  to: SpaceOwnership;
  /** Reason key when `to === 'agentDelegatedToUser'`. */
  reason?: UserControlReason;
  /** Path that caused the change. */
  source: ControlSource;
  /** Epoch ms. */
  at: number;
  /** Agent command interrupted by a take-over. */
  interrupted?: InterruptedCommand;
  /** The user scrolled with the wheel while the agent was in control (not a take-over, U13). */
  userScrolled?: boolean;
  /** Present on give-back (`to === 'agent'` from `agentDelegatedToUser`). */
  changes?: ControlChanges;
  /** Who gave control back (`'user'` via app/window button, `'agent'` via takeOverTaskSpace). */
  by?: "user" | "agent";
  /** Script processes that probed control in the last 5 s. */
  waiters?: number;
  /** C8 stall hand-off diagnostic (`source === "system"`), task log / host API only. */
  stall?: StallDiagnostic;
}

/** Payload of `tabsChanged`. */
export interface TabsChangedEvent {
  /** Space. */
  spaceId: SpaceId;
  /** Tabs after the change. */
  tabs: SpaceTab[];
  /** Logical active tab. */
  activeTargetId?: string;
  /** Real active tab. */
  realActiveTargetId?: string;
}

/** Events of the Space registry. */
export interface SpaceEventMap {
  /** A Space appeared (agent `createTaskSpace` or a user window). */
  created: Space;
  /** A Space went away. */
  closed: { spaceId: SpaceId; at: number };
  /** Tab list or active tab changed. */
  tabsChanged: TabsChangedEvent;
  /** Ownership changed. */
  control: ControlEvent;
  /** `stateText` or `resumePending` changed (optional addition for badges and app). */
  stateChanged: { spaceId: SpaceId; stateText: string; resumePending: boolean };
}

/** Unsubscribe function returned by every `on…` method. */
export type Unsubscribe = () => void;

/** Subscribable Space events. */
export interface SpaceEvents {
  /**
   * Adds a listener. Listeners are called synchronously in emit order and must not throw.
   * @returns Function that removes the listener.
   */
  on<K extends keyof SpaceEventMap>(event: K, listener: (payload: SpaceEventMap[K]) => void): Unsubscribe;
}

/** Read access to Spaces, for overlay (8), host API (16), recovery (14). */
export interface SpaceRegistry {
  /** Snapshot of all Spaces. */
  list(): Space[];
  /** One Space or `undefined`. */
  get(spaceId: SpaceId): Space | undefined;
  /** Space that owns a tab. */
  spaceOfTarget(targetId: string): Space | undefined;
  /** Events. */
  readonly events: SpaceEvents;
}

/**
 * Ownership operations used outside the SDK contract (host API, extension
 * button, input watcher). Implemented by the Space registry.
 */
export interface SpaceControl {
  /** T1a–T1d / T6: user or system takes control → `agentDelegatedToUser(reason)`. No-op if already not `agent`. */
  takeOver(
    spaceId: SpaceId,
    source: ControlSource,
    detail?: { interruptedHint?: InterruptedCommand; reason?: UserControlReason; stall?: StallDiagnostic },
  ): Promise<ControlEvent | undefined>;
  /** T3a/T3b: user gives back → `agent`. If already `agent`, re-emits the `control` (returned) event only. */
  giveBack(spaceId: SpaceId, source: ControlSource): Promise<ControlEvent>;
  /** Clears `resumePending` (`control.ack`). */
  ack(spaceId: SpaceId): void;
  /** Wheel-only user activity (sets `userScrolled` on the next event). */
  noteUserScroll(spaceId: SpaceId): void;
}

/** Grace after the last user input before `takeOverTaskSpace` applies. */
export const TAKEOVER_QUIET_MS = 2000;
/** Upper bound of the T4a wait. */
export const TAKEOVER_MAX_WAIT_MS = 10000;
/** Window for counting `waiters`. */
export const WAITER_WINDOW_MS = 5000;
