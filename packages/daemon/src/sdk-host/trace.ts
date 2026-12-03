/**
 * Opt-in timing trace of the SDK host (diagnostics only).
 *
 * `WWT_SDK_TRACE=<file>` appends one JSON line per SDK call, interceptor run and
 * tab-tracker step: `{t, kind, name, ms, ...}`. Off by default; the daemon's
 * stderr is not kept when the CLI launches it, so stalls are diagnosed from this file.
 *
 * @module
 */

import { appendFileSync } from "node:fs";

/** Environment variable naming the trace file. */
export const SDK_TRACE_ENV = "WWT_SDK_TRACE";

/** Trace sink. `enabled` false → every call is a no-op. */
export interface SdkTrace {
  readonly enabled: boolean;
  /** Writes one record. */
  write(record: Record<string, unknown>): void;
  /** Times an async step and records it (also when it throws). */
  time<T>(kind: string, name: string, fn: () => Promise<T> | T, extra?: Record<string, unknown>): Promise<T>;
}

const off: SdkTrace = {
  enabled: false,
  write() {},
  async time(_k, _n, fn) {
    return fn();
  },
};

/** Trace to `file`, or the no-op trace when `file` is empty. */
export function createSdkTrace(file: string | undefined = process.env[SDK_TRACE_ENV]): SdkTrace {
  if (!file) return off;
  const write = (record: Record<string, unknown>) => {
    try {
      appendFileSync(file, JSON.stringify({ t: Date.now(), ...record }) + "\n");
    } catch {
      /* diagnostics must never break the daemon */
    }
  };
  return {
    enabled: true,
    write,
    async time(kind, name, fn, extra = {}) {
      const start = performance.now();
      write({ kind, name, phase: "start", ...extra });
      try {
        const v = await fn();
        write({ kind, name, phase: "end", ms: Math.round(performance.now() - start), ...extra, ...summary(v) });
        return v;
      } catch (error) {
        write({ kind, name, phase: "throw", ms: Math.round(performance.now() - start), ...extra, error: String((error as Error)?.message ?? error).slice(0, 200) });
        throw error;
      }
    },
  };
}

function summary(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object") return {};
  const o = v as Record<string, unknown>;
  if (typeof o.kind === "string") return { decision: o.kind };
  if (typeof o.error_code === "string") return { error_code: o.error_code };
  return {};
}

let markTrace: SdkTrace | undefined;

/**
 * Start-up timing mark (cold-start measurement): one
 * `{kind:"mark", name, ...}` line in the `WWT_SDK_TRACE` file. No-op when the trace is off.
 */
export function traceMark(name: string, extra: Record<string, unknown> = {}): void {
  markTrace ??= createSdkTrace();
  if (markTrace.enabled) markTrace.write({ kind: "mark", name, ...extra });
}
