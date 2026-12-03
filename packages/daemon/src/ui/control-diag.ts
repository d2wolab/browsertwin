/**
 * Control diagnostics (off by default): `WWT_CONTROL_DIAG=<file>` appends one JSON line for
 * every decision that moves a Space away from the agent and for every page input the
 * InputWatcher reports as the user's. Lines carry the deciding event (type, isTrusted-filtered
 * record from the content script: coordinates, key, focus/visibility), the agent's latest input
 * records for that tab with their time gap, the FocusGuard view of the OS foreground and, on
 * macOS, the frontmost app (name + pid, looked up when the line is written).
 *
 * Written to tell an echo of our own input, a focus switch or a window move from a real person.
 *
 * @module
 */

import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";

/** One diagnostic line (free-form; `t` and `front` are added). */
export type ControlDiagEntry = Record<string, unknown> & { ev: string };

/** Frontmost app as the FocusGuard last saw it. */
export interface FrontInfo {
  pid?: number;
  chromePid?: number;
  /** Whether the Space Chrome is frontmost. */
  chromeFront?: boolean;
  /** When the foreground last changed (epoch ms). */
  since?: number;
}

/** See the module comment. */
export class ControlDiag {
  private front: (() => FrontInfo | undefined) | undefined;

  constructor(
    readonly file: string,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  /** FocusGuard view of the foreground (set once a profile Chrome runs). */
  setFront(fn: (() => FrontInfo | undefined) | undefined): void {
    this.front = fn;
  }

  /** Appends a line; the frontmost app is resolved first (at most ~1 s, never throws). */
  write(entry: ControlDiagEntry, options: { frontApp?: boolean } = {}): void {
    const t = Date.now();
    const seen = safe(() => this.front?.());
    void (options.frontApp === false ? Promise.resolve(undefined) : this.frontApp()).then((app) => {
      const line = JSON.stringify({ t, ...entry, guard: seen, front: app });
      try {
        appendFileSync(this.file, line + "\n");
      } catch {
        /* diagnostics only */
      }
    });
  }

  private frontApp(): Promise<{ name?: string; pid?: number; bundle?: string } | undefined> {
    if (this.platform !== "darwin") return Promise.resolve(undefined);
    const script =
      "ObjC.import('AppKit'); var a = $.NSWorkspace.sharedWorkspace.frontmostApplication; " +
      "a ? [a.processIdentifier, ObjC.unwrap(a.localizedName), ObjC.unwrap(a.bundleIdentifier)].join('|') : ''";
    return new Promise((resolve) => {
      execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { timeout: 1000 }, (err, out) => {
        if (err) return resolve(undefined);
        const [pid, name, bundle] = String(out).trim().split("|");
        const p = Number(pid);
        resolve(Number.isInteger(p) ? { pid: p, name, bundle } : undefined);
      });
    });
  }
}

/** `WWT_CONTROL_DIAG=<file>` → a diag writer; unset → `undefined` (default off). */
export function controlDiagFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): ControlDiag | undefined {
  const f = env.WWT_CONTROL_DIAG;
  return f && f !== "0" && f !== "off" ? new ControlDiag(f) : undefined;
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}
