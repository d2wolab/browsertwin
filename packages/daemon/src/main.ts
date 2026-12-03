/**
 * wwt-browserd entry point. Composition lives in `src/compose/**`.
 * {@link DAEMON_MODULES} names each slot, the frozen interface it provides and the owning session.
 *
 * @module
 */

import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { applyEnvAliases, currentPlatform, describePaths, DEFAULT_SERVER_NAME, NAMES } from "@wwt/protocol";

/** One composition slot. */
export interface DaemonModuleSlot {
  /** Slot key (directory under `src/`). */
  key: string;
  /** Frozen interface the module implements. */
  provides: string;
  /** Owning session. */
  owner: number;
}

/**
 * Composition slots (diagnostics).
 */
export const DAEMON_MODULES: readonly DaemonModuleSlot[] = [
  { key: "chrome", provides: "I8 ChromeHost", owner: 4 },
  { key: "cdp", provides: "I4 CdpMux", owner: 4 },
  { key: "input", provides: "I4 AgentInputLog + InputHumanizer", owner: 4 },
  { key: "profiles", provides: "I9 ProfileStore", owner: 9 },
  { key: "spaces", provides: "I5 SpaceRegistry", owner: 6 },
  { key: "ownership", provides: "I5 SpaceControl", owner: 6 },
  { key: "sdk-host", provides: "I3 SdkHostService", owner: 6 },
  { key: "snapshot", provides: "I6 SnapshotEngine (@wwt/snapshot)", owner: 7 },
  { key: "ui", provides: "I7 Overlay/InputWatcher/ExtensionBridge", owner: 8 },
  { key: "runner", provides: "I2 ScriptPool", owner: 5 },
  { key: "ipc", provides: "I1 IPC server", owner: 5 },
  { key: "hostapi", provides: "I11 HostApiServer", owner: 16 },
  { key: "recovery", provides: "restart recovery", owner: 14 },
  { key: "tasklog", provides: "task log", owner: 14 },
];

/** Options of {@link startDaemon}. */
export interface StartDaemonOptions {
  /** argv without node/script (default `process.argv.slice(2)`). */
  argv?: readonly string[];
}

/**
 * Starts the composed daemon and runs until `shutdown` or a signal.
 * Prints `wwt-browserd ready <pid>` on stdout once the IPC server listens.
 * @returns Exit code.
 */
export async function startDaemon(options: StartDaemonOptions = {}): Promise<number> {
  const { traceMark } = await import("./sdk-host/trace.js");
  traceMark("daemon.main", { uptimeMs: Math.round(process.uptime() * 1000) });
  applyEnvAliases(process.env); // BTWIN_* -> WWT_* (a daemon started by the menu bar app gets them unchanged)
  const { composeDaemon } = await import("./compose/daemon.js");
  const { readDaemonConfig } = await import("./compose/config.js");
  const { applySettingsFile, settingsFile } = await import("./compose/settings-file.js");
  // Options saved by the menu bar app; the environment wins, no file = defaults.
  const settings = applySettingsFile(settingsFile(currentPlatform()), process.env);
  const config = readDaemonConfig(options.argv);
  // A daemon started by the CLI has no stderr; WWT_DAEMON_LOG=<file> appends the diagnostics there.
  const logFile = process.env.WWT_DAEMON_LOG;
  const log = (line: string): void => {
    const text = `[${NAMES.daemon} ${new Date().toISOString()}] ${line}\n`;
    process.stderr.write(text);
    if (logFile) {
      try {
        appendFileSync(logFile, text);
      } catch {
        /* diagnostics only */
      }
    }
  };
  if (settings.applied.length || settings.overridden.length || settings.ignored.length) {
    log(`settings file: applied [${settings.applied.join(", ")}] env-wins [${settings.overridden.join(", ")}] ignored [${settings.ignored.join(", ")}]`);
  }
  let done!: (code: number) => void;
  const finished = new Promise<number>((r) => (done = r));
  let daemon: Awaited<ReturnType<typeof composeDaemon>>;
  try {
    daemon = await composeDaemon({ config, onExit: () => done(0), log });
  } catch (error) {
    process.stderr.write(`${NAMES.daemon}: ${(error as Error).message}\n`);
    return 1;
  }
  const stop = (): void => void daemon.close().finally(() => done(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  traceMark("daemon.ready");
  // `--prewarm` (menu bar app option) starts Chrome now, so the first task does not wait for it.
  if (config.prewarm) {
    void daemon.host.attachBrowser(config.profileId).then(
      () => traceMark("prewarm.done"),
      (e: unknown) => log(`prewarm failed: ${(e as Error).message}`),
    );
  }
  process.stdout.write(`${NAMES.daemon} ready ${process.pid}\n`);
  return finished;
}

/** Prints the composition slots and paths (diagnostics, `--describe`). */
export function describeDaemon(serverName: string = DEFAULT_SERVER_NAME): string {
  const paths = describePaths(currentPlatform(), serverName);
  const lines = [`${NAMES.daemon} (server ${serverName})`, `socket ${paths.socketPath}`, ...DAEMON_MODULES.map((m) => `  slot ${m.key}: ${m.provides} [session ${m.owner}]`)];
  return lines.join("\n") + "\n";
}

const invokedDirectly = !!process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    // Never start a daemon for a help request (it would open the default data root).
    process.stdout.write(
      `${NAMES.daemon}: the background process of the CLI; the CLI starts it when needed.\n` +
        "  --server-name=<name>  IPC server name (default: default)\n" +
        "  --profile=<id>        default profile id (default: default)\n" +
        "  --prewarm             launch the default profile's Chrome right after start\n" +
        "  --describe            print the composition slots and paths, then exit\n" +
        "  --help, -h            print this text, then exit\n",
    );
  } else if (argv.includes("--describe")) {
    const nameArg = argv.find((a) => a.startsWith("--server-name="));
    process.stdout.write(describeDaemon(nameArg?.slice("--server-name=".length)));
  } else {
    process.exitCode = await startDaemon({ argv });
    process.exit(process.exitCode);
  }
}
