/**
 * Worker thread entry: decodes and renders large APC payloads off the daemon's event loop.
 *
 * @module
 */
import { parentPort } from "node:worker_threads";
import { decodeAndRender, type DecodeReply, type DecodeRequest } from "./pipeline.js";

parentPort?.on("message", (req: DecodeRequest) => {
  let reply: DecodeReply;
  try {
    reply = { id: req.id, ok: true, json: JSON.stringify(decodeAndRender(req.content, req.opts)) };
  } catch (e) {
    const err = e as Error;
    reply = { id: req.id, ok: false, name: err?.name ?? "Error", message: String(err?.message ?? e) };
  }
  parentPort!.postMessage(reply);
});
