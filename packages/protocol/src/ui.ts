/**
 * I7 — OverlayController, InputWatcher, ExtensionBridge.
 *
 * In-window status: overlay border + virtual cursor drawn through a
 * daemon-internal CDP session, badge + toolbar take/give-back button through
 * the companion extension. User input detection feeds ownership. Implemented in `packages/daemon/src/ui`, `packages/overlay`
 * and `packages/extension`.
 *
 * Frozen: only optional fields may be added.
 *
 * @module
 */

import type { SpaceId, SpaceOwnership, Unsubscribe } from "./space.js";

/** Visual state of a Space window. */
export type OverlayState = "agent" | "user" | "delegated" | "idle";

/** Maps ownership to the overlay state. */
export function overlayStateFor(ownership: SpaceOwnership): OverlayState {
  return ownership === "agent" ? "agent" : ownership === "agentDelegatedToUser" ? "delegated" : "user";
}

/** Draws the border and virtual cursor (Overlay domain, never page DOM). */
export interface OverlayController {
  /** Updates border colour and badge tooltip text of every tab in the Space. */
  setSpaceState(spaceId: SpaceId, state: OverlayState, text?: string): Promise<void>;
  /** Animates the virtual cursor to CSS (x, y) in a tab (`animationHighlightMouseToPosition`). */
  moveCursor(targetId: string, x: number, y: number): Promise<void>;
  /** Temporarily hides overlay drawing in a tab (before `Page.captureScreenshot`). */
  suspend?(targetId: string): Promise<() => Promise<void>>;
  /** Stops drawing in a tab (tab closed / Space gone). */
  forget(targetId: string): void;
}

/** Kind of user input that counts as a take-over. */
export type UserInputKind = "pointer" | "key" | "drag" | "paste" | "drop" | "wheel";

/** Where a user input was seen. */
export type UserInputSource = "content-script" | "isolated-poll" | "viewer" | "browser-ui";

/** User input not matched to the AgentInputLog. `wheel` is reported but is not a take-over (U13). */
export interface UserInputEvent {
  /** Space. */
  spaceId: SpaceId;
  /** Tab. */
  targetId: string;
  /** Kind. */
  kind: UserInputKind;
  /** Detection path. */
  source: UserInputSource;
  /** Epoch ms. */
  at: number;
}

/** Tab action done in the browser UI by the user. */
export type UserTabActionKind = "activated" | "created" | "removed" | "navigated-typed" | "back-forward";

/** User tab action (extension `chrome.tabs.*` / `webNavigation`). */
export interface UserTabActionEvent {
  /** Space. */
  spaceId: SpaceId;
  /** Kind. */
  kind: UserTabActionKind;
  /** Tab. */
  targetId: string;
  /** Epoch ms. */
  at: number;
}

/** Events of the input watcher. */
export interface InputWatcherEventMap {
  /** Unmatched user input. */
  userInput: UserInputEvent;
  /** User tab action. */
  userTabAction: UserTabActionEvent;
}

/** Detects user input in Space windows. */
export interface InputWatcher {
  /** Subscribes. */
  on<K extends keyof InputWatcherEventMap>(event: K, listener: (payload: InputWatcherEventMap[K]) => void): Unsubscribe;
  /** Starts watching a tab (content script or isolated-world polling fallback). */
  watch(spaceId: SpaceId, targetId: string): Promise<void>;
  /** Stops watching a tab. */
  unwatch(targetId: string): void;
}

/** One tab as the extension sees it. */
export interface ExtensionTabInfo {
  /** CDP target id (bridged from `chrome.tabs` id). */
  targetId: string;
  /** Position in the window. */
  index: number;
  /** Active in its window. */
  active: boolean;
  /** URL. */
  url: string;
  /** Title. */
  title: string;
}

/** Tab event from the extension. */
export interface ExtensionTabEvent {
  /** `chrome.tabs.on*` name. */
  kind: "activated" | "created" | "removed" | "moved" | "updated" | "committed";
  /** Tab. */
  targetId: string;
  /** Chrome window id. */
  windowId: number;
  /** For `committed`: `chrome.webNavigation` transition type (`typed`, `link`, …). */
  transitionType?: string;
  /** For `created`: opener. */
  openerTargetId?: string;
  /** Epoch ms. */
  at: number;
}

/** Toolbar button / shortcut press. */
export interface ToolbarActionEvent {
  /** Chrome window id where it was pressed. */
  windowId: number;
  /** Active tab then. */
  targetId?: string;
  /** `toggle` (icon click / Ctrl+Shift+Y), or explicit. */
  action: "toggle" | "takeOver" | "giveBack";
  /** Epoch ms. */
  at: number;
}

/**
 * Companion MV3 extension, loaded with `Extensions.loadUnpacked` (D-EXT).
 * Every method works without OS focus changes. When `available()` is false the
 * callers use their fallbacks.
 */
export interface ExtensionBridge {
  /** Extension loaded and service worker reachable. */
  available(): boolean;
  /** `chrome.tabs.create({windowId, url, active})`; resolves with the new target id. */
  createTab(windowId: number, url: string, active: boolean): Promise<string>;
  /** `chrome.tabs.update(tab, {active:true})` — switches tab inside its window, no window focus. */
  activateTab(targetId: string): Promise<void>;
  /** `chrome.tabs.move(tab, {windowId, index})`. */
  moveTab(targetId: string, windowId: number, index: number): Promise<void>;
  /**
   * Whether the tab is the one in front of its window, and the tab that is when it is not. Absent in
   * bridges (fakes) that cannot tell: nothing is brought forward then.
   */
  tabState?(targetId: string): Promise<ExtensionTabState>;
  /**
   * Tabs of a window in order. `knownTargets` (optional): targets the caller already tracks in that
   * window; the extension skips its short wait for tab ↔ target mapping when only those can be unmapped.
   */
  queryTabs(windowId: number, knownTargets?: readonly string[]): Promise<ExtensionTabInfo[]>;
  /** Tab events. */
  onTabEvent(listener: (event: ExtensionTabEvent) => void): Unsubscribe;
  /** Toolbar button / shortcut. */
  onToolbarAction(listener: (event: ToolbarActionEvent) => void): Unsubscribe;
  /** Badge text and colour of a window's tabs (`AI` / the person's label, CSS colour). */
  setBadge(windowId: number, text: string, color: string): Promise<void>;
  /** Badge tooltip (progress text). Optional addition. */
  setTitle?(windowId: number, title: string): Promise<void>;
  /**
   * OS notification through `chrome.notifications`:
   * used when the agent hands off (T2) and no host-API subscriber is connected.
   * `message` usually carries the Space's `stateText`. A new call for the same
   * Space replaces the previous notification.
   */
  notify(spaceId: SpaceId, title: string, message: string): Promise<void>;
  /**
   * The user clicked a notification created by {@link ExtensionBridge.notify}.
   * The click is a user request, so the daemon may answer with `window.show`.
   */
  onNotificationClick(listener: (event: NotificationClickEvent) => void): Unsubscribe;
}

/** Where a tab is in its window ({@link ExtensionBridge.tabState}). */
export interface ExtensionTabState {
  /** Chrome window id the tab is in now. */
  windowId: number;
  /** The tab is the one in front of its window. */
  active: boolean;
  /** When not: the tab that is (`targetId` null when the daemon has no target for it). */
  front?: { tabId: number; targetId: string | null; title: string; url: string };
}

/** Click on a hand-off notification. */
export interface NotificationClickEvent {
  /** Space the notification was for. */
  spaceId: SpaceId;
  /** Epoch ms. */
  at: number;
}

/** Default toolbar shortcut (`chrome.commands`). */
export const TOOLBAR_SHORTCUT = { default: "Ctrl+Shift+Y", mac: "Command+Shift+Y" } as const;
