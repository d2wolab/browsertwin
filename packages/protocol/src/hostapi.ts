/**
 * I11 — host API for external apps (embedding apps): state subscription, screen
 * stream, input relay, window show, ownership. Version `hostapi/1`; only field
 * additions are allowed.
 *
 * Transport: the I1 socket. After `hello{client:'hostapi'}` + `welcome`, JSON
 * frames carry JSON-RPC 2.0 messages and binary frames carry screen frames
 * ({@link encodeScreenFrame}). Implemented in the daemon.
 *
 * @module
 */

import type { SpaceOwnership, UserControlReason } from "./sdk-host.js";
import type { ProfileRetention, SigninState } from "./profile.js";
import type { ControlChanges, ControlSource, InterruptedCommand, SpaceId, SpaceTab } from "./space.js";

/** Version string returned by `hostapi.hello` / `spaces.list`. */
export const HOSTAPI_VERSION = "hostapi/1";

/** JSON-RPC 2.0 request. */
export interface JsonRpcRequest<P = unknown> {
  jsonrpc: "2.0";
  /** Request id (absent for notifications sent by the app, which we do not use). */
  id: number | string;
  /** Method name, see {@link HostApiMethods}. */
  method: string;
  /** Params object. */
  params?: P;
}

/** JSON-RPC 2.0 success response. */
export interface JsonRpcSuccess<R = unknown> {
  jsonrpc: "2.0";
  /** Same id. */
  id: number | string;
  /** Result. */
  result: R;
}

/** JSON-RPC 2.0 error response. */
export interface JsonRpcFailure {
  jsonrpc: "2.0";
  /** Same id (null if unparsable). */
  id: number | string | null;
  /** Error. */
  error: { code: number; message: string; data?: unknown };
}

/** JSON-RPC 2.0 notification (daemon → app). */
export interface JsonRpcNotification<P = unknown> {
  jsonrpc: "2.0";
  /** Notification name, see {@link HostApiNotifications}. */
  method: string;
  /** Payload. */
  params: P;
}

/** Host API error codes (JSON-RPC server range). */
export const HOSTAPI_ERROR = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  SPACE_NOT_FOUND: -32010,
  TARGET_NOT_FOUND: -32011,
  STREAM_NOT_FOUND: -32012,
  STREAM_LIMIT: -32013,
  NOT_AVAILABLE: -32014,
  PROFILE_NOT_FOUND: -32015,
  PROFILE_IN_USE: -32016,
} as const;

/** Space as reported to the app. */
export interface HostSpace {
  /** Id. */
  id: SpaceId;
  /** Name. */
  name: string;
  /** Creator. */
  createdBy: "agent" | "user";
  /** Owner. */
  ownership: SpaceOwnership;
  /** Reason key. */
  reason?: UserControlReason;
  /** Progress text (`setAgentTaskState`). */
  stateText: string;
  /** Give-back with nobody waiting; app must resume and then `control.ack`. */
  resumePending: boolean;
  /** Profile. */
  profileId: string;
  /** Tabs. */
  tabs: SpaceTab[];
  /** Logical active tab. */
  activeTargetId?: string;
  /** Tab really in front (stream source). */
  realActiveTargetId?: string;
  /** Window minimized (no frames). */
  minimized?: boolean;
  /** Name the person gave this window in an app (`spaces.rename`); kept while the Space lives. `name` stays the agent's. */
  label?: string;
  /** App that ran the script that opened the window, when known (`WWT_CALLER`, Claude Code), e.g. "Claude Code". */
  caller?: string;
}

/** Mouse event types (CDP `Input.dispatchMouseEvent` types). */
export type HostMouseType = "mousePressed" | "mouseReleased" | "mouseMoved";

/** Request params and results, keyed by method. */
export interface HostApiMethods {
  /** All Spaces. */
  "spaces.list": { params: Record<string, never>; result: { version: string; spaces: HostSpace[] } };
  /** Start notifications (`space.changed`, `control.*`, `dialog.opened`, …). */
  "spaces.subscribe": { params: { spaceIds?: SpaceId[] }; result: { subscribed: true } };
  /** Start a screencast of a Space's real active tab (or `targetId` if it is in front). */
  "screencast.start": {
    params: { spaceId: SpaceId; targetId?: string; maxWidth: number; maxHeight: number; format: "jpeg"; quality: number; fps: number };
    result: { streamId: string; targetId: string };
  };
  /** Stop a stream. */
  "screencast.stop": { params: { streamId: string }; result: Record<string, never> };
  /** Flow control: app consumed frame `seq`. */
  "screencast.ack": { params: { streamId: string; seq: number }; result: Record<string, never> };
  /** Mouse input in stream-image pixels (converted to CSS by the daemon). First input = T1d. */
  "input.mouse": {
    params: { streamId: string; type: HostMouseType; x: number; y: number; button: "none" | "left" | "middle" | "right"; clickCount: number; modifiers: number };
    result: Record<string, never>;
  };
  /** Wheel input. */
  "input.wheel": { params: { streamId: string; x: number; y: number; deltaX: number; deltaY: number; modifiers: number }; result: Record<string, never> };
  /** Key input. */
  "input.key": {
    params: { streamId: string; type: "keyDown" | "keyUp" | "rawKeyDown" | "char"; key: string; code: string; text?: string; modifiers: number };
    result: Record<string, never>;
  };
  /** Committed text only (no IME composition relay). */
  "input.text": { params: { streamId: string; text: string }; result: Record<string, never> };
  /** Bring the Space window to the OS foreground (the only real `Target.activateTarget`). */
  "window.show": { params: { spaceId: SpaceId; targetId?: string }; result: Record<string, never> };
  /** Switch tab inside the window without focus (user action → T1d if agent in control). */
  "tabs.activate": { params: { spaceId: SpaceId; targetId: string }; result: Record<string, never> };
  /** First-run sign-in flow. */
  "setup.start": { params: { profileId?: string; sites?: string[] }; result: { spaceId: SpaceId } };
  /** User takes control (= agentDelegatedToUser(manual_takeover), T1a). */
  "ownership.takeOver": { params: { spaceId: SpaceId; bar?: boolean }; result: { ownership: SpaceOwnership } };
  /** User gives back (= takeOverTaskSpace, T3a; "I'm done"). */
  "ownership.giveBack": { params: { spaceId: SpaceId; bar?: boolean }; result: { ownership: SpaceOwnership; waiters: number } };
  /** App consumed the resume signal: clears `resumePending`. */
  "control.ack": { params: { spaceId: SpaceId }; result: Record<string, never> };
  /** Dedicated profiles with sign-in state, plus the retention option. */
  "profiles.list": { params: Record<string, never>; result: { profiles: HostProfile[]; retention: ProfileRetention } };
  /** Sets what the uninstaller does with profiles (also `btwin profile retention <mode>`). */
  "profiles.setRetention": { params: { mode: ProfileRetention }; result: { retention: ProfileRetention } };
  /**
   * Deletes a profile now (also `btwin profile delete <id> [--backup]`). Closes that
   * profile's Chrome first; fails with {@link HOSTAPI_ERROR.PROFILE_IN_USE} while agent
   * Spaces of that profile are open.
   */
  "profiles.remove": { params: { id: string; backup?: boolean }; result: { removed: string; backupPath?: string } };
  /** Display label for a Space (menu bar card). Empty `label` clears it. Not seen by agent scripts. */
  "spaces.rename": { params: { spaceId: SpaceId; label: string }; result: { label?: string } };
  /** Floating bar windows: long poll of what the bars show. */
  "bar.poll": { params: { seq?: number; waitMs?: number }; result: { seq: number; spaces: unknown[] } };
  /** Where a floating bar sits in its Chrome window (logical px from the window's outer top left): the page layer thins its edge haze behind it. */
  "bar.place": { params: { spaceId: SpaceId; windowId?: number; x: number; y: number; width: number; height: number; windowWidth: number; windowHeight: number }; result: Record<string, never> };
  /**
   * Ghost approval: the person's answer to `space.confirm` (bar.poll). Refused unless `id` is the open question
   * and now is between its `readyAt` and `expiresAt`. `cancel` always works while the question is open.
   */
  "bar.confirm": { params: { spaceId: SpaceId; id: string; answer: "approve" | "cancel"; bar?: boolean }; result: { answer: "approve" | "cancel" } };
  /** Turn the "popups closed" line off (or on again) for a site; the engine keeps it in the data root. Nothing is closed. */
  "bar.popupsOff": { params: { spaceId: SpaceId; site: string; off: boolean }; result: { site: string; off: boolean } };
  /** "Go to that window": brings that Chrome window of the space to the front (only on the person's press). */
  "bar.focusWindow": { params: { spaceId: SpaceId; windowId: number }; result: Record<string, never> };
  /** Bar ■ stop: the agent's work in this Space stops and the person has control. */
  "task.stop": { params: { spaceId: SpaceId }; result: { ownership: SpaceOwnership } };
  /** The person's bar input → the agent (`to` default "agent") or a space's scripts. Origin is always "user". */
  "channel.post": { params: { to?: string; body: string; spaceId?: SpaceId }; result: { id: number } };
  /** Role name of a profile (e.g. user, operator, admin: which account is signed in there), kept in profiles.json. Empty clears it. */
  "profiles.setRole": { params: { id: string; role: string }; result: { id: string; role?: string } };
  /** New profile carrying a role name (menu bar "Manage names"). The id is chosen by the daemon. */
  "profiles.create": { params: { role: string }; result: { id: string; role: string } };
  /**
   * Sign-in helper list: the optional Google account step, and per profile the sites the
   * person added so far (page, last opened, last marked, "check again"). No list of named sites. `marks` is
   * the older shape of the mark dates. A mark is the person's word only: nothing checks the sign-in.
   */
  "login.sites": {
    params: Record<string, never>;
    result: { account: LoginSiteInfo; entries: Record<string, LoginEntryInfo[]>; marks: Record<string, Record<string, string>>; recheckDays: number };
  };
  /**
   * Opens pages (http(s) addresses, with or without `https://`, or `chrome`) as tabs of the profile's
   * user-owned sign-in window, and keeps each in the person's list with the date it was opened.
   */
  "login.open": { params: { profileId?: string; sites: (string | { site: string })[] }; result: { profileId: string; spaceId: SpaceId; opened: { key: string; url: string }[] } };
  /** The person marks sites as signed in (dated now; their word only) or takes that back. Other sites are left as they are. */
  "login.mark": { params: { profileId?: string; keys: string[]; done: boolean }; result: { profileId: string; entries: LoginEntryInfo[] } };
  /** Drops sites from the helper's list (its own note only). */
  "login.forget": { params: { profileId?: string; keys: string[] }; result: { profileId: string; entries: LoginEntryInfo[] } };
  /** Older "Done": keeps the person's ticks (origins or `chrome`) for that profile, replacing the earlier ones. */
  "login.done": { params: { profileId?: string; marked: string[] }; result: { profileId: string; marks: Record<string, string> } };
  /** The user's site rules and their file state. Read-only for the app; agents have no API for rules. */
  "rules.get": { params: Record<string, never>; result: HostRulesState };
  /**
   * Replaces the site rules (menu bar app). A change that loosens anything is applied only after the user approves it
   * in the BrowserTwin Chrome window; the call waits for that answer.
   */
  "rules.set": { params: HostRules; result: { applied: boolean; loosens: string[]; error?: string; state: HostRulesState } };
  /** Latest agent actions of the action log, newest last. */
  "actions.recent": { params: { limit?: number }; result: { entries: HostActionEntry[] } };
}

/** Site rules as the host API carries them (`mode`: allow | confirm | read-only | block). */
export interface HostRules {
  default: string;
  sites: Record<string, string>;
  confirmWords: string[];
  /** Mask number patterns in the action log (default true). */
  maskNumbers?: boolean;
  /** Strict: requests of every kind to blocked sites fail (default false). */
  strictSubrequests?: boolean;
}

/** `rules.get` result. */
export interface HostRulesState {
  rules: HostRules;
  file: string;
  invalid?: string;
  changedOutside?: boolean;
  heldBack?: string[];
}

/** One action-log entry. */
export interface HostActionEntry {
  t: number;
  space?: number;
  site?: string;
  action: string;
  target?: string;
  text?: string;
  result: string;
  rule?: string;
  reason?: string;
}

/** The Google account step of the sign-in helper (`id` is also the i18n key `login.site.<id>`). */
export interface LoginSiteInfo {
  id: string;
  url: string;
}

/** A site the sign-in helper keeps for a profile. `key` is an origin or `chrome`. `doneAt`: last marked by the person. */
export interface LoginEntryInfo {
  key: string;
  url: string;
  openedAt?: string;
  doneAt?: string;
  recheck: boolean;
}

/** Profile as reported by `profiles.list`. */
export interface HostProfile {
  /** Profile id. */
  id: string;
  /** Display name. */
  name: string;
  /** Default profile. */
  isDefault: boolean;
  /** Sign-in state (I9 `signinState`). */
  signinState: SigninState;
  /** Chrome for this profile is running. */
  running?: boolean;
  /** Role name the person gave the profile (`profiles.setRole`). */
  role?: string;
}

/** Host API method name. */
export type HostApiMethod = keyof HostApiMethods;

/** All method names. */
export const HOSTAPI_METHODS: readonly HostApiMethod[] = [
  "spaces.list",
  "spaces.subscribe",
  "screencast.start",
  "screencast.stop",
  "screencast.ack",
  "input.mouse",
  "input.wheel",
  "input.key",
  "input.text",
  "window.show",
  "tabs.activate",
  "setup.start",
  "ownership.takeOver",
  "ownership.giveBack",
  "control.ack",
  "profiles.list",
  "profiles.setRetention",
  "profiles.remove",
  "spaces.rename",
  "bar.poll",
  "bar.place",
  "bar.confirm",
  "bar.popupsOff",
  "bar.focusWindow",
  "task.stop",
  "channel.post",
  "profiles.setRole",
  "profiles.create",
  "login.sites",
  "login.open",
  "login.mark",
  "login.forget",
  "login.done",
  "rules.get",
  "rules.set",
  "actions.recent",
];

/** Notification payloads, keyed by name. */
export interface HostApiNotifications {
  /** Space created/changed (tabs, active tab, ownership, text). */
  "space.changed": { space: HostSpace; tabs: SpaceTab[]; ownership: SpaceOwnership; reason?: UserControlReason; stateText: string };
  /** Space closed. */
  "space.closed": { spaceId: SpaceId };
  /** Ownership changed. */
  "control.changed": {
    spaceId: SpaceId;
    ownership: SpaceOwnership;
    reason?: UserControlReason;
    source: ControlSource;
    at: number;
    interrupted?: InterruptedCommand;
    userScrolled?: boolean;
    /** C8 stall hand-off diagnostic (not user-facing). */
    stall?: { kind: "input" | "immediate" | "navigation" | "permission"; method: string; ms: number };
  };
  /** Control given back; `waiters == 0` means the app must resume (and later `control.ack`). */
  "control.returned": { spaceId: SpaceId; by: "user" | "agent"; waiters: number; changes: ControlChanges };
  /** JS dialog open in a Space tab. */
  "dialog.opened": { spaceId: SpaceId; targetId: string; type: "alert" | "confirm" | "prompt" | "beforeunload"; message: string; defaultPrompt?: string };
  /** Download started. */
  "download.started": { spaceId: SpaceId; targetId: string; url: string; suggestedFilename: string; guid: string };
  /** Stream retargeted (active tab changed) or ended. */
  "screencast.changed": { streamId: string; targetId?: string; ended?: boolean; reason?: string };
  /** First-run sign-in judged complete. */
  "setup.completed": { profileId: string; account?: string };
}

/** Notification name. */
export type HostApiNotification = keyof HostApiNotifications;

/** Metadata in front of each JPEG (binary frame). */
export interface ScreenFrameHeader {
  /** Stream. */
  streamId: string;
  /** Increasing per stream. */
  seq: number;
  /** Epoch ms. */
  ts: number;
  /** CSS viewport width of the page. */
  deviceWidth: number;
  /** CSS viewport height. */
  deviceHeight: number;
  /** Scroll offset X. */
  scrollX: number;
  /** Scroll offset Y. */
  scrollY: number;
  /** Page scale factor. */
  pageScale: number;
}

/**
 * Binary frame payload: `[u32 LE headerLength][header JSON UTF-8][JPEG bytes]`.
 * Wrap the result with I1 `encodeBinaryFrame`.
 */
export function encodeScreenFrame(header: ScreenFrameHeader, jpeg: Uint8Array): Buffer {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const out = Buffer.allocUnsafe(4 + json.length + jpeg.length);
  out.writeUInt32LE(json.length, 0);
  out.set(json, 4);
  out.set(jpeg, 4 + json.length);
  return out;
}

/** Inverse of {@link encodeScreenFrame}. */
export function decodeScreenFrame(payload: Uint8Array): { header: ScreenFrameHeader; jpeg: Buffer } {
  const buf = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  const len = buf.readUInt32LE(0);
  const header = JSON.parse(buf.subarray(4, 4 + len).toString("utf8")) as ScreenFrameHeader;
  return { header, jpeg: buf.subarray(4 + len) };
}

/** Stream defaults (U11): main view and thumbnails. */
export const SCREENCAST_DEFAULTS = {
  main: { fps: 15, maxWidth: 1280 },
  thumbnail: { fps: 1, maxWidth: 320 },
  maxConcurrentStreams: 6,
} as const;
