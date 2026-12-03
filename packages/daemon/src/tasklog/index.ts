/**
 * Task log: JSONL record of Space, ownership and raw-CDP activity without sensitive values (S4).
 *
 * @module
 */

import { logsDir } from "@wwt/protocol";
import type { PlatformInfo } from "@wwt/protocol";

import { TaskLog } from "./tasklog.js";
import type { TaskLogOptions } from "./tasklog.js";
import { TaskLogWriter } from "./writer.js";
import type { TaskLogWriterOptions } from "./writer.js";

export * from "./sanitize.js";
export * from "./secure.js";
export * from "./tasklog.js";
export * from "./writer.js";

/** Options of {@link createTaskLog}. */
export interface CreateTaskLogOptions {
  /** Platform (default: the running one via the caller; required so tests can use a temporary data root). */
  platform: PlatformInfo;
  /** Writer overrides (rotation size, ...). `dir` defaults to `<data root>/logs`. */
  writer?: Partial<TaskLogWriterOptions>;
  /** Log overrides. */
  log?: Partial<Omit<TaskLogOptions, "sink">>;
}

/** Task log writing to `<data root>/logs/tasklog.jsonl`, owner-only. */
export function createTaskLog(options: CreateTaskLogOptions): { log: TaskLog; writer: TaskLogWriter } {
  const writer = new TaskLogWriter({ dir: logsDir(options.platform), ...options.writer });
  return { log: new TaskLog({ sink: writer, ...options.log }), writer };
}
