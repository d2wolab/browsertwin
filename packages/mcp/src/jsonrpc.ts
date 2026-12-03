/**
 * The small part of MCP's stdio transport we need: newline-delimited JSON-RPC 2.0
 * messages on stdin/stdout (MCP spec, "Transports → stdio"). No batching (removed in
 * MCP 2025-06-18), no HTTP.
 * @module
 */

/** A JSON-RPC id. */
export type JsonRpcId = string | number;

/** Incoming request or notification. */
export interface JsonRpcIncoming {
  jsonrpc: "2.0";
  id?: JsonRpcId | null;
  method: string;
  params?: Record<string, unknown>;
}

/** Outgoing message. */
export type JsonRpcOutgoing =
  | { jsonrpc: "2.0"; id: JsonRpcId | null; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId | null; error: { code: number; message: string; data?: unknown } }
  | { jsonrpc: "2.0"; method: string; params?: unknown };

/** Standard JSON-RPC error codes. */
export const RPC_ERROR = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
} as const;

/** An error a handler throws to answer with a JSON-RPC error. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** Result of parsing one line. */
export type ParsedLine = { ok: true; message: JsonRpcIncoming } | { ok: false; id: JsonRpcId | null; code: number; message: string } | { ok: "response" };

/** Parses one line of the stdio stream. */
export function parseLine(line: string): ParsedLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, id: null, code: RPC_ERROR.PARSE, message: "Parse error" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, id: null, code: RPC_ERROR.INVALID_REQUEST, message: "Invalid Request" };
  }
  const v = value as Record<string, unknown>;
  const id = typeof v.id === "string" || typeof v.id === "number" ? v.id : null;
  if (v.jsonrpc !== "2.0") return { ok: false, id, code: RPC_ERROR.INVALID_REQUEST, message: "Invalid Request" };
  // A response from the client (we send no requests, so there is nothing to match).
  if (typeof v.method !== "string") return "result" in v || "error" in v ? { ok: "response" } : { ok: false, id, code: RPC_ERROR.INVALID_REQUEST, message: "Invalid Request" };
  if (v.params !== undefined && (typeof v.params !== "object" || v.params === null || Array.isArray(v.params))) {
    return { ok: false, id, code: RPC_ERROR.INVALID_PARAMS, message: "params must be an object" };
  }
  return { ok: true, message: v as unknown as JsonRpcIncoming };
}

/**
 * Splits a byte stream into lines (LF, optional CR). Incomplete trailing data waits for
 * the next chunk. UTF-8 sequences split across chunks are kept intact.
 */
export class LineSplitter {
  private pending = "";
  private readonly decoder = new TextDecoder("utf-8");

  /** Feeds a chunk; returns the complete lines. */
  push(chunk: Uint8Array | string): string[] {
    this.pending += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    const lines: string[] = [];
    let at: number;
    while ((at = this.pending.indexOf("\n")) >= 0) {
      const line = this.pending.slice(0, at).replace(/\r$/, "");
      this.pending = this.pending.slice(at + 1);
      if (line.trim() !== "") lines.push(line);
    }
    return lines;
  }
}

/** Serializes one message as a stdio line (JSON never contains a raw newline). */
export function frame(message: JsonRpcOutgoing): string {
  return JSON.stringify(message) + "\n";
}
