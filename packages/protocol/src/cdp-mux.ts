/**
 * I4 — CdpMux and AgentInputLog.
 *
 * One Chrome connection (pipe) is shared by many clients: script processes
 * (SDK) and daemon-internal modules. The mux rewrites ids, tracks session
 * ownership, enforces Space boundaries and runs interceptors.
 * Implemented in `packages/daemon/src/cdp`; interceptor tables are
 * registered by the daemon modules that use them.
 *
 * Frozen: only optional fields may be added.
 *
 * @module
 */

import type { ClientId } from "./sdk-host.js";
import type { SpaceId, Unsubscribe } from "./space.js";

/** CDP command as sent by a client. `id` is client-local. */
export interface CdpCommand {
  /** Client-local id (several clients may use the same value). */
  id: number;
  /** CDP method. */
  method: string;
  /** Params. */
  params?: Record<string, unknown>;
  /** Flatten-mode session. */
  sessionId?: string;
}

/** CDP error object. */
export interface CdpErrorBody {
  /** JSON-RPC style code (e.g. -32601). */
  code: number;
  /** Message. */
  message: string;
  /** Extra data. */
  data?: string;
}

/** CDP response. */
export interface CdpResponse {
  /** Same id the client sent. */
  id: number;
  /** Result on success. */
  result?: Record<string, unknown>;
  /** Error on failure. */
  error?: CdpErrorBody;
  /** Session of the command. */
  sessionId?: string;
}

/** CDP event. */
export interface CdpEvent {
  /** Event method. */
  method: string;
  /** Params. */
  params?: Record<string, unknown>;
  /** Session it came from (absent = browser target). */
  sessionId?: string;
}

/** CDP error codes the mux uses. */
export const CDP_ERROR = {
  /** Method not found / blocked. */
  METHOD_NOT_FOUND: -32601,
  /** Generic server error (Space boundary etc.). */
  SERVER_ERROR: -32000,
  /** Invalid params. */
  INVALID_PARAMS: -32602,
} as const;

/** Message of the Space-boundary error response. */
export const CDP_TARGET_NOT_IN_SPACE = "Target not in selected task space";

/** Builds Chrome's own "wasn't found" message for a blocked/unknown method. */
export function cdpMethodNotFoundMessage(method: string): string {
  return `'${method}' wasn't found`;
}

/**
 * Cookie-dump commands blocked with -32601 (S3, 9.1). `Network.getCookies` is
 * blocked only when it has no `urls` parameter.
 */
export const CDP_COOKIE_DUMP_METHODS: readonly string[] = [
  "Storage.getCookies",
  "Network.getAllCookies",
  "Network.getCookies",
];

/** Commands always rejected with -32601 for SDK clients. */
export const CDP_DENIED_METHODS: readonly string[] = [
  "Target.createBrowserContext",
  "Target.disposeBrowserContext",
  "Target.exposeDevToolsProtocol",
  "Browser.close",
  "Browser.crash",
  "Browser.crashGpuProcess",
];

/** Method prefixes always rejected for SDK clients (`Extensions.*`). */
export const CDP_DENIED_PREFIXES: readonly string[] = ["Extensions."];

/** What a client receives from the mux. Calls may be synchronous; the I2 layer bounces them. */
export interface CdpClientSink {
  /** Response or event as raw JSON (ids already restored to the client's). */
  message(payload: string): void;
  /** Transport-level failure (ownership / selection / host gone); carries no id. */
  sendError(message: string, error_code: string): void;
}

/** Kind of client. SDK clients go through Space checks, interceptors and the input humanizer. */
export type CdpClientKind = "sdk" | "internal";

/** Options of {@link CdpMux.openClient}. */
export interface CdpClientOptions {
  /** Default `'sdk'`. */
  kind?: CdpClientKind;
  /** Diagnostic label. */
  label?: string;
}

/** Handle of one client. */
export interface CdpClientHandle {
  /** Client id. */
  readonly clientId: ClientId;
  /** Sends one raw CDP command (JSON string, client-local id). */
  send(payloadJson: string): void;
  /** Sets the Space this client's commands are checked against (from `useTaskSpace`). */
  selectSpace(spaceId: SpaceId | undefined): void;
  /** Detaches every session the client owns and drops its pending replies. */
  close(): Promise<void>;
}

/** Session owned by a daemon module, separate from SDK sessions. */
export interface InternalSession {
  /** Flatten session id. */
  readonly sessionId: string;
  /** Target id. */
  readonly targetId: string;
  /** Sends a command on this session; resolves `result`, rejects with `Error` + `code`. */
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  /** Events of this session. */
  onEvent(listener: (event: CdpEvent) => void): Unsubscribe;
  /** Detaches. */
  detach(): Promise<void>;
}

/** Context handed to an interceptor. */
export interface InterceptContext {
  /** Client that sent the command. */
  clientId: ClientId;
  /** Kind of that client. */
  clientKind: CdpClientKind;
  /** Space selected by the client. */
  spaceId?: SpaceId;
  /** Command with the client's original id. */
  command: CdpCommand;
  /** Target of `command.sessionId`, if known. */
  targetId?: string;
  /** Sends a command to Chrome on behalf of the daemon (bypasses interceptors). */
  forward(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
  /** Delivers a synthetic event to this client only (e.g. dialog re-issue). */
  emitToClient(event: CdpEvent): void;
}

/** What an interceptor decided. */
export type InterceptDecision =
  /** Let it go (next interceptor, then Chrome). */
  | { kind: "pass" }
  /** Answer with this result without touching Chrome. */
  | { kind: "respond"; result: Record<string, unknown> }
  /** Answer with a CDP error. */
  | { kind: "error"; code: number; message: string }
  /** Fail through `sendError` (only ownership/selection failures). */
  | { kind: "sendError"; message: string; error_code: string }
  /** Send this command instead; the reply goes back under the original id. */
  | { kind: "replace"; method: string; params?: Record<string, unknown>; sessionId?: string };

/** Interceptor. May be async; returning `undefined` means `pass`. */
export type CdpInterceptor = (ctx: InterceptContext) => InterceptDecision | undefined | Promise<InterceptDecision | undefined>;

/** Browser event listener: every event from Chrome before per-client routing. */
export type BrowserEventListener = (event: CdpEvent) => void;

/**
 * I4. Multiplexer over one Chrome connection.
 */
export interface CdpMux {
  /** Opens a client. `clientId` must be unique among open clients. */
  openClient(clientId: ClientId, sink: CdpClientSink, options?: CdpClientOptions): CdpClientHandle;
  /** Attaches a daemon-internal flatten session to `targetId` (never `Runtime.enable`d by the mux). */
  internalSession(targetId: string): Promise<InternalSession>;
  /**
   * Gate awaited around every agent `Input.*` command to a tab (`before` with the tab's target id, `after` once
   * answered); `undefined` clears it. Used by the input shield. Optional for test doubles.
   */
  setInputGate?(gate: { closedBy(tabTargetId: string): string | undefined; closeAfter(tabTargetId: string): boolean; guard?(tabTargetId: string, on: boolean): Promise<void>; ready?(tabTargetId: string): Promise<void> | undefined } | undefined): void;
  /**
   * Registers an interceptor for SDK clients. `method` is exact (`Target.activateTarget`)
   * or a domain wildcard (`btwinAutomation.*`). Interceptors run in registration order.
   * @returns Function that removes it.
   */
  registerInterceptor(method: string, handler: CdpInterceptor): Unsubscribe;
  /** Observes every event Chrome sends (with `sessionId`). */
  onBrowserEvent(listener: BrowserEventListener): Unsubscribe;
  /** Owner of a session (SDK or internal client), or `undefined`. */
  sessionOwner(sessionId: string): ClientId | undefined;
  /** Target of a session, or `undefined`. */
  sessionTarget(sessionId: string): string | undefined;
  /** Daemon-level command to the browser target (bypasses interceptors). */
  browserCall(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
  /**
   * Agent input the daemon itself sends on an SDK session (bypasses interceptors, but goes through the input
   * dispatcher like the SDK's own `Input.*`: humanized, serialized per target, logged as agent input, cut by a
   * take-over). Resolves with the reply; `transportError` carries an `BTWIN_*` code (interrupted, user in control).
   * Optional: muxes without an input dispatcher omit it.
   */
  agentInput?(
    method: string,
    params: Record<string, unknown>,
    sessionId: string,
  ): Promise<{ result?: unknown; error?: { code?: number; message?: string }; transportError?: { message: string; error_code: string } }>;
  /** Closes every client; the connection itself belongs to ChromeHost. */
  dispose(): Promise<void>;
}

/** Kind of an agent input record. */
export type AgentInputKind = "mouse" | "key" | "wheel" | "text";

/** One CDP input the daemon actually sent for the agent (after humanizing). */
export interface AgentInputRecord {
  /** Tab. */
  targetId: string;
  /** Kind. */
  kind: AgentInputKind;
  /** CDP `type` (`mousePressed`, `keyDown`, `mouseWheel`, `insertText` …). */
  type: string;
  /** CSS x. */
  x?: number;
  /** CSS y. */
  y?: number;
  /** `key` of key events. */
  key?: string;
  /** `code` of key events. */
  code?: string;
  /** Epoch ms when sent to Chrome. */
  sentAt: number;
  /** Epoch ms when Chrome answered (`undefined` while pending). */
  ackAt?: number;
  /** `true` for humanizer-generated intermediate events, `false` for the SDK's own command. */
  synthesized: boolean;
}

/**
 * I4. Ring buffer of agent inputs. Written by the humanizer (4), read by the
 * InputWatcher (8) to tell agent input from user input.
 */
export interface AgentInputLog {
  /** Appends a record; returns it (callers may set `ackAt` later via {@link AgentInputLog.ack}). */
  append(record: AgentInputRecord): AgentInputRecord;
  /** Sets `ackAt` on a record previously appended. */
  ack(record: AgentInputRecord, ackAt: number): void;
  /** Records for `targetId` with `sentAt >= sinceMs` (epoch ms), oldest first. */
  query(targetId: string, sinceMs: number): AgentInputRecord[];
}

/** Matching tolerance for agent-input reconciliation. */
export const AGENT_INPUT_MATCH = {
  /** Coordinate tolerance in CSS px. */
  pixelTolerance: 2,
  /** Grace after `ackAt` in ms. */
  afterAckMs: 150,
} as const;

/** Environment switch that disables the humanizer (diagnostics only). */
export const WWT_INPUT_ENV = "WWT_INPUT";
