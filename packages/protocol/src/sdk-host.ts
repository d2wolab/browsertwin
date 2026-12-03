/**
 * I3 — SdkHostService, error codes, user-control reason keys.
 *
 * `globalThis.btwinRuntime` inside a script process is an SdkProxy that
 * forwards every call over I2 to the daemon's {@link SdkHostService}.
 * Result and error shapes are exactly those of the native
 * contract so the SDK works unchanged.
 *
 * Frozen: only optional fields may be added.
 *
 * @module
 */

import type { SnapshotOptions, SnapshotResult } from "./snapshot.js";

/**
 * Every `error_code` the native side may produce (16 documented
 * codes + `BTWIN_TASK_SPACE_NAME_IN_USE`, which only the SDK creates).
 */
export const SDK_ERROR_CODES = [
  "BTWIN_BROWSER_UNAVAILABLE",
  "BTWIN_CDP_CHANNEL_UNAVAILABLE",
  "BTWIN_CDP_SEND_FAILED",
  "BTWIN_INVALID_ARGUMENT",
  "BTWIN_INVALID_RESULT_PAYLOAD",
  "BTWIN_OPERATION_FAILED",
  "BTWIN_PROFILE_NOT_FOUND",
  "BTWIN_RESULT_CONVERSION_FAILED",
  "BTWIN_SNAPSHOT_FAILED",
  "BTWIN_TASK_HOST_DISCONNECTED",
  "BTWIN_TASK_SPACE_INACTIVE",
  "BTWIN_TASK_SPACE_NAME_IN_USE",
  "BTWIN_TASK_SPACE_NOT_FOUND",
  "BTWIN_TASK_SPACE_NOT_SELECTED",
  "BTWIN_TASK_SPACE_UNAVAILABLE",
  "BTWIN_TASK_SPACE_USER_IN_CONTROL",
  "BTWIN_WEB_CONTENTS_UNAVAILABLE",
] as const;

/** One of {@link SDK_ERROR_CODES}. */
export type SdkErrorCode = (typeof SDK_ERROR_CODES)[number];

/** CLI-level code printed when a `--session` run exceeds `--timeout-ms`. */
export const BTWIN_DEADLINE = "BTWIN_DEADLINE";

/**
 * Stable reason keys carried in `error` when `error_code` is
 * `BTWIN_TASK_SPACE_USER_IN_CONTROL`. JS dialogs never use these.
 */
export const USER_CONTROL_REASONS = [
  "notifications",
  "location",
  "camera",
  "microphone",
  "pan_tilt_zoom_microphone",
  "midi",
  "bluetooth",
  "usb",
  "serial",
  "hid",
  "protocol_handler",
  "clipboard",
  "local_network_access",
  "storage_access",
  "window_management",
  "local_fonts",
  "permission_prompt",
  "manual_takeover",
] as const;

/** One of {@link USER_CONTROL_REASONS}. */
export type UserControlReason = (typeof USER_CONTROL_REASONS)[number];

/** Resolved error object most SDK calls use instead of rejecting. */
export interface SdkErrorResult {
  /** Human readable message, or a {@link UserControlReason} for `BTWIN_TASK_SPACE_USER_IN_CONTROL`. */
  error: string;
  /** Stable code. */
  error_code: SdkErrorCode;
}

/** `Error` (reject) / `TypeError` (sync throw) with a stable code attached. */
export interface SdkCodedError extends Error {
  /** Stable code. */
  error_code: SdkErrorCode | string;
}

/** Result of `createTaskSpace` / `claimTaskSpace`. `taskId` equals `name` (display only). */
export interface TaskSpaceRef {
  /** Numeric locator, unique within one daemon run, starting at 1. */
  id: number;
  /** Same as `name`; compatibility field, not a locator. */
  taskId: string;
  /** User-visible name; may repeat. */
  name: string;
}

/** Who created a Space. */
export type SpaceCreatedBy = "agent" | "user";

/** Ownership state machine values. */
export type SpaceOwnership = "agent" | "agentDelegatedToUser" | "user";

/** One entry of `listTaskSpaces().taskSpaces`. */
export interface TaskSpaceInfo extends TaskSpaceRef {
  /** Creator. User windows opened directly in Chrome are `'user'`. */
  createdBy: SpaceCreatedBy;
  /** Current owner. */
  ownership: SpaceOwnership;
  /** Profile id (always filled). */
  profileId?: string;
  /** Profile display name. */
  profileName?: string;
  /** Recent tab titles, newest first. */
  recentTabTitles: string[];
}

/** Return value of `listTaskSpaces()`. */
export interface ListTaskSpacesResult {
  /** All agent and user Spaces visible to the bridge. */
  taskSpaces: TaskSpaceInfo[];
}

/** One profile of `listProfiles()`. */
export interface SdkProfileInfo {
  /** Locator accepted by `createTaskSpace(name, profileId)`. */
  id: string;
  /** Display name; may repeat. */
  name: string;
  /** Selected when `profileId` is omitted, empty or `"default"`. */
  isDefault: boolean;
}

/** Return value of `listProfiles()`. */
export interface ListProfilesResult {
  /** Available regular profiles. */
  profiles: SdkProfileInfo[];
}

/** One tab of `listTabs()`; only tabs of the selected Space, in window order. */
export interface SdkTabInfo {
  /** 0-based position inside the Space window. */
  index: number;
  /** CDP target id. */
  targetId: string;
  /** Current URL. */
  url: string;
  /** Current title. */
  title: string;
  /** Logical active tab of the Space. */
  active: boolean;
}

/** Return value of `listTabs()`. */
export interface ListTabsResult {
  /** Tabs of the selected Space. */
  tabs: SdkTabInfo[];
}

/** Return value of `createTab(url)`; at least `targetId`. */
export interface CreateTabResult {
  /** New tab's target id; the tab becomes the Space's active tab. */
  targetId: string;
}

/** Return value of `getBrowserVersion()`. */
export interface BrowserVersionResult {
  /** Our product version (`btwin` version, not Chrome's). */
  currentVersion: string;
  /** Whether `upgrade` would install something. */
  updateAvailable: boolean;
}

/** Makes an {@link SdkErrorResult}. */
/**
 * `detail` of the `BTWIN_TASK_SPACE_USER_IN_CONTROL` result of `takeOverTaskSpace` / `claimTaskSpace` when the user was
 * still giving input at the end of the wait: control stays with the user (the SDK shows its own guidance for the code;
 * the worker adds what to do next).
 */
export const USER_STILL_ACTIVE = "user-still-active";

export function sdkError(error_code: SdkErrorCode, error: string): SdkErrorResult {
  return { error, error_code };
}

/** True when `value` is an {@link SdkErrorResult}. */
export function isSdkErrorResult(value: unknown): value is SdkErrorResult {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as SdkErrorResult).error === "string" &&
    typeof (value as SdkErrorResult).error_code === "string"
  );
}

/** Builds a coded `Error` (used for `snapshot()` rejection and transport errors). */
export function sdkCodedError(error_code: SdkErrorCode | string, message: string): SdkCodedError {
  const error = new Error(message) as SdkCodedError;
  error.error_code = error_code;
  return error;
}

/** Builds the synchronous `TypeError` for argument validation. */
export function sdkArgumentError(message: string, error_code: SdkErrorCode = "BTWIN_INVALID_ARGUMENT"): SdkCodedError {
  const error = new TypeError(message) as unknown as SdkCodedError;
  error.error_code = error_code;
  return error;
}

/**
 * Canonical messages and status strings of the SDK contract (`native-bindings-api.md` wording where it
 * documents one).
 */
export const SdkMessages = {
  /** Status of `closeTaskSpace()`. */
  closed: (id: number) => `${id} task space closed.`,
  /** Documented status of `completeTaskSpace()`. */
  completed: (id: number) => `${id} task space completed.`,
  /** Status of `handOffTaskSpace()`. */
  handedOff: (id: number) => `${id} has been handed off to the user.`,
  /** Documented status of `takeOverTaskSpace()`. */
  takenOver: (id: number) => `${id} has been taken over by the agent.`,
  /** Documented status of `setAgentTaskState()`. */
  stateUpdated: (id: number) => `${id} state updated.`,
  /** Documented status of `animationHighlightMouseToPosition()`. */
  highlightShown: (id: number) => `${id} mouse highlight shown.`,
  /** Documented `BTWIN_TASK_SPACE_NOT_SELECTED` message. */
  notSelected: () => "Task space not selected",
  /** Documented `claimTaskSpace` not-found message. */
  claimNotFound: (id: number) => `Task space not found: ${id}`,
  /** Not-found message of task-scoped calls on a missing Space. */
  doesNotExist: (id: number) =>
    `Task space ${id} does not exist. Create a new task space, or list the task spaces to reuse an existing one.`,
  /** Documented `BTWIN_PROFILE_NOT_FOUND` message. */
  profileNotFound: () => "Profile not found",
  /** Documented `BTWIN_BROWSER_UNAVAILABLE` message. */
  noBrowser: () => "No active browser",
  /** `useTaskSpace` validation message. */
  useTaskSpaceArg: () => "btwinRuntime.useTaskSpace(id) expects a numeric task space ID.\nExample: btwinRuntime.useTaskSpace(space.id)",
} as const;

/** Methods of `globalThis.btwinRuntime` that are functions (own, enumerable, writable). */
export const SDK_METHODS = [
  "useTaskSpace",
  "listTaskSpaces",
  "createTaskSpace",
  "claimTaskSpace",
  "closeTaskSpace",
  "completeTaskSpace",
  "handOffTaskSpace",
  "takeOverTaskSpace",
  "setAgentTaskState",
  "listProfiles",
  "createTab",
  "listTabs",
  "snapshot",
  "animationHighlightMouseToPosition",
  "sendCDPMessage",
  "getBrowserVersion",
] as const;

/** One of {@link SDK_METHODS}. */
export type SdkMethod = (typeof SDK_METHODS)[number];

/** Writable callback slots on `globalThis.btwinRuntime`. */
export const RUNTIME_CALLBACK_SLOTS = ["onCDPMessage", "onSendCDPMessageError"] as const;

/**
 * Methods blocked while ownership is not `agent`. `snapshot`
 * rejects; `sendCDPMessage` reports through `onSendCDPMessageError`; the rest
 * resolve `{ error: <reason key>, error_code: 'BTWIN_TASK_SPACE_USER_IN_CONTROL' }`.
 */
export const GATED_METHODS: readonly SdkMethod[] = [
  "createTab",
  "listTabs",
  "snapshot",
  "closeTaskSpace",
  "completeTaskSpace",
  "animationHighlightMouseToPosition",
  "setAgentTaskState",
  "sendCDPMessage",
];

/** Task-scoped methods that need a selected Space (`BTWIN_TASK_SPACE_NOT_SELECTED` otherwise). */
export const TASK_SCOPED_METHODS: readonly SdkMethod[] = [
  "closeTaskSpace",
  "completeTaskSpace",
  "handOffTaskSpace",
  "takeOverTaskSpace",
  "setAgentTaskState",
  "createTab",
  "listTabs",
  "snapshot",
  "animationHighlightMouseToPosition",
  "sendCDPMessage",
];

type ArgKind = "number" | "string" | "nonEmptyString" | "object";

interface ArgSpec {
  params: readonly { name: string; kind: ArgKind; optional?: boolean }[];
}

/** Parameter specs used by {@link validateSdkArgs}; shared by SdkProxy (5) and fakes. */
export const SDK_ARG_SPECS: Readonly<Record<SdkMethod, ArgSpec>> = {
  useTaskSpace: { params: [{ name: "id", kind: "number" }] },
  listTaskSpaces: { params: [] },
  createTaskSpace: {
    params: [
      { name: "name", kind: "nonEmptyString" },
      { name: "profileId", kind: "string", optional: true },
    ],
  },
  claimTaskSpace: {
    params: [
      { name: "id", kind: "number" },
      { name: "name", kind: "string", optional: true },
    ],
  },
  closeTaskSpace: { params: [] },
  completeTaskSpace: { params: [] },
  handOffTaskSpace: { params: [{ name: "message", kind: "string", optional: true }] },
  takeOverTaskSpace: { params: [] },
  setAgentTaskState: { params: [{ name: "state", kind: "string" }] },
  listProfiles: { params: [] },
  createTab: { params: [{ name: "url", kind: "string" }] },
  listTabs: { params: [] },
  snapshot: { params: [{ name: "options", kind: "object", optional: true }] },
  animationHighlightMouseToPosition: {
    params: [
      { name: "x", kind: "number" },
      { name: "y", kind: "number" },
    ],
  },
  sendCDPMessage: { params: [{ name: "message", kind: "string" }] },
  getBrowserVersion: { params: [] },
};

function matches(kind: ArgKind, value: unknown): boolean {
  switch (kind) {
    case "number":
      return typeof value === "number" && !Number.isNaN(value);
    case "string":
      return typeof value === "string";
    case "nonEmptyString":
      return typeof value === "string" && value.length > 0;
    case "object":
      return value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value));
  }
}

/**
 * Synchronous argument validation shared by every runtime implementation.
 * Throws `TypeError` with `error_code = 'BTWIN_INVALID_ARGUMENT'` on wrong count or type.
 * `undefined` for an optional trailing parameter counts as absent.
 *
 * @param method SDK method name.
 * @param args Arguments as received.
 */
export function validateSdkArgs(method: SdkMethod, args: readonly unknown[]): void {
  const spec = SDK_ARG_SPECS[method];
  const signature = `btwinRuntime.${method}(${spec.params.map((p) => (p.optional ? `${p.name}?` : p.name)).join(", ")})`;
  if (args.length > spec.params.length) {
    if (method === "useTaskSpace") throw sdkArgumentError(SdkMessages.useTaskSpaceArg());
    throw sdkArgumentError(`${signature} expects at most ${spec.params.length} argument(s), got ${args.length}.`);
  }
  spec.params.forEach((param, i) => {
    const value = args[i];
    if (value === undefined && param.optional) return;
    if (!matches(param.kind, value)) {
      if (method === "useTaskSpace") throw sdkArgumentError(SdkMessages.useTaskSpaceArg());
      const want =
        param.kind === "nonEmptyString" ? "a non-empty string" : param.kind === "object" ? "an object" : `a ${param.kind}`;
      throw sdkArgumentError(`${signature} expects ${param.name} to be ${want}.`);
    }
  });
}

/** Callback receiving raw CDP JSON (responses and events). */
export type OnCdpMessage = (payload: string) => void;
/** Callback receiving transport send failures (no CDP id). */
export type OnSendCdpMessageError = (message: string, error_code: string) => void;

/**
 * Shape of `globalThis.btwinRuntime` as the SDK sees it.
 * Every method is an own enumerable writable property; the object is not frozen.
 */
export interface SdkNativeRuntime {
  /** Local, synchronous selection; returns `id`. */
  useTaskSpace(id: number): number;
  /** Lists agent and user Spaces. */
  listTaskSpaces(): Promise<ListTaskSpacesResult>;
  /** Creates an agent Space (new window with one `about:blank` tab). */
  createTaskSpace(name: string, profileId?: string): Promise<TaskSpaceRef | SdkErrorResult>;
  /** Turns any Space into an agent Space; keeps id and tabs; does not select. */
  claimTaskSpace(id: number, name?: string): Promise<TaskSpaceRef | SdkErrorResult>;
  /** Closes the selected Space. */
  closeTaskSpace(): Promise<string | SdkErrorResult>;
  /** Leaves the window to the user (`ownership: 'user'`), same id. */
  completeTaskSpace(): Promise<string | SdkErrorResult>;
  /**
   * `agent` → `agentDelegatedToUser(manual_takeover)`. Not gated. `message`: what the
   * person should do in the browser, shown in BrowserTwin's control bar (not in the page).
   */
  handOffTaskSpace(message?: string): Promise<string | SdkErrorResult>;
  /** Back to `agent`. Not gated. */
  takeOverTaskSpace(): Promise<string | SdkErrorResult>;
  /** Stores the progress text; under user control returns the reason key (probe). */
  setAgentTaskState(state: string): Promise<string | SdkErrorResult>;
  /** Lists profiles. */
  listProfiles(): Promise<ListProfilesResult>;
  /** Opens a tab in the selected Space and makes it active. */
  createTab(url: string): Promise<CreateTabResult | SdkErrorResult>;
  /** Tabs of the selected Space. */
  listTabs(): Promise<ListTabsResult | SdkErrorResult>;
  /** Snapshot of the selected Space's active tab; rejects on error. */
  snapshot(options?: SnapshotOptions): Promise<SnapshotResult>;
  /** Virtual cursor animation. */
  animationHighlightMouseToPosition(x: number, y: number): Promise<string | SdkErrorResult>;
  /** Raw CDP send (JSON string). Throws `TypeError` only for bad argument / no channel. */
  sendCDPMessage(message: string): void;
  /** Product version and update flag. */
  getBrowserVersion(): Promise<BrowserVersionResult>;
  /** Receives raw CDP JSON. Non-function clears it. */
  onCDPMessage?: OnCdpMessage | undefined;
  /** Receives transport send failures. Non-function clears it. */
  onSendCDPMessageError?: OnSendCdpMessageError | undefined;
  /** Written by the SDK. */
  [key: string]: unknown;
}

/** Identifies one script process (or daemon-internal client) talking to the host. */
export type ClientId = string;

/** Facts about a client the host may use (ledger, waiters, logs). */
export interface SdkClientInfo {
  /** Script process PID (for logs). */
  pid?: number;
  /** `--session` id when the runtime is kept alive. */
  session?: string;
  /** CLI run id the client is serving. */
  runId?: string;
}

/** Delivery callbacks of one client; called asynchronously (event loop bounce is the caller's job). */
export interface SdkClientSink {
  /** CDP response or event for this client, raw JSON. */
  cdpMessage(payload: string): void;
  /** Transport-level send failure (no id). */
  cdpSendError(message: string, error_code: string): void;
}

/**
 * I3. Daemon-side implementation of the contract, one instance per daemon.
 * Every task-scoped call is evaluated against the Space selected by that client.
 * Argument validation already happened in the script process; implementations
 * may re-validate and resolve `BTWIN_INVALID_ARGUMENT` objects instead of throwing.
 */
export interface SdkHostService {
  /** Registers a client (script process connected). */
  openClient(clientId: ClientId, sink: SdkClientSink, info?: SdkClientInfo): void;
  /** Releases a client: detaches its CDP sessions, drops pending replies. */
  closeClient(clientId: ClientId): Promise<void>;
  /** Daemon-internal (not an SDK method): app the client's current run came from (menu bar `HostSpace.caller`). */
  setClientCaller?(clientId: ClientId, caller: string | undefined): void;
  /** Selection notification (`useTaskSpace` is local + async notice, I2 `selectSpace`). */
  useTaskSpace(clientId: ClientId, id: number): void;
  /**
   * Daemon-internal (not an SDK method): why this client's last element action could not reach its element, read
   * while the SDK was scrolling to it (`obstruction.ts`). `undefined` when nothing is known.
   */
  actionHint?(clientId: ClientId): { text: string; at: number } | undefined;
  /**
   * Daemon-internal (not an SDK method): why control of a Space is with the person when that is because
   * the BrowserTwin extension went away (the Space comes back by itself); `undefined` otherwise. The script process adds
   * it to the "user in control" error.
   */
  controlNote?(spaceId: number): string | undefined;
  /**
   * Daemon-internal (not an SDK method): runs one of the daemon's fixed read-only probes (`probe` names it) in
   * its isolated world of `targetId`, a tab of the client's selected space, while the agent has control. Rejects any
   * other probe name, and otherwise.
   */
  pageProbe?(clientId: ClientId, targetId: string, probe: string, args?: unknown): Promise<unknown>;
  /**
   * Message channel, not part of the SDK contract: `send` a message from this client (as
   * its selected space, or `agent`), or `receive` the oldest one for it (`agent` and its selected space).
   */
  channel?(clientId: ClientId, request: ChannelRequest): Promise<unknown>;
  /**
   * Daemon-internal: what the person typed in the bars of the spaces this client used
   * since the last call (and its selected space), not taken by any receiver yet; taken now. The runner adds them to
   * the end of the run's output, so an agent that does not listen still gets them with its next command.
   */
  takeBarMessages?(clientId: ClientId): { body: string; spaceId?: number }[];
  /** See {@link SdkNativeRuntime.listTaskSpaces}. */
  listTaskSpaces(clientId: ClientId): Promise<ListTaskSpacesResult>;
  /** See {@link SdkNativeRuntime.createTaskSpace}. */
  createTaskSpace(clientId: ClientId, name: string, profileId?: string): Promise<TaskSpaceRef | SdkErrorResult>;
  /** See {@link SdkNativeRuntime.claimTaskSpace}. */
  claimTaskSpace(clientId: ClientId, id: number, name?: string): Promise<TaskSpaceRef | SdkErrorResult>;
  /** See {@link SdkNativeRuntime.closeTaskSpace}. */
  closeTaskSpace(clientId: ClientId): Promise<string | SdkErrorResult>;
  /** See {@link SdkNativeRuntime.completeTaskSpace}. */
  completeTaskSpace(clientId: ClientId): Promise<string | SdkErrorResult>;
  /** See {@link SdkNativeRuntime.handOffTaskSpace}. */
  handOffTaskSpace(clientId: ClientId, message?: string): Promise<string | SdkErrorResult>;
  /** See {@link SdkNativeRuntime.takeOverTaskSpace}. */
  takeOverTaskSpace(clientId: ClientId): Promise<string | SdkErrorResult>;
  /** See {@link SdkNativeRuntime.setAgentTaskState}. */
  setAgentTaskState(clientId: ClientId, state: string): Promise<string | SdkErrorResult>;
  /** See {@link SdkNativeRuntime.listProfiles}. */
  listProfiles(clientId: ClientId): Promise<ListProfilesResult>;
  /** See {@link SdkNativeRuntime.createTab}. */
  createTab(clientId: ClientId, url: string): Promise<CreateTabResult | SdkErrorResult>;
  /** See {@link SdkNativeRuntime.listTabs}. */
  listTabs(clientId: ClientId): Promise<ListTabsResult | SdkErrorResult>;
  /** See {@link SdkNativeRuntime.snapshot}; rejects with {@link SdkCodedError}. */
  snapshot(clientId: ClientId, options?: SnapshotOptions): Promise<SnapshotResult>;
  /** See {@link SdkNativeRuntime.animationHighlightMouseToPosition}. */
  animationHighlightMouseToPosition(clientId: ClientId, x: number, y: number): Promise<string | SdkErrorResult>;
  /**
   * Raw CDP from the client. Replies go to `sink.cdpMessage`; transport failures
   * (not selected / not found / user in control / host gone) to `sink.cdpSendError`.
   */
  sendCDPMessage(clientId: ClientId, message: string): void;
  /** See {@link SdkNativeRuntime.getBrowserVersion}. */
  getBrowserVersion(clientId: ClientId): Promise<BrowserVersionResult>;
}

/** A script's channel call. */
export type ChannelRequest =
  | { op: "send"; to: string; body: string; page?: boolean }
  | { op: "receive"; from?: string; timeoutMs?: number };
