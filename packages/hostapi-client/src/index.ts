/**
 * @wwt/hostapi-client — TypeScript reference client of the host API (I11).
 *
 * Wire contract: the host API (I11). This client uses only Node built-ins and
 * `@wwt/protocol` (frame codec, path rules, types), so it doubles as an executable
 * description for clients in other languages.
 *
 * ```ts
 * const api = await HostApiClient.connect();                 // discovers socket + token, starts the daemon if needed
 * const { spaces } = await api.call("spaces.list", {});
 * api.on("control.returned", (n) => { if (n.waiters === 0) resume(n.spaceId); });
 * await api.call("spaces.subscribe", {});
 * const { streamId } = await api.call("screencast.start", { spaceId, maxWidth: 1280, maxHeight: 800, format: "jpeg", quality: 60, fps: 15 });
 * api.onFrame((h, jpeg) => draw(h, jpeg), { autoAck: true });
 * ```
 *
 * @module
 */

import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import type { Socket } from "node:net";

import { DEFAULT_SERVER_NAME, FrameDecoder, IPC_PROTO, currentPlatform, decodeScreenFrame, encodeJsonFrame, socketPath, tokenFile } from "@wwt/protocol";
import type {
  HostApiMethod,
  HostApiMethods,
  HostApiNotification,
  HostApiNotifications,
  PlatformInfo,
  ScreenFrameHeader,
  WelcomeResponse,
} from "@wwt/protocol";

/** Package name, for diagnostics. */
export const PACKAGE_NAME = "@wwt/hostapi-client";

/** Failure to connect, with a stable reason. */
export class HostApiConnectError extends Error {
  constructor(
    message: string,
    /** `unreachable`, `token`, `auth`, `proto`, `timeout`. */
    readonly reason: "unreachable" | "token" | "auth" | "proto" | "timeout",
  ) {
    super(message);
    this.name = "HostApiConnectError";
  }
}

/** JSON-RPC error answered by the daemon. */
export class HostApiCallError extends Error {
  constructor(
    readonly method: string,
    /** I11 `HOSTAPI_ERROR` code. */
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`${method}: ${message}`);
    this.name = "HostApiCallError";
  }
}

/** Options of {@link HostApiClient.connect}. */
export interface HostApiConnectOptions {
  /** Daemon server name (default `default`). Selects socket and token file. */
  serverName?: string;
  /** Explicit pipe name / socket path (default from I10 `socketPath`). */
  socketPath?: string;
  /** Explicit token file (default from I10 `tokenFile`). */
  tokenFile?: string;
  /** Token value (skips reading the token file). */
  token?: string;
  /** Platform info for path rules (default: this process). */
  platform?: PlatformInfo;
  /** Client version sent in `hello`. */
  version?: string;
  /** Connect / hello timeout, ms (default 3000). */
  timeoutMs?: number;
  /**
   * Start the daemon when nobody listens (default `true`): uses the CLI's
   * discovery-and-start function (`connectOrLaunch` of `@wwt/cli`). A function
   * replaces it.
   */
  launch?: boolean | (() => Promise<void>);
}

type Listener<T> = (payload: T) => void;
type FrameListener = (header: ScreenFrameHeader, jpeg: Buffer) => void;

/** One authenticated host API connection. */
export class HostApiClient {
  /** Daemon facts from `welcome`. */
  welcome!: WelcomeResponse;
  private readonly decoder = new FrameDecoder();
  private nextId = 1;
  private readonly pending = new Map<number, { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly notes = new Map<string, Set<Listener<unknown>>>();
  private readonly frames = new Set<{ l: FrameListener; autoAck: boolean }>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private hello?: { resolve: (w: WelcomeResponse) => void; reject: (e: Error) => void };
  private closedFlag = false;

  private constructor(private readonly socket: Socket) {}

  /**
   * Discovers the socket and token (I10 rules), connects, sends
   * `hello{client:'hostapi'}` and waits for `welcome`.
   */
  static async connect(options: HostApiConnectOptions = {}): Promise<HostApiClient> {
    const platform = options.platform ?? currentPlatform();
    const serverName = options.serverName ?? DEFAULT_SERVER_NAME;
    const attempt = () => HostApiClient.connectOnce(options, platform, serverName);
    try {
      return await attempt();
    } catch (error) {
      const launch = options.launch ?? true;
      const retry = error instanceof HostApiConnectError && (error.reason === "unreachable" || error.reason === "token");
      if (!retry || launch === false) throw error;
      if (typeof launch === "function") await launch();
      else await launchWithCli(serverName, options.version ?? "0.0.0", platform);
      return attempt();
    }
  }

  private static async connectOnce(options: HostApiConnectOptions, platform: PlatformInfo, serverName: string): Promise<HostApiClient> {
    const path = options.socketPath ?? socketPath(platform, serverName);
    const timeoutMs = options.timeoutMs ?? 3000;
    let token = options.token;
    if (token === undefined) {
      const file = options.tokenFile ?? tokenFile(platform, serverName);
      try {
        token = readFileSync(file, "utf8").trim();
      } catch (error) {
        throw new HostApiConnectError(`cannot read the daemon token (${(error as NodeJS.ErrnoException).code ?? "error"}): ${file}`, "token");
      }
    }
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = createConnection(path);
      const timer = setTimeout(() => {
        s.destroy();
        reject(new HostApiConnectError("timed out connecting to the daemon", "timeout"));
      }, timeoutMs);
      s.once("connect", () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(new HostApiConnectError(`cannot reach the daemon (${error.code ?? error.message})`, "unreachable"));
      });
    });
    const client = new HostApiClient(socket);
    socket.setNoDelay(true);
    socket.on("data", (chunk) => client.onData(chunk));
    socket.on("error", (error) => client.onClosed(error));
    socket.on("close", () => client.onClosed());
    const welcome = new Promise<WelcomeResponse>((resolve, reject) => {
      client.hello = { resolve, reject };
    });
    socket.write(encodeJsonFrame({ type: "hello", proto: IPC_PROTO, token, client: "hostapi", version: options.version ?? "0.0.0" }));
    let timer: NodeJS.Timeout | undefined;
    try {
      client.welcome = await Promise.race([
        welcome,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new HostApiConnectError("daemon did not answer hello", "timeout")), timeoutMs);
        }),
      ]);
    } catch (error) {
      client.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return client;
  }

  /** Calls a method; rejects with {@link HostApiCallError} on a JSON-RPC error. */
  call<M extends HostApiMethod>(method: M, params: HostApiMethods[M]["params"]): Promise<HostApiMethods[M]["result"]>;
  /** Calls a method by name (extensions such as `hostapi.hello`). */
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  call(method: string, params: unknown = {}): Promise<unknown> {
    if (this.closedFlag) return Promise.reject(new Error("host API connection is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.socket.write(encodeJsonFrame({ jsonrpc: "2.0", id, method, params }));
    });
  }

  /** Listens to one notification kind. Returns an unsubscribe function. */
  on<N extends HostApiNotification>(name: N, listener: Listener<HostApiNotifications[N]>): () => void {
    let set = this.notes.get(name);
    if (!set) this.notes.set(name, (set = new Set()));
    set.add(listener as Listener<unknown>);
    return () => set!.delete(listener as Listener<unknown>);
  }

  /**
   * Listens to screen frames. With `autoAck`, `screencast.ack` is sent after the
   * listener returns (flow control: Chrome waits for it).
   */
  onFrame(listener: FrameListener, options: { autoAck?: boolean } = {}): () => void {
    const entry = { l: listener, autoAck: options.autoAck === true };
    this.frames.add(entry);
    return () => this.frames.delete(entry);
  }

  /** Acknowledges a frame. */
  ack(header: Pick<ScreenFrameHeader, "streamId" | "seq">): Promise<unknown> {
    return this.call("screencast.ack", { streamId: header.streamId, seq: header.seq }).catch(() => undefined);
  }

  /** Called once when the connection closes. */
  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** True after the socket closed. */
  get closed(): boolean {
    return this.closedFlag;
  }

  /** Closes the connection (the daemon stops this connection's streams). */
  close(): void {
    this.socket.end();
    this.socket.destroy();
    this.onClosed();
  }

  private onData(chunk: Buffer): void {
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      this.socket.destroy();
      this.onClosed(error as Error);
      return;
    }
    for (const f of frames) {
      if (f.kind === "binary") {
        this.onScreenFrame(f.data);
        continue;
      }
      const msg = f.value as Record<string, any>;
      if (this.hello) {
        const h = this.hello;
        if (msg?.type === "welcome") {
          this.hello = undefined;
          h.resolve(msg as WelcomeResponse);
        } else if (msg?.type === "error") {
          this.hello = undefined;
          const reason = msg.code === "AUTH" ? "auth" : "proto";
          h.reject(new HostApiConnectError(`daemon refused the connection: ${String(msg.message)}`, reason));
        }
        continue;
      }
      if (msg?.jsonrpc !== "2.0") continue;
      if (msg.id !== undefined && msg.id !== null && ("result" in msg || "error" in msg)) {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new HostApiCallError(p.method, msg.error.code, msg.error.message, msg.error.data));
        else p.resolve(msg.result);
      } else if (typeof msg.method === "string") {
        for (const l of this.notes.get(msg.method) ?? []) {
          try {
            l(msg.params);
          } catch {
            // listener errors stay with the listener
          }
        }
      }
    }
  }

  private onScreenFrame(data: Buffer): void {
    let decoded;
    try {
      decoded = decodeScreenFrame(data);
    } catch {
      return;
    }
    let ack = false;
    for (const f of this.frames) {
      try {
        f.l(decoded.header, decoded.jpeg);
      } catch {
        // listener errors stay with the listener
      }
      ack ||= f.autoAck;
    }
    if (ack) void this.ack(decoded.header);
  }

  private onClosed(error?: Error): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    if (this.hello) {
      this.hello.reject(new HostApiConnectError("connection closed before welcome", "proto"));
      this.hello = undefined;
    }
    for (const p of this.pending.values()) p.reject(new Error(`host API connection closed during ${p.method}`));
    this.pending.clear();
    for (const l of this.closeListeners) l(error);
  }
}

/** Starts the daemon through `@wwt/cli` `connectOrLaunch`, then lets go of that CLI connection. */
async function launchWithCli(serverName: string, version: string, platform: PlatformInfo): Promise<void> {
  const spec = "@wwt/cli";
  let mod: { connectOrLaunch?: (o: { serverName: string; version: string; platform?: PlatformInfo }) => Promise<{ close(): void }> };
  try {
    mod = await import(spec);
  } catch {
    throw new HostApiConnectError("the daemon is not running and @wwt/cli (daemon starter) is not installed; start wwt-browserd or pass launch()", "unreachable");
  }
  if (typeof mod.connectOrLaunch !== "function") throw new HostApiConnectError("@wwt/cli has no connectOrLaunch", "unreachable");
  const cli = await mod.connectOrLaunch({ serverName, version, platform });
  cli.close();
}

/** Stream-image pixel → CSS viewport pixel, same rule the daemon uses. */
export function imageToViewport(
  header: Pick<ScreenFrameHeader, "deviceWidth" | "deviceHeight">,
  image: { width: number; height: number },
  x: number,
  y: number,
): { x: number; y: number } {
  return { x: (x * header.deviceWidth) / image.width, y: (y * header.deviceHeight) / image.height };
}
