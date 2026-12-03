/**
 * Finds the daemon, or starts it detached: connect → on failure take
 * `run/<name>.lock` → spawn detached → wait for `welcome` up to 5 s. Two CLIs that start
 * at once still produce one daemon (the daemon itself refuses a second listener).
 *
 * @module
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { NAMES, currentPlatform, daemonLockFile, socketPath, tokenFile } from "@wwt/protocol/paths";
import type { PlatformInfo } from "@wwt/protocol/paths";

import { IpcClient, IpcConnectError } from "./client.js";

/** Env vars the CLI reads or passes to the daemon. */
export const DAEMON_ENV = {
  /** Daemon executable. */
  bin: "WWT_DAEMON_BIN",
  /** Daemon JS entry (run with `WWT_NODE` or the current Node). */
  entry: "WWT_DAEMON_ENTRY",
  /** Node executable for `WWT_DAEMON_ENTRY`. */
  node: "WWT_NODE",
} as const;

/** How to run the daemon. */
export interface DaemonCommand {
  command: string;
  args: string[];
}

/**
 * Resolves the daemon command for `serverName`, or undefined. Order: `WWT_DAEMON_BIN`,
 * a `wwt-browserd` next to the CLI executable, `WWT_DAEMON_ENTRY`, the monorepo daemon (`dist/main.js`;
 * `WWT_DAEMON_FAKE=1`: the FakeSdkHost dev daemon).
 */
export function resolveDaemonCommand(serverName: string, platform: PlatformInfo = currentPlatform(), moduleDir: string = dirname(fileURLToPath(import.meta.url))): DaemonCommand | undefined {
  const flag = `--server-name=${serverName}`;
  const bin = platform.env[DAEMON_ENV.bin];
  if (bin) return { command: bin, args: [flag] };
  const exeDir = dirname(process.execPath);
  const sibling = join(exeDir, platform.platform === "win32" ? `${NAMES.daemon}.exe` : NAMES.daemon);
  if (existsSync(sibling) && !/node(\.exe)?$/i.test(process.execPath)) return { command: sibling, args: [flag] };
  const node = platform.env[DAEMON_ENV.node] || process.execPath;
  const entry = platform.env[DAEMON_ENV.entry];
  if (entry) return { command: node, args: [entry, flag] };
  // Monorepo: the composed daemon. `WWT_DAEMON_FAKE=1` picks the FakeSdkHost dev daemon (no Chrome).
  const daemonDist = join(moduleDir, "..", "..", "daemon", "dist");
  const dev = platform.env.WWT_DAEMON_FAKE === "1" ? join(daemonDist, "runner", "dev-main.js") : join(daemonDist, "main.js");
  if (existsSync(dev)) return { command: node, args: [dev, flag] };
  return undefined;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Takes the spawn lock; returns a release function, or undefined when someone else holds it. */
function takeLock(file: string): (() => void) | undefined {
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try {
        const age = Date.now() - statSync(file).mtimeMs;
        const owner = Number(readFileSync(file, "utf8"));
        stale = age > 15_000 || (Number.isInteger(owner) && owner > 0 && !pidAlive(owner));
      } catch {
        stale = true;
      }
      if (!stale) return undefined;
      rmSync(file, { force: true });
    }
  }
  return undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Options of {@link connectOrLaunch}. */
export interface LaunchOptions {
  serverName: string;
  version: string;
  platform?: PlatformInfo;
  /** Max wait for a started daemon, ms (default {@link DEFAULT_START_TIMEOUT_MS}). */
  startTimeoutMs?: number;
}

/**
 * Connects to the daemon, starting it when nobody listens.
 * @throws IpcConnectError when the daemon cannot be reached or started.
 */
export async function connectOrLaunch(options: LaunchOptions): Promise<IpcClient> {
  const platform = options.platform ?? currentPlatform();
  const sock = socketPath(platform, options.serverName);
  const token = tokenFile(platform, options.serverName);
  const tryConnect = () => IpcClient.connectPatiently(sock, token, options.version);
  try {
    return await tryConnect();
  } catch (error) {
    if (!(error instanceof IpcConnectError) || (error.reason !== "unreachable" && error.reason !== "token")) throw error;
  }
  const command = resolveDaemonCommand(options.serverName, platform);
  if (!command) throw new IpcConnectError(`no daemon to start: set ${DAEMON_ENV.bin} or ${DAEMON_ENV.entry}`, "unreachable");
  const release = takeLock(daemonLockFile(platform, options.serverName));
  if (release) {
    try {
      const child = spawn(command.command, command.args, { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
      child.on("error", () => {});
      child.unref();
    } catch (error) {
      release();
      throw new IpcConnectError(`cannot start the daemon: ${(error as Error).message}`, "unreachable");
    }
  }
  const deadline = Date.now() + (options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);
  let last: unknown;
  try {
    while (Date.now() < deadline) {
      try {
        return await tryConnect();
      } catch (error) {
        last = error;
        // "auth" is retried until the deadline: the token file of a just-started daemon is written after it listens.
        if (error instanceof IpcConnectError && error.reason === "proto") throw error;
      }
      // 10 ms (was 40): a try is one local connect; the daemon is ready ~30 ms after spawn on a Mac,
      // so a coarse poll added up to 40 ms to every cold start.
      await sleep(10);
    }
  } finally {
    release?.();
  }
  throw new IpcConnectError(`the daemon did not become ready within ${options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS} ms (${(last as Error | undefined)?.message ?? "no answer"})`, "timeout");
}

/**
 * How long the CLI waits for a daemon it started (5 s was too short on a busy Windows PC,
 * where the daemon's ACL calls alone took ~1.7 s each).
 */
export const DEFAULT_START_TIMEOUT_MS = 15_000;
