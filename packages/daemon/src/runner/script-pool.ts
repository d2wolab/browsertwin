/**
 * ScriptPool: keeps warm script processes (Node booted, builtin globals,
 * SdkProxy, default SDK imported). A warm process serves exactly one run and is replaced.
 * `--sdk-path` / output-mode overrides get a cold process.
 *
 * @module
 */

import type { SdkHostService } from "@wwt/protocol";

import { ScriptWorker } from "./script-worker.js";
import type { WorkerSpawnOptions } from "./script-worker.js";

/** Options of {@link ScriptPool}. */
export interface ScriptPoolOptions {
  host: SdkHostService;
  /** Spawn options of the default (warm) configuration. */
  spawn: WorkerSpawnOptions;
  /** Warm processes to keep (default 2). */
  size?: number;
  /** Diagnostics sink. */
  log?(line: string): void;
}

/** Delay before a used warm process is replaced (lets the run that took it start first). */
const REFILL_DELAY_MS = 40;

/** Pool of pre-warmed script processes. */
export class ScriptPool {
  private readonly warm: ScriptWorker[] = [];
  private readonly size: number;
  private closed = false;

  constructor(private readonly options: ScriptPoolOptions) {
    this.size = options.size ?? 2;
  }

  /** Starts the warm processes. */
  start(): void {
    this.refill();
  }

  /** Number of warm (idle) processes right now. */
  get warmCount(): number {
    return this.warm.length;
  }

  /**
   * Takes a process for one run. Warm when the configuration matches the default,
   * otherwise a new cold process.
   * @param override SDK entry / output mode requested by the caller.
   * @param info Session id when the process will be kept.
   */
  async take(
    override: { sdkPath?: string; output?: "stream" | "buffered"; restricted?: { execArgv: string[]; stateDir: string; tmpDir: string } } = {},
    info: { session?: string } = {},
  ): Promise<ScriptWorker> {
    const base = this.options.spawn;
    // A restricted process is always cold: a warm one has full rights.
    const r = override.restricted;
    if (r) {
      const env = { ...base.env, TMPDIR: r.tmpDir, TMP: r.tmpDir, TEMP: r.tmpDir };
      return new ScriptWorker(this.options.host, { ...base, output: override.output ?? base.output, execArgv: r.execArgv, stateDir: r.stateDir, env, cwd: r.tmpDir }, info);
    }
    const sdkPath = override.sdkPath ?? base.sdkPath;
    const output = override.output ?? base.output;
    const matches = sdkPath === base.sdkPath && output === base.output;
    if (matches && !info.session) {
      const worker = this.warm.shift();
      // Spawning blocks the event loop for tens of ms on Windows: do it after the run was dispatched.
      this.refillSoon();
      if (worker) return worker;
    }
    // A session process (kept) or a non-default configuration is always cold, so a warm
    // process is never "used up" by something that does not exit after one run.
    return new ScriptWorker(this.options.host, { ...base, sdkPath, output }, info);
  }

  /** Terminates every warm process. */
  close(): void {
    this.closed = true;
    if (this.refillTimer) clearTimeout(this.refillTimer);
    for (const worker of this.warm.splice(0)) worker.kill("daemon-shutdown");
  }

  private refillTimer?: NodeJS.Timeout;

  private refillSoon(): void {
    if (this.refillTimer || this.closed) return;
    this.refillTimer = setTimeout(() => {
      this.refillTimer = undefined;
      this.refill();
    }, REFILL_DELAY_MS);
    this.refillTimer.unref?.();
  }

  private refill(): void {
    if (this.closed) return;
    while (this.warm.length < this.size) {
      const worker = new ScriptWorker(this.options.host, this.options.spawn);
      worker.onExit(() => {
        const index = this.warm.indexOf(worker);
        if (index >= 0) {
          this.warm.splice(index, 1);
          this.refill();
        }
      });
      this.warm.push(worker);
    }
  }
}
