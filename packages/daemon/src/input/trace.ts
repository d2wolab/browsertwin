/**
 * Input trace (diagnostics, off by default), shared by the CDP mux and the humanizer.
 *
 * @module
 */

import { appendFileSync, chmodSync } from "node:fs";

/**
 * Diagnostics, off by default: `WWT_INPUT_TRACE=<file>` appends one JSON line per page-session
 * command — every SDK command on a tab (`src: "sdk"`: Input, Runtime, DOM, Page…) and every
 * `Input.*` / `Runtime.evaluate` the humanizer itself sends (`src: "raw"`: each wheel tick, each
 * trajectory point) — with the time it was sent (`t`, epoch ms) and how long Chrome took to answer
 * (`ms`). Wheel / mouse lines carry `type`, `x`, `y`, `dy`. Written to read one slow action as a
 * timeline (seen on Windows: E2E human "Page action motion tolerance" past 3 s while the same
 * click alone took 2 s).
 */
export const WWT_INPUT_TRACE_ENV = "WWT_INPUT_TRACE";

/** Appends trace lines; never throws. */
export class InputTrace {
  private restricted = false;
  constructor(private readonly file: string) {}
  write(entry: Record<string, unknown>): void {
    try {
      // Owner-only (0600), also when the file existed before.
      appendFileSync(this.file, JSON.stringify(entry) + "\n", { mode: 0o600 });
      if (!this.restricted) {
        this.restricted = true;
        if (process.platform !== "win32") chmodSync(this.file, 0o600);
      }
    } catch {
      /* diagnostics only */
    }
  }
  /** The fields worth keeping from a command. */
  static brief(src: "sdk" | "raw" | "daemon", method: string, params: Record<string, unknown> | undefined, sessionId: string | undefined): Record<string, unknown> {
    const out: Record<string, unknown> = { src, method, sid: sessionId?.slice(0, 8) };
    if (params && method.startsWith("Input.")) {
      for (const k of ["type", "x", "y", "deltaY", "deltaX", "button", "ignore"]) if (params[k] !== undefined) out[k] = params[k];
      // Typed characters are never written (a trace must not hold what the agent typed: passwords, messages);
      // named keys (Enter, Tab, Shift, ArrowDown) are kept for timing analysis.
      if (typeof params.key === "string") out.key = maskKey(params.key);
    } else if (params && method === "Runtime.callFunctionOn") {
      const f = String(params.functionDeclaration ?? "");
      out.fn = f.length > 60 ? f.slice(0, 60).replace(/\s+/g, " ") : f;
    }
    return out;
  }
}

/** A named key as is; any character key (one code point, e.g. "a", "1", "ㄱ", " ") as "•". */
export function maskKey(key: string): string {
  return [...key].length === 1 ? "•" : /^[A-Z][A-Za-z0-9]*$/.test(key) ? key : "•";
}

/** A trace writer when `WWT_INPUT_TRACE` names a file; `undefined` (off) otherwise. */
export function inputTraceFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): InputTrace | undefined {
  const f = env[WWT_INPUT_TRACE_ENV];
  return f && f !== "0" && f !== "off" ? new InputTrace(f) : undefined;
}
