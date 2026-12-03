/**
 * Small lazy `worker_threads` pool for decode + render (design 4.2: cores-1, at most 4).
 * Workers are unref'd so an idle pool never keeps the process alive.
 *
 * @module
 */
import os from "node:os";
import { Worker } from "node:worker_threads";
import type { DecodeReply, DecodeRequest } from "./pipeline.js";
import type { RenderOptions, RenderResult } from "./render.js";
import { RenderError } from "./render.js";

interface Slot {
  worker: Worker;
  busy: number;
}

export class DecodePool {
  private readonly slots: Slot[] = [];
  private readonly waiting = new Map<number, { resolve: (r: RenderResult) => void; reject: (e: Error) => void; slot: Slot }>();
  private nextId = 1;
  readonly size: number;

  constructor(size = Math.max(1, Math.min(4, (os.availableParallelism?.() ?? os.cpus().length) - 1))) {
    this.size = size;
  }

  run(content: string, opts: RenderOptions): Promise<RenderResult> {
    const slot = this.pick();
    const id = this.nextId++;
    slot.busy++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, slot });
      slot.worker.ref();
      slot.worker.postMessage({ id, content, opts } satisfies DecodeRequest);
    });
  }

  /** Terminates all workers. */
  async close(): Promise<void> {
    const all = this.slots.splice(0);
    await Promise.all(all.map((s) => s.worker.terminate()));
  }

  private pick(): Slot {
    let best: Slot | undefined;
    for (const s of this.slots) if (!best || s.busy < best.busy) best = s;
    if (best && (best.busy === 0 || this.slots.length >= this.size)) return best;
    return this.spawn();
  }

  private spawn(): Slot {
    const worker = new Worker(new URL("./worker.js", import.meta.url));
    worker.unref();
    const slot: Slot = { worker, busy: 0 };
    worker.on("message", (reply: DecodeReply) => {
      const w = this.waiting.get(reply.id);
      if (!w) return;
      this.waiting.delete(reply.id);
      if (--w.slot.busy === 0) w.slot.worker.unref();
      if (reply.ok) w.resolve(JSON.parse(reply.json) as RenderResult);
      else {
        const e = reply.name === "RenderError" ? new RenderError(reply.message) : new Error(reply.message);
        e.name = reply.name;
        w.reject(e);
      }
    });
    const fail = (err: Error) => {
      const i = this.slots.indexOf(slot);
      if (i >= 0) this.slots.splice(i, 1);
      for (const [id, w] of this.waiting) if (w.slot === slot) { this.waiting.delete(id); w.reject(err); }
    };
    worker.on("error", fail);
    worker.on("exit", (code) => fail(new Error(`snapshot decode worker exited (${code})`)));
    this.slots.push(slot);
    return slot;
  }
}
