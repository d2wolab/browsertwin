/**
 * Wires IPC server + RunnerService into one runnable daemon around an {@link SdkHostService}.
 * the composition's composition calls {@link startRunnerDaemon} with the real host; `dev-main.ts`
 * calls it with a FakeSdkHost.
 *
 * @module
 */

import { existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_SERVER_NAME, currentPlatform, dataRoot, logsDir, profilesDir, runDir, runScriptsDir, sdkStateDir, socketPath, tokenFile } from "@wwt/protocol";
import type { SdkHostService, PlatformInfo } from "@wwt/protocol";

import { IpcServer } from "../ipc/server.js";
import type { IpcConnection } from "../ipc/server.js";
import { ensurePrivateDir, newToken, writeTokenFile } from "../ipc/security.js";
import { RunnerService } from "./service.js";
import type { RunnerServiceOptions } from "./service.js";
import { findBundledSdk } from "./sdk-locate.js";

/** Env var overriding the worker entry file. */
export const WORKER_ENTRY_ENV = "WWT_WORKER_ENTRY";

/** Options of {@link startRunnerDaemon}. */
export interface RunnerDaemonOptions {
  /** I3 host (real, or a fake in dev/tests). */
  host: SdkHostService;
  /** Server name (default `default`). */
  serverName?: string;
  /** Daemon version for `welcome`. */
  version?: string;
  /** Platform info (tests may point `WWT_DATA_ROOT` through `env`). */
  platform?: PlatformInfo;
  /** SDK entry (default: `WWT_SDK_PATH` or the bundled/dev one). */
  sdkPath?: string;
  /** Worker entry (default: `WWT_WORKER_ENTRY` or the sibling `@wwt/worker` build). */
  workerEntry?: string;
  /** `stream` (default) or `buffered`; `WWT_OUTPUT=buffered` also selects buffered. */
  output?: "stream" | "buffered";
  /** Warm processes (default 2). */
  poolSize?: number;
  /** More environment for script processes (daemon options that scripts read, e.g. `WWT_SNAPSHOT_DELTA`). */
  workerEnv?: Record<string, string>;
  /** Extra RunnerService options (commands, importHandler, status hooks). */
  runner?: Partial<Pick<RunnerServiceOptions, "commands" | "importHandler" | "spaceCount" | "chromeInfo" | "takeNotices" | "sessionIdleMs" | "readProcTable">>;
  /** Host API: connections that say `client: "hostapi"` go here. */
  hostApi?: { handleConnection(connection: IpcConnection): unknown };
  /** Called when the daemon should exit (after `shutdown`). */
  onShutdown?(): void;
  /** Diagnostics sink. */
  log?(line: string): void;
}

/** A running daemon. */
export interface RunnerDaemon {
  readonly service: RunnerService;
  readonly server: IpcServer;
  readonly socketPath: string;
  readonly tokenFile: string;
  /** Daemon token (also in the token file). */
  readonly token: string;
  /** Stops everything and removes the token file. */
  close(): Promise<void>;
}

/** Default worker entry: the `@wwt/worker` build next to this package (monorepo layout). */
export function findWorkerEntry(env: Record<string, string | undefined> = process.env): string {
  const override = env[WORKER_ENTRY_ENV];
  if (override) return resolve(override);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "..", "..", "..", "worker", "dist", "entry.js"), join(here, "worker", "entry.js"), join(here, "..", "worker", "entry.js")];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`worker entry not found (set ${WORKER_ENTRY_ENV}); looked in: ${candidates.join(", ")}`);
  return found;
}

/**
 * Starts the IPC server and the runner.
 * @param options See {@link RunnerDaemonOptions}.
 */
export async function startRunnerDaemon(options: RunnerDaemonOptions): Promise<RunnerDaemon> {
  const platform = options.platform ?? currentPlatform();
  const serverName = options.serverName ?? DEFAULT_SERVER_NAME;
  const version = options.version ?? "0.0.0";
  const sdkPath = options.sdkPath ?? findBundledSdk(undefined, platform.env);
  if (!sdkPath) throw new Error("SDK bundle not found: run `npm run build:sdk` or set WWT_SDK_PATH");
  const output = options.output ?? (platform.env.WWT_OUTPUT === "buffered" ? "buffered" : "stream");
  const tokenPath = tokenFile(platform, serverName);
  // The token file is written only after the pipe is ours: a second daemon that loses the
  // race must not overwrite the running daemon's token.
  const token = newToken();

  const service = new RunnerService({
    host: options.host,
    serverName,
    version,
    spawn: {
      entry: options.workerEntry ?? findWorkerEntry(platform.env),
      sdkPath,
      output,
      env: { ...process.env, ...(options.workerEnv ?? {}) },
      serverName,
      stateDir: sdkStateDir(platform),
    },
    scriptsDir: runScriptsDir(platform),
    poolSize: options.poolSize,
    onShutdown: options.onShutdown,
    log: options.log,
    ...options.runner,
  });
  const server = new IpcServer({
    socketPath: socketPath(platform, serverName),
    token,
    version,
    onConnection: (connection) => {
      if (connection.client === "cli") service.handleConnection(connection);
      else if (connection.client === "hostapi" && options.hostApi) options.hostApi.handleConnection(connection);
      else connection.send({ type: "error", code: "BAD_REQUEST", message: "host API is not served by this daemon build" });
    },
    log: options.log,
  });
  restrictDataDirs(platform, options.log);
  await server.listen();
  writeTokenFile(tokenPath, token);
  service.start();
  return {
    service,
    server,
    socketPath: socketPath(platform, serverName),
    tokenFile: tokenPath,
    token,
    async close() {
      service.close();
      await server.close();
      rmSync(tokenPath, { force: true });
    },
  };
}

/**
 * The data root and its `profiles/`, `run/` and `logs/` folders are this user's only (0700), re-applied at every
 * start: the signed-in Chrome profiles, tokens, sockets and logs live there, and a folder created by an older version
 * (or by `mkdir -p`) inherits 0755. Windows: `run/` and `logs/` get the owner-only ACL; the data root and the
 * profiles keep their ACL (profiles have their own, `@wwt/profile` acl.ts; removing inherited SYSTEM access from a
 * live Chrome profile is not done blindly).
 */
export function restrictDataDirs(platform: PlatformInfo, log?: (message: string) => void): void {
  const dirs = platform.platform === "win32" ? [runDir(platform), logsDir(platform)] : [dataRoot(platform), profilesDir(platform), runDir(platform), logsDir(platform)];
  for (const dir of dirs) {
    const r = ensurePrivateDir(dir);
    if (!r.ok) log?.(`could not make ${dir} private: ${r.detail ?? "unknown error"}`);
  }
}
