/**
 * JSONL task-log writer: one record per line, append-only, serialized, size-rotated, owner-only.
 *
 * @module
 */

import { appendFile, readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

import { ensureOwnerOnlyDir, removeTree } from "./secure.js";
import type { SecureOptions } from "./secure.js";

/** Sink the {@link TaskLog} writes lines to. */
export interface LineSink {
  /** Queues a line (no newline). Never throws. */
  append(line: string): void;
  /** Resolves when everything queued so far is on disk. */
  flush(): Promise<void>;
  /** Flushes and refuses further lines. */
  close(): Promise<void>;
}

/** Options of {@link TaskLogWriter}. */
export interface TaskLogWriterOptions {
  /** Folder of the log (inside the data root, e.g. `logsDir(platform)`). */
  dir: string;
  /** Active file name (default `tasklog.jsonl`). */
  fileName?: string;
  /** Rotate when the active file would pass this size (default 10 MiB). */
  maxBytes?: number;
  /** Rotated files kept (default 5). */
  keep?: number;
  /** Restriction settings (tests inject `run`). */
  secure?: SecureOptions;
  /** Failures of the log itself (default: ignored). */
  onError?: (error: Error) => void;
  /** Clock for rotated file names. */
  now?: () => number;
}

/** Appends lines to `<dir>/tasklog.jsonl`. */
export class TaskLogWriter implements LineSink {
  /** Whether the folder restriction was applied. */
  secured = false;

  private readonly dir: string;
  private readonly fileName: string;
  private readonly maxBytes: number;
  private readonly keep: number;
  private readonly now: () => number;
  private queue: string[] = [];
  private draining: Promise<void> = Promise.resolve();
  private size: number | undefined;
  private prepared = false;
  private closed = false;

  constructor(private readonly options: TaskLogWriterOptions) {
    this.dir = options.dir;
    this.fileName = options.fileName ?? "tasklog.jsonl";
    this.maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
    this.keep = options.keep ?? 5;
    this.now = options.now ?? Date.now;
  }

  /** Path of the active file. */
  get path(): string {
    return join(this.dir, this.fileName);
  }

  append(line: string): void {
    if (this.closed) return;
    this.queue.push(line);
    this.draining = this.draining.then(() => this.drain());
  }

  flush(): Promise<void> {
    return this.draining;
  }

  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
  }

  private fail(error: unknown): void {
    try {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
    } catch {
      /* the log must not throw */
    }
  }

  private async drain(): Promise<void> {
    if (this.queue.length === 0) return;
    const lines = this.queue;
    this.queue = [];
    try {
      if (!this.prepared) {
        this.secured = ensureOwnerOnlyDir(this.dir, this.options.secure);
        this.prepared = true;
        this.size = await stat(this.path).then((s) => s.size, () => 0);
      }
      let chunk = "";
      for (const line of lines) {
        const piece = `${line}\n`;
        const bytes = Buffer.byteLength(piece);
        if ((this.size ?? 0) + Buffer.byteLength(chunk) + bytes > this.maxBytes && (this.size ?? 0) + Buffer.byteLength(chunk) > 0) {
          if (chunk) await this.write(chunk);
          chunk = "";
          await this.rotate();
        }
        chunk += piece;
      }
      if (chunk) await this.write(chunk);
    } catch (error) {
      this.fail(error);
    }
  }

  private async write(chunk: string): Promise<void> {
    await appendFile(this.path, chunk, { encoding: "utf8", mode: 0o600 });
    this.size = (this.size ?? 0) + Buffer.byteLength(chunk);
  }

  private async rotate(): Promise<void> {
    const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
    const base = this.fileName.replace(/\.jsonl$/, "");
    let target = join(this.dir, `${base}.${stamp}.jsonl`);
    for (let n = 1; await stat(target).then(() => true, () => false); n++) target = join(this.dir, `${base}.${stamp}-${n}.jsonl`);
    await rename(this.path, target).catch((e) => this.fail(e));
    this.size = 0;
    const rotated = (await readdir(this.dir)).filter((f) => f.startsWith(`${base}.`) && f.endsWith(".jsonl")).sort();
    for (const old of rotated.slice(0, Math.max(0, rotated.length - this.keep))) await removeTree(join(this.dir, old)).catch((e) => this.fail(e));
  }
}

/** In-memory sink (tests). */
export class MemorySink implements LineSink {
  readonly lines: string[] = [];
  append(line: string): void {
    this.lines.push(line);
  }
  async flush(): Promise<void> {}
  async close(): Promise<void> {}
  /** Parsed records. */
  records(): Record<string, unknown>[] {
    return this.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}
