/**
 * Raw CDP transports under the mux: the `--remote-debugging-pipe` pair
 * (fd 3 = to Chrome, fd 4 = from Chrome, NUL-delimited JSON) and a WebSocket
 * for the D-CONN fallback (`transport: 'port'`).
 *
 * Messages are handed up as strings, never parsed here.
 *
 * @module
 */

import type { Readable, Writable } from "node:stream";

import type { Unsubscribe } from "@wwt/protocol";

/** What the mux needs from a connection. `FakeChrome` satisfies the first two members. */
export interface CdpTransport {
  /** Writes one JSON message. */
  send(payload: string): void;
  /** Receives every JSON message as a string. */
  onMessage(listener: (payload: string) => void): Unsubscribe;
  /** Called once when the connection goes away. */
  onClose?(listener: (reason?: Error) => void): Unsubscribe;
  /** Closes the connection (idempotent). */
  close?(): void;
}

/** Small listener set with snapshot iteration. */
class Listeners<T extends unknown[]> {
  private readonly set = new Set<(...args: T) => void>();
  add(fn: (...args: T) => void): Unsubscribe {
    this.set.add(fn);
    return () => this.set.delete(fn);
  }
  emit(...args: T): void {
    for (const fn of [...this.set]) fn(...args);
  }
  get size(): number {
    return this.set.size;
  }
}

/**
 * `--remote-debugging-pipe` transport. Reads NUL-delimited UTF-8 JSON without
 * re-concatenating the whole backlog on every chunk (5 MB responses arrive in
 * many 64 KB chunks).
 */
export class PipeTransport implements CdpTransport {
  private readonly messages = new Listeners<[string]>();
  private readonly closes = new Listeners<[Error | undefined]>();
  private chunks: Buffer[] = [];
  private closed = false;

  constructor(
    private readonly toChrome: Writable,
    fromChrome: Readable,
  ) {
    fromChrome.on("data", (chunk: Buffer) => this.onData(chunk));
    const end = (err?: Error) => this.finish(err);
    fromChrome.on("end", () => end());
    fromChrome.on("close", () => end());
    fromChrome.on("error", (err) => end(err));
    toChrome.on("error", (err) => end(err));
  }

  send(payload: string): void {
    if (this.closed) return;
    this.toChrome.write(payload + "\0");
  }

  onMessage(listener: (payload: string) => void): Unsubscribe {
    return this.messages.add(listener);
  }

  onClose(listener: (reason?: Error) => void): Unsubscribe {
    return this.closes.add(listener);
  }

  close(): void {
    if (this.closed) return;
    try {
      this.toChrome.end();
    } catch {
      /* already gone */
    }
    this.finish();
  }

  private onData(chunk: Buffer): void {
    let start = 0;
    let nul = chunk.indexOf(0, start);
    while (nul >= 0) {
      const part = chunk.subarray(start, nul);
      let text: string;
      if (this.chunks.length) {
        this.chunks.push(part);
        text = Buffer.concat(this.chunks).toString("utf8");
        this.chunks = [];
      } else {
        text = part.toString("utf8");
      }
      if (text.length) this.messages.emit(text);
      start = nul + 1;
      nul = chunk.indexOf(0, start);
    }
    if (start < chunk.length) this.chunks.push(chunk.subarray(start));
  }

  private finish(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closes.emit(err);
  }
}

/** Minimal WebSocket shape (Node 24 global `WebSocket`). */
interface WebSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, fn: (ev: any) => void): void;
}

/**
 * WebSocket transport for `transport: 'port'` (127.0.0.1 only). Uses Node's
 * built-in `WebSocket`; no extra dependency.
 */
export class WebSocketTransport implements CdpTransport {
  private readonly messages = new Listeners<[string]>();
  private readonly closes = new Listeners<[Error | undefined]>();
  private closed = false;

  private constructor(private readonly ws: WebSocketLike) {
    ws.addEventListener("message", (ev) => {
      const data = ev.data;
      this.messages.emit(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8"));
    });
    ws.addEventListener("close", () => this.finish());
    ws.addEventListener("error", (ev) => this.finish(new Error(String(ev?.message ?? "websocket error"))));
  }

  /** Opens `url` (must be `ws://127.0.0.1:…`). */
  static connect(url: string, timeoutMs = 10_000): Promise<WebSocketTransport> {
    if (!/^ws:\/\/127\.0\.0\.1:\d+\//.test(url)) return Promise.reject(new Error(`refusing non-loopback CDP url: ${url}`));
    const Ctor = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
    if (!Ctor) return Promise.reject(new Error("global WebSocket is not available (Node >= 22 required)"));
    return new Promise((resolve, reject) => {
      const ws = new Ctor(url);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error(`websocket connect timeout: ${url}`));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new WebSocketTransport(ws));
      });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(String(ev?.message ?? `websocket error: ${url}`)));
      });
    });
  }

  send(payload: string): void {
    if (!this.closed) this.ws.send(payload);
  }

  onMessage(listener: (payload: string) => void): Unsubscribe {
    return this.messages.add(listener);
  }

  onClose(listener: (reason?: Error) => void): Unsubscribe {
    return this.closes.add(listener);
  }

  close(): void {
    if (this.closed) return;
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
    this.finish();
  }

  private finish(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closes.emit(err);
  }
}
