/**
 * ChromeHost (I8): launches the installed Chrome on a dedicated
 * profile with the canonical flags (`buildChromeArgs`), connects over `--remote-debugging-pipe` (or a fixed random 127.0.0.1
 * port for the D-CONN fallback), puts a {@link CdpMuxImpl} with an
 * {@link InputHumanizer} on top and watches for exit.
 *
 * @module
 */

import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";

import { buildChromeArgs } from "@wwt/protocol";
import type {
  AgentInputLog,
  BrowserKind,
  ChromeExitInfo,
  ChromeHost,
  ChromeInstance,
  ChromeLaunchErrorCode,
  ChromeLaunchOptions,
  ChromeProfileRef,
  ChromeTransport,
  Unsubscribe,
} from "@wwt/protocol";

import { CdpMuxImpl } from "../cdp/mux.js";
import { PipeTransport, WebSocketTransport } from "../cdp/transport.js";
import type { CdpTransport } from "../cdp/transport.js";
import { InputHumanizer } from "../input/humanizer.js";
import type { InputHumanizerOptions } from "../input/humanizer.js";
import { RingAgentInputLog } from "../input/log.js";
import { traceMark } from "../sdk-host/trace.js";
import { findChromeExecutable } from "./find.js";
import { childPids, killPids, pidAlive, pidsUsingProfile } from "./processes.js";
import { checkProfileLock } from "./profile-lock.js";
import type { ProfileLockState } from "./profile-lock.js";
import { checkChromeVersion } from "./version.js";

/** Default launch timeout (ms) until `Browser.getVersion` answers. */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 20_000;

/** Spawns the browser. Tests replace it to run a fake browser process. */
export type ChromeSpawner = (executable: string, args: string[], transport: ChromeTransport) => ChildProcess;

/** Options of {@link ChromeHostImpl}. */
export interface ChromeHostOptions {
  /** Shared agent-input log (the InputWatcher reads the same instance). Default: a new ring log. */
  inputLog?: AgentInputLog;
  /** Humanizer options (mode, timing). */
  humanizer?: Omit<InputHumanizerOptions, "log">;
  /** Spawner (default: `child_process.spawn` with the pipe stdio layout). */
  spawn?: ChromeSpawner;
  /** Executable discovery (default {@link findChromeExecutable}). */
  findExecutable?: (browser: BrowserKind) => Promise<string>;
  /** Profile lock check (default {@link checkProfileLock}). */
  checkLock?: (userDataDir: string) => ProfileLockState;
  /** Extra flags appended after the canonical ones (tests only; forbidden flags still rejected). */
  extraArgs?: readonly string[];
  /**
   * Grace (ms) after `Browser.close` before our process is killed (default 3,000).
   * Without an extension Chrome exits in 2–3.6 s; with one it often never does.
   */
  closeGraceMs?: number;
  /**
   * How long `launch` waits for a profile lock to clear, and `close` waits for
   * it to be released (ms, default 5,000). A just-closed Chrome's children can
   * hold the lock for a moment.
   */
  lockWaitMs?: number;
  /**
   * Called once per launch whose Chrome major version is outside
   * `CHROME_VERIFIED_MAJORS`. The launch continues. Default: one line on stderr.
   */
  onVersionWarning?: (message: string, info: { profileId: string; version: string; executable: string }) => void;
  /** pid liveness check (tests). */
  pidAlive?: (pid: number) => boolean;
  /** Direct children of a pid (tests). */
  childPids?: (pid: number) => Promise<number[]>;
  /** Processes started with this exact `--user-data-dir` (tests). */
  pidsUsingProfile?: (userDataDir: string) => Promise<number[]>;
}

/** Internals of one running Chrome (daemon composition and tests). */
export interface ChromeEntry {
  /** Public instance. */
  instance: ChromeInstance;
  /** Mux (same object as `instance.mux`). */
  mux: CdpMuxImpl;
  /** Humanizer used by the mux. */
  humanizer: InputHumanizer;
  /** Raw connection under the mux (benchmarks compare against it). */
  transport: CdpTransport;
  /** Child process. */
  process: ChildProcess;
  /** argv passed to the executable. */
  args: string[];
  /** Executable. */
  executable: string;
  /** Resolves on exit (the process' `exit` event, or the host deciding it is gone). */
  exited: Promise<ChromeExitInfo>;
  /** Profile folder. */
  userDataDir: string;
  /**
   * Treats the browser as gone even without an `exit` event (seen on Windows:
   * the pid is dead but Node never reported it). Idempotent.
   */
  markGone(): void;
  /** `true` from the moment the connection to the browser is lost until the exit listeners have run. */
  lost: boolean;
  /** Resolves after the exit listeners ran (the daemon dropped the browser's Spaces from its registry). */
  handled: Promise<void>;
  /** Last stderr bytes (diagnostics). */
  stderrTail(): string;
}

/** Windows only: how long a pid found dead waits for Node's `exit` event (the exit code) before it is marked gone without one (ms). */
const EXIT_CODE_WAIT_MS = 300;

function launchError(code: ChromeLaunchErrorCode, message: string, cause?: unknown): Error {
  return Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) });
}

/** Default spawner: no shell, no hidden window, stdio 3/4 for the pipe. */
export const defaultChromeSpawner: ChromeSpawner = (executable, args, transport) =>
  nodeSpawn(executable, args, {
    stdio: transport === "pipe" ? ["ignore", "ignore", "pipe", "pipe", "pipe"] : ["ignore", "ignore", "pipe"],
    windowsHide: false,
    detached: false,
  });

/** Picks a free 127.0.0.1 port (non-zero, random per launch). */
export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function timeout<T>(p: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Real {@link ChromeHost}. */
export class ChromeHostImpl implements ChromeHost {
  /** Agent-input log shared by every mux of this host. */
  readonly inputLog: AgentInputLog;
  private readonly entries = new Map<string, ChromeEntry>();
  private readonly launching = new Map<string, Promise<ChromeInstance>>();
  private readonly exitListeners = new Set<(info: ChromeExitInfo) => void>();
  private readonly expected = new Set<ChildProcess>();
  private readonly closing = new Map<string, Promise<void>>();

  constructor(private readonly options: ChromeHostOptions = {}) {
    this.inputLog = options.inputLog ?? new RingAgentInputLog();
  }

  launch(profile: ChromeProfileRef, options: ChromeLaunchOptions = {}): Promise<ChromeInstance> {
    const inflight = this.launching.get(profile.id);
    if (inflight) return inflight;
    const closing = this.closing.get(profile.id);
    const running = this.entries.get(profile.id);
    if (running && !closing) return Promise.resolve(running.instance);
    // A Chrome that is being closed is never handed out: wait for the close, then start a new one.
    const p = (closing ? closing.catch(() => undefined) : Promise.resolve())
      .then(() => {
        const now = this.entries.get(profile.id);
        return now && !this.closing.has(profile.id) ? now.instance : this.doLaunch(profile, options);
      })
      .finally(() => this.launching.delete(profile.id));
    this.launching.set(profile.id, p);
    return p;
  }

  get(profileId: string): ChromeInstance | undefined {
    if (this.closing.has(profileId)) return undefined;
    return this.entries.get(profileId)?.instance;
  }

  /** Internals of a running profile. */
  entry(profileId: string): ChromeEntry | undefined {
    return this.entries.get(profileId);
  }

  /**
   * While a Chrome is lost (its connection closed) but its exit has not been handled yet, a promise that resolves
   * once the exit listeners ran; otherwise `undefined`. The Space registry still lists the dead browser's Spaces
   * in that time, so callers that list or pick Spaces wait for it instead of taking a Space that is about to go.
   */
  exitPending(): Promise<void> | undefined {
    const pending = [...this.entries.values()].filter((e) => e.lost).map((e) => e.handled);
    return pending.length ? Promise.all(pending).then(() => undefined) : undefined;
  }

  onExit(listener: (info: ChromeExitInfo) => void): Unsubscribe {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  async close(profileId?: string): Promise<void> {
    const ids = profileId ? [profileId] : [...this.entries.keys()];
    await Promise.all(
      ids.map((id) => {
        const pending = this.closing.get(id);
        if (pending) return pending;
        const e = this.entries.get(id);
        if (!e) return undefined;
        const p = this.closeEntry(e).finally(() => this.closing.delete(id));
        this.closing.set(id, p);
        return p;
      }),
    );
  }

  // -------------------------------------------------------------- internals

  private warnVersion(profileId: string, version: string, executable: string, label: string): void {
    const { warning } = checkChromeVersion(version, undefined, label);
    if (!warning) return;
    const report = this.options.onVersionWarning ?? ((m: string) => void process.stderr.write(`${m}\n`));
    try {
      report(warning, { profileId, version, executable });
    } catch {
      /* diagnostics only */
    }
  }

  private isAlive(pid: number): boolean {
    return (this.options.pidAlive ?? pidAlive)(pid);
  }

  /** Resolves `true` on exit or once the pid is gone, `false` after `ms`. */
  private async exitOrGone(e: ChromeEntry, ms: number): Promise<boolean> {
    let settled = false;
    const exited = e.exited.then(() => true);
    const poll = (async () => {
      const end = Date.now() + ms;
      while (!settled && Date.now() < end) {
        if (!this.isAlive(e.instance.pid)) return true;
        await sleep(100);
      }
      return settled;
    })();
    const r = await Promise.race([exited, poll]);
    settled = true;
    return r;
  }

  /**
   * Closes one Chrome and always releases its entry: `Browser.close`, our pipe
   * end closed, wait for exit or a dead pid (`closeGraceMs`), kill our pid if
   * needed, then mark it gone even if Node never reports `exit`. Finally waits
   * (`lockWaitMs`) for the profile lock; if the browser's own children still
   * hold it, kills those direct children of our pid.
   */
  private async closeEntry(e: ChromeEntry): Promise<void> {
    const grace = this.options.closeGraceMs ?? 3000;
    const pid = e.instance.pid;
    this.expected.add(e.process);
    if (this.isAlive(pid) && e.process.exitCode === null && e.process.signalCode === null) {
      await timeout(e.mux.browserCall("Browser.close"), Math.min(grace, 2000), () => new Error("Browser.close timeout")).catch(() => undefined);
      e.transport.close?.();
      if (!(await this.exitOrGone(e, grace))) {
        try {
          e.process.kill("SIGKILL");
        } catch {
          /* gone */
        }
        if (this.isAlive(pid)) killPids([pid]);
        await this.exitOrGone(e, 1500);
      }
    }
    e.markGone();
    await e.exited;
    await e.mux.dispose().catch(() => undefined);
    await this.releaseProfileLock(pid, e.userDataDir);
  }

  /** Waits for the profile lock to clear; kills direct children of our pid if they keep it. */
  private async releaseProfileLock(pid: number, userDataDir: string): Promise<void> {
    const checkLock = this.options.checkLock ?? ((dir: string) => checkProfileLock(dir));
    const waitMs = this.options.lockWaitMs ?? 5000;
    const free = async (ms: number) => {
      const end = Date.now() + ms;
      for (;;) {
        if (!existsSync(userDataDir) || !checkLock(userDataDir).inUse) return true;
        if (Date.now() >= end) return false;
        await sleep(200);
      }
    };
    if (await free(Math.min(waitMs, 500))) return;
    // Leftovers of our Chrome: its direct children, and anything still started
    // with our dedicated profile folder (descendants whose parent is gone).
    const [kids, users] = await Promise.all([
      (this.options.childPids ?? ((p: number) => childPids(p)))(pid),
      (this.options.pidsUsingProfile ?? ((d: string) => pidsUsingProfile(d)))(userDataDir),
    ]);
    killPids([...new Set([...kids, ...users])].filter((p) => p !== process.pid));
    await free(Math.max(1000, waitMs - 500));
  }

  private async doLaunch(profile: ChromeProfileRef, options: ChromeLaunchOptions): Promise<ChromeInstance> {
    const transport = options.transport ?? "pipe";
    const browser = options.browser ?? "chrome";
    const timeoutMs = options.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
    const executable =
      options.executablePath ?? (await (this.options.findExecutable ?? ((b) => findChromeExecutable({ browser: b })))(browser));
    const checkLock = this.options.checkLock ?? ((dir: string) => checkProfileLock(dir));
    if (existsSync(profile.userDataDir)) {
      // A Chrome that is just shutting down may hold the lock briefly: wait (bounded).
      const waitMs = this.options.lockWaitMs ?? 5000;
      const until = Date.now() + waitMs;
      let lock = checkLock(profile.userDataDir);
      while (lock.inUse && Date.now() < until) {
        await sleep(200);
        lock = checkLock(profile.userDataDir);
      }
      if (lock.inUse) {
        throw launchError(
          "PROFILE_IN_USE",
          `profile folder is in use by another Chrome${lock.pid ? ` (pid ${lock.pid})` : ""} after waiting ${waitMs} ms: ${profile.userDataDir}`,
        );
      }
    } else {
      mkdirSync(profile.userDataDir, { recursive: true });
    }

    let port: number | undefined;
    const activePortFile = join(profile.userDataDir, "DevToolsActivePort");
    if (transport === "port") {
      port = await pickFreePort();
      rmSync(activePortFile, { force: true });
    }
    const args = buildChromeArgs({ userDataDir: profile.userDataDir, transport, port, extra: this.options.extraArgs });
    const spawner = this.options.spawn ?? defaultChromeSpawner;

    let proc: ChildProcess;
    traceMark("chrome.spawn", { profile: profile.id });
    try {
      proc = spawner(executable, args, transport);
    } catch (err) {
      throw launchError("LAUNCH_FAILED", `failed to start ${executable}: ${(err as Error).message}`, err);
    }
    let stderr = "";
    let stderrAll = ""; // first 16 KB, for the port announcement
    proc.stderr?.on("data", (d: Buffer) => {
      const text = d.toString("utf8");
      stderr = (stderr + text).slice(-4096);
      if (stderrAll.length < 16_384) stderrAll += text;
    });
    let exitInfo: { code: number | null; signal: string | null } | undefined;
    let resolveExit: (e: { code: number | null; signal: string | null }) => void = () => {};
    const exitedRaw = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      resolveExit = (e) => {
        if (!exitInfo) exitInfo = e;
        resolve(e);
      };
      proc.once("exit", (code, signal) => {
        exitInfo = { code, signal };
        resolve(exitInfo);
      });
      proc.once("error", (err) => {
        stderr += `\nspawn error: ${err.message}`;
        exitInfo = { code: null, signal: null };
        resolve(exitInfo);
      });
    });

    const kill = async () => {
      this.expected.add(proc);
      try {
        proc.kill("SIGKILL");
      } catch {
        /* gone */
      }
      await Promise.race([exitedRaw, sleep(3000)]);
    };

    const fail = async (err: Error): Promise<never> => {
      await kill();
      if (existsSync(profile.userDataDir) && checkLock(profile.userDataDir).inUse) {
        throw launchError("PROFILE_IN_USE", `profile folder is in use by another Chrome: ${profile.userDataDir}`, err);
      }
      throw err;
    };

    // --- connect
    let conn: CdpTransport;
    try {
      if (transport === "pipe") {
        const toChrome = proc.stdio[3] as Writable | null;
        const fromChrome = proc.stdio[4] as Readable | null;
        if (!toChrome || !fromChrome) throw launchError("LAUNCH_FAILED", "spawned process has no fd 3/4 pipe");
        conn = new PipeTransport(toChrome, fromChrome);
      } else {
        const deadline = Date.now() + timeoutMs;
        let wsPath: string | undefined;
        while (!wsPath) {
          if (exitInfo) throw launchError("LAUNCH_FAILED", `Chrome exited during launch (code ${exitInfo.code})${stderr ? `: ${stderr.trim().slice(-500)}` : ""}`);
          if (Date.now() > deadline) throw launchError("LAUNCH_TIMEOUT", `DevToolsActivePort did not appear within ${timeoutMs} ms`);
          // Chrome 157 prints the endpoint on stderr for a fixed port and writes
          // DevToolsActivePort only for port 0; accept either.
          const announced = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)(\/devtools\/browser\/[^\s]+)/.exec(stderrAll);
          if (announced && Number(announced[1]) === port) wsPath = announced[2];
          if (!wsPath) {
            try {
              const [portLine, path] = readFileSync(activePortFile, "utf8").split(/\r?\n/);
              if (Number(portLine) === port && path) wsPath = path;
            } catch {
              /* not yet */
            }
          }
          if (!wsPath) await sleep(50);
        }
        conn = await WebSocketTransport.connect(`ws://127.0.0.1:${port}${wsPath}`, Math.max(1000, deadline - Date.now()));
      }
    } catch (err) {
      return fail(err as Error);
    }

    const humanizer = new InputHumanizer({ ...(this.options.humanizer ?? {}), log: this.inputLog });
    const mux = new CdpMuxImpl(conn, { input: humanizer });

    let version: string;
    try {
      const exitedEarly = exitedRaw.then((e) => {
        throw launchError(
          "LAUNCH_FAILED",
          `Chrome exited during launch (code ${e.code}, signal ${e.signal})${stderr ? `: ${stderr.trim().slice(-500)}` : ""}`,
        );
      });
      const v = await timeout(Promise.race([mux.browserCall("Browser.getVersion"), exitedEarly]), timeoutMs, () =>
        launchError("LAUNCH_TIMEOUT", `Chrome did not answer Browser.getVersion within ${timeoutMs} ms`),
      );
      exitedEarly.catch(() => undefined);
      traceMark("chrome.connected", { profile: profile.id });
      version = String(v.product ?? "").split("/").pop() || String(v.product ?? "");
      this.warnVersion(profile.id, version, executable, browser === "edge" ? "Microsoft Edge" : "Chrome");
      await timeout(mux.start(), timeoutMs, () => launchError("LAUNCH_TIMEOUT", "Target.setDiscoverTargets timed out"));
      traceMark("chrome.discovering", { profile: profile.id });
    } catch (err) {
      conn.close?.();
      const code = (err as { code?: unknown }).code;
      if (code === "LAUNCH_TIMEOUT" || code === "LAUNCH_FAILED") return fail(err as Error);
      // Pipe closed before the reply (Chrome exited or handed off to another instance).
      await Promise.race([exitedRaw, sleep(1000)]);
      return fail(
        launchError(
          "LAUNCH_FAILED",
          `Chrome connection closed during launch${exitInfo ? ` (exit code ${exitInfo.code})` : ""}: ${(err as Error).message}${stderr ? `: ${stderr.trim().slice(-500)}` : ""}`,
          err,
        ),
      );
    }

    let extensionId: string | undefined;
    if (options.extensionPath) {
      try {
        const r = await mux.browserCall("Extensions.loadUnpacked", { path: options.extensionPath });
        extensionId = typeof r.id === "string" ? r.id : undefined;
      } catch (err) {
        conn.close?.();
        return fail(launchError("LAUNCH_FAILED", `Extensions.loadUnpacked failed: ${(err as Error).message}`, err));
      }
    }

    const instance: ChromeInstance = {
      profileId: profile.id,
      mux,
      pid: proc.pid ?? -1,
      version,
      transport,
      ...(extensionId ? { extensionId } : {}),
    };
    const exited = exitedRaw.then((e): ChromeExitInfo => {
      const info: ChromeExitInfo = { profileId: profile.id, code: e.code, signal: e.signal, expected: this.expected.has(proc) };
      this.expected.delete(proc);
      return info;
    });
    let resolveHandled!: () => void;
    const handled = new Promise<void>((r) => (resolveHandled = r));
    const entry: ChromeEntry = {
      lost: false,
      handled,
      instance,
      mux,
      humanizer,
      transport: conn,
      process: proc,
      args,
      executable,
      exited,
      userDataDir: profile.userDataDir,
      markGone: () => resolveExit({ code: proc.exitCode, signal: proc.signalCode }),
      stderrTail: () => stderr,
    };
    this.entries.set(profile.id, entry);

    // Connection lost (Chrome died, crashed, or we closed it): the `exit` event
    // may never come (Windows), so watch the pid; kill ours after 3 s; release
    // the entry once the pid is gone (at the latest 6 s after the pipe closed).
    conn.onClose?.(() => {
      entry.lost = true;
      if (exitInfo) return;
      const t0 = Date.now();
      const tick = () => {
        if (exitInfo) return;
        const dead = !this.isAlive(proc.pid ?? -1);
        if (dead && process.platform === "win32" && proc.exitCode === null && proc.signalCode === null) {
          // Windows: the pid can be gone a moment before Node delivers `exit`, and marking it gone now
          // would report the exit without its code (code null instead of e.g. 7). Give `exit` a short
          // time to arrive: it resolves the exit itself, and markGone after that changes nothing.
          setTimeout(() => entry.markGone(), EXIT_CODE_WAIT_MS).unref();
          return;
        }
        if (dead || Date.now() - t0 >= 6000) return entry.markGone();
        if (Date.now() - t0 >= 3000) {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* gone */
          }
        }
        // The first looks are quick: the daemon must learn that a Chrome is gone before a script that starts right
        // after the kill (about 200 ms on Windows) lists the Spaces of the dead browser.
        setTimeout(tick, Date.now() - t0 < 1000 ? 25 : 200).unref();
      };
      tick();
    });
    void exited.then((info) => {
      if (this.entries.get(profile.id) === entry) this.entries.delete(profile.id);
      conn.close?.();
      for (const l of [...this.exitListeners]) {
        try {
          l(info);
        } catch {
          /* listener bug */
        }
      }
      entry.lost = false;
      resolveHandled();
    });
    return instance;
  }
}
