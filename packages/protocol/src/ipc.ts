/**
 * I1 — CLI ↔ daemon frames on the local socket (Windows named pipe, macOS UDS).
 *
 * Wire format of every frame: `[u8 kind][u32 LE length][payload]`.
 * - kind {@link FRAME_KIND.JSON} (`0x4A`, "J"): payload is UTF-8 JSON (one message object).
 * - kind {@link FRAME_KIND.BINARY} (`0x42`, "B"): payload is binary (host API screen frames, I11).
 *
 * After `hello{client:'cli'}` the connection carries the command channel below;
 * after `hello{client:'hostapi'}` it carries I11 (JSON-RPC 2.0 + binary frames).
 * Implemented by the CLI, the daemon IPC and the host API.
 *
 * Frozen: only optional fields / new message types may be added.
 *
 * @module
 */
import { createHmac } from "node:crypto";

/** Protocol id sent in `hello.proto`. */
export const IPC_PROTO = "wwt-ipc/1";

/** Frame kind byte. */
export const FRAME_KIND = {
  /** UTF-8 JSON payload. */
  JSON: 0x4a,
  /** Binary payload. */
  BINARY: 0x42,
} as const;

/** Header size: kind byte + u32 length. */
export const FRAME_HEADER_BYTES = 5;

/** Largest accepted payload: 64 MiB script (reference limit) + 1 MiB envelope. */
export const MAX_FRAME_BYTES = 65 * 1024 * 1024;

/** Largest script accepted by `run`. */
export const MAX_SCRIPT_BYTES = 64 * 1024 * 1024;

/** Which channel a connection carries. */
export type IpcClientKind = "cli" | "hostapi";

/** First frame on every connection. */
export interface HelloRequest {
  type: "hello";
  /** {@link IPC_PROTO}. */
  proto: string;
  /** Contents of the daemon token file (I10 `tokenFile`). */
  token: string;
  /** Channel to switch to. */
  client: IpcClientKind;
  /** Client product version. */
  version?: string;
  /**
   * Random challenge (16 to 64 hex characters). The daemon answers with {@link WelcomeResponse.proof}, so the client
   * knows it reached the daemon that holds the token before it sends a script.
   */
  nonce?: string;
}

/** Daemon answer to a valid hello. A bad token gets `error{code:'AUTH'}` and the socket closes. */
export interface WelcomeResponse {
  type: "welcome";
  /** {@link IPC_PROTO}. */
  proto: string;
  /** Daemon PID (= SDK ledger parent PID of every script process). */
  daemonPid: number;
  /** Daemon version. */
  version: string;
  /** {@link serverProof} of the hello's `nonce`, when it sent one. */
  proof?: string;
}

/** Valid {@link HelloRequest.nonce}. */
export const NONCE_PATTERN = /^[0-9a-f]{16,64}$/;

/** The daemon's answer to a hello nonce: HMAC-SHA256 over a fixed label and the nonce, keyed with the token (hex). */
export function serverProof(token: string, nonce: string): string {
  return createHmac("sha256", token).update(`btwin-daemon\u0000${nonce}`).digest("hex");
}

/** Run a script (`btwin nodejs`). Exactly one of `code` / `file`. */
export interface RunRequest {
  type: "run";
  /** Client-chosen id, unique per connection. */
  runId: string;
  /** Script source (stdin or `-e`). */
  code?: string;
  /** Absolute path of a script file (positional argument). */
  file?: string;
  /** `--sdk-path` override. */
  sdkPath?: string;
  /** `--session <id>`. */
  session?: string;
  /**
   * `--new-session`: the daemon picks an unused session id, says it on stderr
   * (`btwin: new session <id> ...`) and runs the script in that new kept runtime.
   * Never together with `session`.
   */
  newSession?: boolean;
  /**
   * Who runs the script, for `taskSpace("<name>")`: `id` is a hash of `BTWIN_AGENT_ID` (never the
   * value), `pid` the CLI's process id (the daemon walks up from it to the nearest process that is not a shell).
   */
  agent?: { id?: string; pid?: number };
  /** `--timeout-ms` (only meaningful with `session` or `newSession`). */
  timeoutMs?: number;
  /** Caller cwd (becomes the script's cwd). */
  cwd: string;
  /** App the CLI was run from, when it can tell (`WWT_CALLER`, Claude Code's environment); shown by the menu bar. */
  caller?: string;
  /** Remaining argv for the script. */
  argv: string[];
  /** stdout is a TTY. */
  tty: boolean;
  /** Output mode (`WWT_OUTPUT`): `stream` (default) or `buffered`. */
  output?: "stream" | "buffered";
  /**
   * Run in a restricted Node.js process (Node permission model: no child processes, no worker threads, no native
   * addons, reads only of BrowserTwin's own files, writes only to a temporary folder). `btwin mcp` sends it for every
   * script unless the user allowed arbitrary code. Ignores `sdkPath`.
   */
  restricted?: boolean;
  /**
   * `false`: the CLI's stderr goes nowhere an agent reads (`/dev/null`), so the daemon leaves the person's
   * unread bar messages for the next run or `btwin listen` instead of printing them after the run. Absent = `true`.
   */
  barMessages?: boolean;
}

/** Abort a run (CLI got SIGINT / was killed). */
export interface CancelRequest {
  type: "cancel";
  /** Run to cancel. */
  runId: string;
}

/** `btwin skill`: answered without Chrome. */
export interface SkillRequest {
  type: "skill";
  /** Run id for the output frames. */
  runId: string;
  /** `--sdk-path` override. */
  sdkPath?: string;
}

/** `btwin import …` (argv as typed after `import`). */
export interface ImportRequest {
  type: "import";
  /** Run id for the output frames. */
  runId: string;
  /** Arguments after `import`. */
  argv: string[];
}

/** Our extension commands (`window show`, `profile delete`, …). */
export interface CommandRequest {
  type: "command";
  /** Run id for the output frames. */
  runId: string;
  /** Command name, e.g. `window.show`, `profile.delete`. */
  name: string;
  /** Parsed arguments. */
  args: Record<string, unknown>;
}

/** Daemon status query. */
export interface StatusRequest {
  type: "status";
}

/** Ask the daemon to exit (refused while Spaces exist unless `force`). */
export interface ShutdownRequest {
  type: "shutdown";
  /** Exit even with Spaces open. */
  force?: boolean;
}

/** Every CLI → daemon message. */
export type IpcRequest =
  | HelloRequest
  | RunRequest
  | CancelRequest
  | SkillRequest
  | ImportRequest
  | CommandRequest
  | StatusRequest
  | ShutdownRequest;

/** Script/command stdout bytes, UTF-8. */
export interface StdoutFrame {
  type: "stdout";
  /** Run. */
  runId: string;
  /** Text chunk (may split lines). */
  chunk: string;
}

/** Script/command stderr bytes, UTF-8. */
export interface StderrFrame {
  type: "stderr";
  /** Run. */
  runId: string;
  /** Text chunk. */
  chunk: string;
}

/** End of a run. The CLI exits with `code`. */
export interface ExitFrame {
  type: "exit";
  /** Run. */
  runId: string;
  /** Exit code (0 ok, 1 script error, 2 usage). */
  code: number;
  /** e.g. `BTWIN_DEADLINE`, `cancelled`, `daemon-shutdown`. */
  reason?: string;
  /**
   * `error_code` of the error that ended the script (e.g. `BTWIN_TASK_SPACE_USER_IN_CONTROL`), when it had one.
   * Structured, so callers (the MCP server) never have to match it in output that page text can forge.
   */
  errorCode?: string;
}

/** Connection-level error. */
export interface ErrorFrame {
  type: "error";
  /** `AUTH`, `PROTO`, `BAD_REQUEST`, `BUSY`, `INTERNAL`. */
  code: string;
  /** Message. */
  message: string;
  /** Related run, if any. */
  runId?: string;
}

/** Answer to `status`. */
export interface StatusResponse {
  type: "status";
  /** Daemon PID. */
  daemonPid: number;
  /** Daemon version. */
  version: string;
  /** Server name. */
  serverName: string;
  /** Open Spaces. */
  spaces: number;
  /** Running script processes. */
  runs: number;
  /** Running Chrome instances by profile. */
  chrome: { profileId: string; pid: number; version: string }[];
}

/** Every daemon → CLI message. */
export type IpcResponse = WelcomeResponse | StdoutFrame | StderrFrame | ExitFrame | ErrorFrame | StatusResponse;

/** One decoded frame. */
export type DecodedFrame = { kind: "json"; value: unknown } | { kind: "binary"; data: Buffer };

/**
 * Encodes a JSON message as one frame.
 * @throws RangeError above {@link MAX_FRAME_BYTES}.
 */
export function encodeJsonFrame(message: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  return encodeFrame(FRAME_KIND.JSON, payload);
}

/** Encodes a binary frame. */
export function encodeBinaryFrame(data: Uint8Array): Buffer {
  return encodeFrame(FRAME_KIND.BINARY, data);
}

function encodeFrame(kind: number, payload: Uint8Array): Buffer {
  if (payload.length > MAX_FRAME_BYTES) {
    throw new RangeError(`frame too large: ${payload.length} bytes`);
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
  frame.writeUInt8(kind, 0);
  frame.writeUInt32LE(payload.length, 1);
  frame.set(payload, FRAME_HEADER_BYTES);
  return frame;
}

/**
 * Incremental decoder: feed socket chunks, get whole frames.
 * Throws on an unknown kind or an oversized length (the connection must be closed).
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  /**
   * Appends bytes and returns every complete frame.
   * @param chunk Bytes from the socket.
   */
  push(chunk: Uint8Array): DecodedFrame[] {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: DecodedFrame[] = [];
    while (this.buffer.length >= FRAME_HEADER_BYTES) {
      const kind = this.buffer.readUInt8(0);
      const length = this.buffer.readUInt32LE(1);
      if (kind !== FRAME_KIND.JSON && kind !== FRAME_KIND.BINARY) {
        throw new Error(`unknown frame kind 0x${kind.toString(16)}`);
      }
      if (length > MAX_FRAME_BYTES) throw new RangeError(`frame too large: ${length} bytes`);
      if (this.buffer.length < FRAME_HEADER_BYTES + length) break;
      const payload = this.buffer.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length);
      this.buffer = this.buffer.subarray(FRAME_HEADER_BYTES + length);
      if (kind === FRAME_KIND.JSON) {
        frames.push({ kind: "json", value: JSON.parse(payload.toString("utf8")) });
      } else {
        frames.push({ kind: "binary", data: Buffer.from(payload) });
      }
    }
    return frames;
  }

  /** Bytes buffered but not yet a full frame. */
  get pending(): number {
    return this.buffer.length;
  }
}

/** CLI exit codes. */
export const CLI_EXIT = {
  /** Success. */
  OK: 0,
  /** Script threw / non-zero script exit. */
  SCRIPT_ERROR: 1,
  /** Usage error / unknown command. */
  USAGE: 2,
} as const;

/** Valid `--session` id: 1–64 chars of `a-z0-9-`, first alphanumeric. */
export const SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** `--timeout-ms` bounds and default. */
export const SESSION_TIMEOUT_MS = { min: 1, max: 600000, default: 60000 } as const;

/** A kept `--session` runtime with no script for this long is stopped (its next call says it was rebuilt). */
export const SESSION_IDLE_MS = 30 * 60_000;
