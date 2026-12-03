/**
 * I1 server: framed JSON over a Windows named pipe / Unix socket, token-authenticated.
 *
 * Connection life: `hello{proto, token, client}` → `welcome` → request/response frames.
 * A wrong token or protocol gets `error{AUTH|PROTO}` and the socket closes. Only the
 * first frame may be `hello`; nothing else is processed before it.
 *
 * @module
 */

import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { dirname } from "node:path";

import { FrameDecoder, IPC_PROTO, NONCE_PATTERN, encodeBinaryFrame, encodeJsonFrame, serverProof } from "@wwt/protocol";
import type { HelloRequest, IpcClientKind, IpcRequest, IpcResponse } from "@wwt/protocol";

import { assertPrivateDir, ensurePrivateDir, tokensEqual } from "./security.js";

/** One authenticated connection as handlers see it. */
export interface IpcConnection {
  /** Channel chosen in `hello`. */
  readonly client: IpcClientKind;
  /** Client version from `hello`. */
  readonly clientVersion?: string;
  /** Sends a JSON response. */
  send(message: IpcResponse | Record<string, unknown>): void;
  /** Sends a binary frame (host API). */
  sendBinary(data: Uint8Array): void;
  /** Registers the request handler (after `hello`). */
  onRequest(listener: (request: IpcRequest | Record<string, unknown>) => void): void;
  /** Registers a binary frame handler. */
  onBinary(listener: (data: Buffer) => void): void;
  /** Registers a close listener (client went away or server closed). */
  onClose(listener: () => void): void;
  /** True while the socket is open. */
  readonly open: boolean;
  /** Closes the connection. */
  close(): void;
}

/** Options of {@link IpcServer}. */
export interface IpcServerOptions {
  /** Pipe name (win32) or socket path. */
  socketPath: string;
  /** Token every `hello` must carry. */
  token: string;
  /** Daemon version for `welcome`. */
  version: string;
  /** Daemon PID for `welcome` (default `process.pid`). */
  daemonPid?: number;
  /** Called for each authenticated connection. */
  onConnection(connection: IpcConnection): void;
  /** Diagnostics sink. */
  log?(line: string): void;
}

/** Thrown by {@link IpcServer.listen} when another live daemon already owns the socket. */
export class SocketInUseError extends Error {
  constructor(readonly socketPath: string) {
    super(`another daemon is already listening on ${socketPath}`);
    this.name = "SocketInUseError";
  }
}

/** Probes whether something accepts connections on `socketPath`. */
export function probeSocket(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    const done = (alive: boolean): void => {
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

class Connection implements IpcConnection {
  client: IpcClientKind = "cli";
  clientVersion?: string;
  open = true;
  private requestListener?: (request: IpcRequest | Record<string, unknown>) => void;
  private binaryListener?: (data: Buffer) => void;
  private readonly closeListeners: (() => void)[] = [];

  constructor(readonly socket: Socket) {}

  send(message: IpcResponse | Record<string, unknown>): void {
    if (!this.open) return;
    this.socket.write(encodeJsonFrame(message));
  }
  sendBinary(data: Uint8Array): void {
    if (!this.open) return;
    this.socket.write(encodeBinaryFrame(data));
  }
  onRequest(listener: (request: IpcRequest | Record<string, unknown>) => void): void {
    this.requestListener = listener;
  }
  onBinary(listener: (data: Buffer) => void): void {
    this.binaryListener = listener;
  }
  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }
  close(): void {
    this.socket.end();
    this.socket.destroy();
  }
  dispatch(request: IpcRequest | Record<string, unknown>): void {
    this.requestListener?.(request);
  }
  dispatchBinary(data: Buffer): void {
    this.binaryListener?.(data);
  }
  closed(): void {
    if (!this.open) return;
    this.open = false;
    for (const listener of this.closeListeners) listener();
  }
}

/** Framed, authenticated local IPC server. */
export class IpcServer {
  private server?: Server;
  private readonly connections = new Set<Connection>();

  constructor(private readonly options: IpcServerOptions) {}

  /**
   * Starts listening. POSIX: the socket folder is made private (0700), a stale socket file
   * is removed after a failed probe, and the socket file is chmod 0600 right after listen.
   * @throws SocketInUseError when a live daemon owns the address.
   */
  async listen(): Promise<void> {
    const { socketPath } = this.options;
    const isPipe = process.platform === "win32";
    if (!isPipe) {
      // Fails (instead of listening) when the folder is not this user's own 0700 folder: in the shared /tmp fallback
      // another user could have created it first and would then see, or replace, the socket.
      ensurePrivateDir(dirname(socketPath));
      assertPrivateDir(dirname(socketPath));
      if (existsSync(socketPath)) {
        if (await probeSocket(socketPath)) throw new SocketInUseError(socketPath);
        unlinkSync(socketPath);
      }
    } else if (await probeSocket(socketPath)) {
      throw new SocketInUseError(socketPath);
    }
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        reject(error.code === "EADDRINUSE" ? new SocketInUseError(socketPath) : error);
      });
      // readableAll/writableAll stay false: pipe/socket not opened to other users.
      server.listen({ path: socketPath, readableAll: false, writableAll: false }, () => resolve());
    });
    if (!isPipe) chmodSync(socketPath, 0o600);
    server.on("error", (error) => this.options.log?.(`ipc server error: ${error.message}`));
  }

  /** Stops listening and drops every connection. */
  async close(): Promise<void> {
    for (const connection of this.connections) connection.close();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== "win32") {
      try {
        unlinkSync(this.options.socketPath);
      } catch {
        // already gone
      }
    }
  }

  /** Number of open connections. */
  get connectionCount(): number {
    return this.connections.size;
  }

  private accept(socket: Socket): void {
    const connection = new Connection(socket);
    const decoder = new FrameDecoder();
    let authenticated = false;
    socket.setNoDelay(true);
    const fail = (code: string, message: string): void => {
      connection.send({ type: "error", code, message });
      socket.end();
      setTimeout(() => socket.destroy(), 200).unref();
    };
    socket.on("data", (chunk) => {
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        fail("PROTO", `bad frame: ${(error as Error).message}`);
        return;
      }
      for (const frame of frames) {
        if (!authenticated) {
          if (frame.kind !== "json") return fail("PROTO", "expected hello");
          const hello = frame.value as Partial<HelloRequest>;
          if (hello?.type !== "hello") return fail("PROTO", "expected hello");
          if (hello.proto !== IPC_PROTO) return fail("PROTO", `unsupported protocol ${String(hello.proto)}`);
          if (!tokensEqual(this.options.token, hello.token)) return fail("AUTH", "invalid token");
          if (hello.client !== "cli" && hello.client !== "hostapi") return fail("PROTO", "unknown client kind");
          authenticated = true;
          connection.client = hello.client;
          connection.clientVersion = typeof hello.version === "string" ? hello.version : undefined;
          this.connections.add(connection);
          const nonce = typeof hello.nonce === "string" && NONCE_PATTERN.test(hello.nonce) ? hello.nonce : undefined;
          connection.send({
            type: "welcome", proto: IPC_PROTO, daemonPid: this.options.daemonPid ?? process.pid, version: this.options.version,
            ...(nonce ? { proof: serverProof(this.options.token, nonce) } : {}),
          });
          this.options.onConnection(connection);
          continue;
        }
        if (frame.kind === "binary") connection.dispatchBinary(frame.data);
        else connection.dispatch(frame.value as IpcRequest);
      }
    });
    socket.on("error", () => {
      // peer reset; 'close' follows
    });
    socket.on("close", () => {
      this.connections.delete(connection);
      connection.closed();
    });
  }
}

/** Ensures the socket folder exists (POSIX); no-op for pipes. */
export function prepareSocketDir(socketPath: string): void {
  if (process.platform !== "win32") mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
}
