/**
 * Viewer web server: a page that shows every Space through the host API.
 *
 * This is a developer/test tool, not part of the product surface. The daemon
 * itself never opens a port; the viewer is a host API client like any app and
 * bridges to a browser page on loopback only:
 * - binds 127.0.0.1 (random port by default);
 * - every path starts with a 128-bit random token (`/<token>/…`), anything else is 404;
 * - the `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding);
 * - only a fixed list of host API methods is forwarded;
 * - frames go straight from the socket to the page (memory only, never logged or stored).
 *
 * @module
 */

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { ScreenFrameHeader } from "@wwt/protocol";

import { PAGE_HTML } from "./page.js";

/** What the viewer needs from a host API client (`HostApiClient` fits). */
export interface ViewerClient {
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(name: string, listener: (payload: any) => void): () => void;
  onFrame(listener: (header: ScreenFrameHeader, jpeg: Buffer) => void): () => void;
  onClose?(listener: (error?: Error) => void): () => void;
}

/** Methods the page may call. */
export const VIEWER_METHODS: readonly string[] = [
  "hostapi.hello",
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
  "ownership.takeOver",
  "ownership.giveBack",
  "control.ack",
];

const NOTIFICATIONS = [
  "space.changed",
  "space.closed",
  "control.changed",
  "control.returned",
  "dialog.opened",
  "download.started",
  "screencast.changed",
  "setup.completed",
];

/** Options of {@link startViewer}. */
export interface ViewerOptions {
  client: ViewerClient;
  /** Port (default 0 = random). */
  port?: number;
  /** Token (default random). */
  token?: string;
}

/** A running viewer. */
export interface Viewer {
  readonly url: string;
  readonly token: string;
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

/** Starts the viewer server on 127.0.0.1. */
export async function startViewer(options: ViewerOptions): Promise<Viewer> {
  const token = options.token ?? randomBytes(16).toString("hex");
  const client = options.client;
  const pages = new Set<ServerResponse>();
  const offs: (() => void)[] = [];
  let port = 0;

  const push = (event: unknown): void => {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of pages) res.write(line);
  };
  for (const name of NOTIFICATIONS) offs.push(client.on(name, (params) => push({ kind: "note", method: name, params })));
  offs.push(
    client.onFrame((header, jpeg) => {
      // With no page open nobody can ack: ack here so Chrome is not held back.
      if (pages.size === 0) {
        void client.call("screencast.ack", { streamId: header.streamId, seq: header.seq }).catch(() => {});
        return;
      }
      push({ kind: "frame", header, jpeg: jpeg.toString("base64"), at: Date.now() });
    }),
  );

  const server = createServer((req, res) => void handle(req, res));
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const host = req.headers.host ?? "";
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, "text/plain", "bad host");
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const prefix = `/${token}/`;
    if (!url.pathname.startsWith(prefix)) return send(res, 404, "text/plain", "not found");
    const route = url.pathname.slice(prefix.length);
    if (req.method === "GET" && route === "") {
      res.setHeader("Content-Security-Policy", "default-src 'none'; img-src blob: data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'");
      return send(res, 200, "text/html; charset=utf-8", PAGE_HTML);
    }
    if (req.method === "GET" && route === "events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(": hello\n\n");
      pages.add(res);
      req.on("close", () => pages.delete(res));
      return;
    }
    if (req.method === "POST" && route === "rpc") {
      if (req.headers["content-type"] !== "application/json") return send(res, 415, "text/plain", "json only");
      let body: { method?: unknown; params?: unknown };
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, "application/json", JSON.stringify({ error: { code: -32700, message: "bad json" } }));
      }
      const method = String(body.method ?? "");
      if (!VIEWER_METHODS.includes(method)) return send(res, 403, "application/json", JSON.stringify({ error: { code: -32601, message: `not allowed: ${method}` } }));
      try {
        const result = await client.call(method, (body.params ?? {}) as Record<string, unknown>);
        return send(res, 200, "application/json", JSON.stringify({ result }));
      } catch (error) {
        const e = error as { code?: number; message?: string };
        return send(res, 200, "application/json", JSON.stringify({ error: { code: e.code ?? -32603, message: e.message ?? String(error) } }));
      }
    }
    return send(res, 404, "text/plain", "not found");
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: options.port ?? 0 }, () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/${token}/`,
    token,
    port,
    server,
    async close() {
      for (const off of offs) off();
      for (const res of pages) res.end();
      pages.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { "Content-Type": type });
  res.end(body);
}

function readBody(req: IncomingMessage, limit = 1_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
