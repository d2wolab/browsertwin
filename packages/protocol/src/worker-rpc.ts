/**
 * I2 — script process ↔ daemon RPC.
 *
 * Carried over the `child_process.fork` IPC channel with `serialization: 'advanced'`
 * (structured clone; no framing needed). The script process hosts SdkProxy as
 * `globalThis.btwinRuntime`; the daemon side forwards to SdkHostService (I3) and CdpMux (I4).
 * Implemented by the CLI and the worker.
 *
 * Frozen: only optional fields / new message types may be added.
 *
 * @module
 */

import type { SdkMethod } from "./sdk-host.js";

/** Version string exchanged in `workerReady`. */
export const WORKER_RPC_PROTO = "wwt-worker/1";

/** Script → daemon: one SDK method call (all methods except `useTaskSpace`/`sendCDPMessage`). */
export interface SdkCallMessage {
  type: "sdkCall";
  /** Per-process increasing id. */
  callId: number;
  /** Method name. */
  method: SdkMethod;
  /** Arguments, already validated in-process. */
  args: unknown[];
}

/** Daemon → script: resolved value (including `{error, error_code}` objects). */
export interface SdkResultMessage {
  type: "sdkResult";
  /** Matching call. */
  callId: number;
  /** Value to resolve with. */
  value: unknown;
}

/** Daemon → script: reject with `Error(message)` + `error_code` (snapshot, host failures). */
export interface SdkRejectMessage {
  type: "sdkReject";
  /** Matching call. */
  callId: number;
  /** Error message. */
  message: string;
  /** Stable code. */
  error_code: string;
}

/** Script → daemon: raw CDP command, JSON string unchanged. */
export interface CdpSendMessage {
  type: "cdpSend";
  /** JSON as passed to `btwinRuntime.sendCDPMessage`. */
  payload: string;
}

/** Daemon → script: raw CDP response/event, delivered to `onCDPMessage` via `setImmediate`. */
export interface CdpMessageMessage {
  type: "cdpMessage";
  /** Raw JSON. */
  payload: string;
}

/** Daemon → script: transport failure, delivered to `onSendCDPMessageError`. */
export interface CdpSendErrorMessage {
  type: "cdpSendError";
  /** Message. */
  message: string;
  /** Stable code. */
  error_code: string;
}

/** Script → daemon: `useTaskSpace(id)` happened locally (fire and forget, ordered before later sends). */
export interface SelectSpaceMessage {
  type: "selectSpace";
  /** Selected Space id. */
  spaceId: number;
}

/** Script → daemon: process booted (and preloaded the default SDK). */
export interface WorkerReadyMessage {
  type: "workerReady";
  /** {@link WORKER_RPC_PROTO}. */
  proto: string;
  /** Process id. */
  pid: number;
  /** SDK entry preloaded, if any. */
  sdkPath?: string;
}

/** Daemon → script: execute a script file. */
export interface RunScriptMessage {
  type: "runScript";
  /** Run id (I1). */
  runId: string;
  /** Absolute `.mjs` file written by the daemon. */
  file: string;
  /** SDK entry to import before the script. */
  sdkPath: string;
  /** cwd for the script. */
  cwd: string;
  /** `process.argv` tail. */
  argv: string[];
  /** `--session` id (print last expression value, keep process). */
  session?: string;
  /** Output mode. */
  output?: "stream" | "buffered";
}

/** Script → daemon: one output chunk (when not using the inherited pipes). */
export interface RunOutputMessage {
  type: "runOutput";
  /** Run id. */
  runId: string;
  /** Stream. */
  stream: "stdout" | "stderr";
  /** Text. */
  chunk: string;
}

/** Script → daemon: script settled. */
export interface RunDoneMessage {
  type: "runDone";
  /** Run id. */
  runId: string;
  /** Exit code the CLI should use. */
  code: number;
  /** Error summary (also printed to stderr). */
  error?: { message: string; stack?: string; error_code?: string };
}

/**
 * Script → daemon: why the last element action of this client could not reach its element (`obstruction.ts`).
 * Asked only after an action failed with "is not visible in the viewport" (the SDK's give-up text when its own
 * time ran out). Not part of the SDK contract: the worker uses it to make that error text name the cause.
 */
export interface ActionHintRequestMessage {
  type: "actionHint";
  /** Per-process increasing id (own counter). */
  callId: number;
}

/** Daemon → script: the answer to {@link ActionHintRequestMessage}. */
export interface ActionHintResultMessage {
  type: "actionHintResult";
  callId: number;
  /** Text that replaces "element is not visible in the viewport"; absent = keep the SDK's. */
  text?: string;
  /** Epoch ms when the daemon read it (the worker ignores a hint older than the failed action). */
  at?: number;
}

/**
 * Script → daemon: which task spaces this run's agent made. The worker asks before `taskSpace("<name>")`
 * reopens a space by name: only a space made under the same agent key is reopened; any other gets a new space.
 * Not part of the SDK contract.
 */
export interface SpaceOwnersRequestMessage {
  type: "spaceOwners";
  /** Per-process increasing id (own counter). */
  callId: number;
}

/** Daemon → script: the answer to {@link SpaceOwnersRequestMessage}. */
export interface SpaceOwnersResultMessage {
  type: "spaceOwnersResult";
  callId: number;
  /** Ids (with their names) of spaces made under this run's agent key; empty when the run has no key. */
  mine: { id: number; name: string }[];
}

/** The fixed read-only probes a script may ask for (sources in the daemon, `sdk-host/page-probes.ts`). */
export const PAGE_PROBE_KINDS = ["state", "block", "layers"] as const;
/** One of {@link PAGE_PROBE_KINDS}: `state` (URL, windows, list counts, error text, focus), `block` (HTTP status, title, first text), `layers` (what covers the page). */
export type PageProbeKind = (typeof PAGE_PROBE_KINDS)[number];
/**
 * Read probes that take JSON arguments (sources in `read-probes.ts`): `tables`, `pairs` (structured readers), `text` (MCP light read), `ref` (lookups that explain a failed ref),
 * `quiet` (smart settle: numbers only, `settle.ts`; the daemon adds what it sees of the network).
 */
export const READ_PROBE_KINDS = ["tables", "pairs", "text", "ref", "quiet"] as const;
/** One of {@link READ_PROBE_KINDS}. */
export type ReadProbeKind = (typeof READ_PROBE_KINDS)[number];

/**
 * Script → daemon: run one of the daemon's fixed read-only probes in its own isolated world of one tab (the
 * action change report). The script names the probe; it never sends code (the daemon's internal session does not
 * pass the CDP guard). The daemon's tab session keeps the SDK's refs valid and is not stall-watched. Only a tab of
 * the client's selected space, and only while the agent has control. Not part of the SDK contract.
 */
export interface PageProbeRequestMessage {
  type: "pageProbe";
  /** Per-process increasing id (own counter). */
  callId: number;
  /** The page's target id (`page.targetId`). */
  targetId: string;
  /** Which probe. Anything else is refused. */
  probe: PageProbeKind | ReadProbeKind;
  /** Read probes only: plain JSON arguments, checked key by key by the daemon (`readProbeExpression`). */
  args?: Record<string, unknown>;
}

/** Daemon → script: the answer to {@link PageProbeRequestMessage}. */
export interface PageProbeResultMessage {
  type: "pageProbeResult";
  callId: number;
  /** The expression's value (JSON-like). */
  value?: unknown;
  /** Why there is no value (not in the selected space, user in control, evaluation failed). */
  error?: string;
}

/** Script → daemon: why control of a Space is with the person, if it is the extension's doing. */
export interface ControlNoteRequestMessage {
  type: "controlNote";
  /** Per-process increasing id (own counter). */
  callId: number;
  spaceId: number;
}

/** Daemon → script: the answer to {@link ControlNoteRequestMessage}. */
export interface ControlNoteResultMessage {
  type: "controlNoteResult";
  callId: number;
  text?: string;
}

/** Every script → daemon message. */
export type WorkerToDaemon =
  | SdkCallMessage
  | CdpSendMessage
  | SelectSpaceMessage
  | WorkerReadyMessage
  | RunOutputMessage
  | RunDoneMessage
  | ActionHintRequestMessage
  | SpaceOwnersRequestMessage
  | ControlNoteRequestMessage
  | PageProbeRequestMessage
  | ChannelRequestMessage;

/** Every daemon → script message. */
export type DaemonToWorker =
  | SdkResultMessage
  | SdkRejectMessage
  | CdpMessageMessage
  | CdpSendErrorMessage
  | RunScriptMessage
  | ActionHintResultMessage
  | SpaceOwnersResultMessage
  | ControlNoteResultMessage
  | PageProbeResultMessage
  | ChannelResultMessage;

/**
 * Environment variables the daemon sets for script processes (the caller's
 * environment is not forwarded).
 */
export const WORKER_ENV = {
  /** SDK state dir (ledgers, downloads), under the BrowserTwin data root. */
  stateDir: "BTWIN_STATE_DIR",
  /** Output mode override (`buffered`). */
  output: "WWT_OUTPUT",
  /** Server name the daemon serves. */
  serverName: "WWT_SERVER_NAME",
} as const;

/** Script → daemon: a `channel.send` / `channel.receive` call. Not part of the SDK contract. */
export interface ChannelRequestMessage {
  type: "channel";
  callId: number;
  request: import("./sdk-host.js").ChannelRequest;
}

/** Daemon → script: the answer to {@link ChannelRequestMessage}. */
export interface ChannelResultMessage {
  type: "channelResult";
  callId: number;
  value?: unknown;
  error?: string;
}
