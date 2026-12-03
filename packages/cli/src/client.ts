/**
 * I1 client: connects to the daemon socket, authenticates with the token file, and
 * exchanges frames. Built-in modules only (the CLI ships as a single executable).
 * @module
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createConnection } from "node:net";
import type { Socket } from "node:net";

import { FrameDecoder, IPC_PROTO, encodeJsonFrame, serverProof } from "@wwt/protocol/ipc";
import type { IpcRequest, IpcResponse, WelcomeResponse } from "@wwt/protocol/ipc";

/** Connection failure with a stable reason. */
function proofMatches(expected: string, given: unknown): boolean {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}

/**
 * POSIX: why `socketPath` must not be used (its folder is not this user's own 0700 folder, or the socket belongs to
 * someone else), or `undefined`. A missing socket is fine (nothing listens; the caller starts a daemon). Windows: the
 * pipe's ACL is set by the daemon (always `undefined` here).
 */
export function unsafeSocket(socketPath: string): string | undefined {
  if (process.platform === "win32" || typeof process.getuid !== "function") return undefined;
  const uid = process.getuid();
  try {
    const d = lstatSync(dirname(socketPath));
    if (d.isSymbolicLink() || !d.isDirectory()) return `${dirname(socketPath)} is not a folder`;
    if (d.uid !== uid) return `${dirname(socketPath)} belongs to uid ${d.uid}`;
    if ((d.mode & 0o077) !== 0) return `${dirname(socketPath)} is open to other users (mode ${(d.mode & 0o777).toString(8)})`;
  } catch {
    return undefined;
  }
  try {
    const st = lstatSync(socketPath);
    if (st.uid !== uid) return `${socketPath} belongs to uid ${st.uid}`;
  } catch {
    // no socket yet
  }
  return undefined;
}

export class IpcConnectError extends Error {
  constructor(
    message: string,
    /** `unreachable` (nothing listening), `auth`, `proto`, `token` (token file unreadable), `timeout`. */
    readonly reason: "unreachable" | "auth" | "proto" | "token" | "timeout",
  ) {
    super(message);
    this.name = "IpcConnectError";
  }
}

/** One authenticated connection to the daemon. */
export class IpcClient {
  /** Daemon facts from `welcome`. */
  welcome!: WelcomeResponse;
  private readonly decoder = new FrameDecoder();
  private listeners: ((message: IpcResponse) => void)[] = [];
  private closeListeners: ((error?: Error) => void)[] = [];
  private closedFlag = false;

  private constructor(private readonly socket: Socket) {}

  /**
   * Connects and performs `hello`.
   * @param socketPath Pipe name / socket path (I10 `socketPath`).
   * @param tokenFile Token file path (I10 `tokenFile`).
   * @param version Client version for `hello`.
   * @param timeoutMs Give up after this long.
   */
  static async connect(socketPath: string, tokenFile: string, version: string, timeoutMs = 3000): Promise<IpcClient> {
    // Before the token leaves this process: the socket must sit in this user's own 0700 folder and belong to this user.
    const unsafe = unsafeSocket(socketPath);
    if (unsafe) throw new IpcConnectError(`refusing to connect: ${unsafe}`, "auth");
    let token: string;
    try {
      token = readFileSync(tokenFile, "utf8").trim();
    } catch (error) {
      throw new IpcConnectError(`cannot read the daemon token (${(error as NodeJS.ErrnoException).code ?? "error"}): ${tokenFile}`, "token");
    }
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = createConnection(socketPath);
      const timer = setTimeout(() => {
        s.destroy();
        reject(new IpcConnectError("timed out connecting to the daemon", "timeout"));
      }, timeoutMs);
      s.once("connect", () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(new IpcConnectError(`cannot reach the daemon (${error.code ?? error.message})`, "unreachable"));
      });
    });
    const client = new IpcClient(socket);
    socket.setNoDelay(true);
    socket.on("data", (chunk) => client.onData(chunk));
    socket.on("error", (error) => client.onClose(error));
    socket.on("close", () => client.onClose());
    const nonce = randomBytes(16).toString("hex");
    client.send({ type: "hello", proto: IPC_PROTO, token, client: "cli", version, nonce });
    client.welcome = await new Promise<WelcomeResponse>((resolve, reject) => {
      const timer = setTimeout(() => reject(new IpcConnectError("daemon did not answer hello", "timeout")), timeoutMs);
      const off = client.subscribe((message) => {
        if (message.type === "welcome") {
          clearTimeout(timer);
          off();
          // A daemon that answers the challenge must answer it right; an older daemon (no proof) is accepted, the
          // socket checks above having passed.
          if (message.proof !== undefined && !proofMatches(serverProof(token, nonce), message.proof)) {
            reject(new IpcConnectError("the daemon could not prove it holds the token", "auth"));
            return;
          }
          resolve(message);
        } else if (message.type === "error") {
          clearTimeout(timer);
          off();
          reject(new IpcConnectError(`daemon refused the connection: ${message.message}`, message.code === "AUTH" ? "auth" : "proto"));
        }
      });
      client.onClosed(() => {
        clearTimeout(timer);
        reject(new IpcConnectError("daemon closed the connection", "unreachable"));
      });
    }).catch((error) => {
      socket.destroy();
      throw error;
    });
    return client;
  }

  /**
   * Like {@link connect}, but a busy PC does not kill the call: short attempts, retried on
   * `timeout` (the daemon accepted late or answered `hello` late) until `totalMs` has passed.
   * Other failures (nothing listening, bad token, protocol) are returned at once, so callers keep
   * their own launch / retry logic for those.
   * @param attemptMs Per-attempt limit (default 1500).
   * @param totalMs Overall limit (default 15000).
   */
  static async connectPatiently(socketPath: string, tokenFile: string, version: string, attemptMs = 1500, totalMs = 15000): Promise<IpcClient> {
    const deadline = Date.now() + totalMs;
    for (;;) {
      try {
        return await IpcClient.connect(socketPath, tokenFile, version, attemptMs);
      } catch (error) {
        if (!(error instanceof IpcConnectError) || error.reason !== "timeout" || Date.now() + 50 >= deadline) throw error;
      }
    }
  }

  /** Sends one request. */
  send(request: IpcRequest | Record<string, unknown>): void {
    if (this.closedFlag) return;
    this.socket.write(encodeJsonFrame(request));
  }

  /** Subscribes to every response; returns the unsubscribe function. */
  subscribe(listener: (message: IpcResponse) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  /** Called once when the connection ends (error is set on a transport failure). */
  onClosed(listener: (error?: Error) => void): void {
    if (this.closedFlag) listener();
    else this.closeListeners.push(listener);
  }

  /** Ends the connection. */
  close(): void {
    this.socket.end();
    this.socket.destroy();
  }

  private onData(chunk: Buffer): void {
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      this.onClose(error as Error);
      this.socket.destroy();
      return;
    }
    for (const frame of frames) {
      if (frame.kind !== "json") continue;
      for (const listener of [...this.listeners]) listener(frame.value as IpcResponse);
    }
  }

  private onClose(error?: Error): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    for (const listener of this.closeListeners.splice(0)) listener(error);
  }
}
