/**
 * Decode + render as one pure step, shared by the main thread and the worker.
 *
 * @module
 */
import { decodeApc } from "./proto/apc.js";
import { renderApc, type RenderOptions, type RenderResult } from "./render.js";

/** Request sent to a decode worker. */
export interface DecodeRequest {
  id: number;
  /** base64 APC payload as returned by CDP. */
  content: string;
  opts: RenderOptions;
}

/**
 * Reply from a decode worker. The result travels as a JSON string: one JSON.parse on the main
 * thread is several times cheaper than structured-cloning thousands of ref objects.
 */
export type DecodeReply =
  | { id: number; ok: true; json: string }
  | { id: number; ok: false; name: string; message: string };

/** Decodes and renders an APC payload. */
export function decodeAndRender(content: string, opts: RenderOptions): RenderResult {
  return renderApc(decodeApc(content), opts);
}
