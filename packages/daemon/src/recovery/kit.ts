/**
 * RecoveryKit — the five hook points the composer calls. Everything else (journal, restore, idle
 * clean-up, task log) is inside.
 *
 * ```ts
 * const kit = createRecoveryKit({ host: sdkHost, platform, version: DAEMON_VERSION, log });   // host built first
 * kit.start();                                                    // after the host exists, before the first launch
 * // in ensure(profileId), right after chrome.launch(...) and the UI setup:
 * kit.onBrowserLaunched(profileId, instance.mux);                 // audits CDP use, schedules the restore (not awaited)
 * // in chrome.onExit((info) => ...), FIRST, before sdkHost.detachBrowser(info.profileId):
 * kit.onChromeExit(info);
 * // idle shutdown logic (if any): only when kit.canIdleShutdown()
 * // on daemon close, BEFORE sdkHost.dispose():
 * await kit.close();                                              // or kit.close({ keepSpaces: true }) for an update restart
 * ```
 *
 * @module
 */

import { sdkStateDir } from "@wwt/protocol";
import type { CdpMux, ChromeExitInfo, PlatformInfo } from "@wwt/protocol";

import { createTaskLog } from "../tasklog/index.js";
import type { TaskLog } from "../tasklog/index.js";
import type { RecoveryHost } from "./client.js";
import { journalFile } from "./paths.js";
import { SpaceJournal } from "./journal.js";
import { agentSpacesOf } from "../runner/agent-key.js";
import { RecoveryManager } from "./manager.js";
import type { RecoveryOptions } from "./manager.js";
import { IdleReaper } from "./reaper.js";
import type { IdleReaperOptions } from "./reaper.js";

/** Options of {@link createRecoveryKit}. */
export interface RecoveryKitOptions {
  host: RecoveryHost;
  platform: PlatformInfo;
  /** Product version for the `daemon.start` log record. */
  version: string;
  log?: (message: string) => void;
  /** Use an existing task log (default: `<data root>/logs/tasklog.jsonl`). */
  taskLog?: TaskLog;
  /** Overrides for the manager (ages, limits, clock). */
  manager?: Partial<Omit<RecoveryOptions, "host" | "journal" | "taskLog" | "journalFile">>;
  /** Overrides for the idle clean-up (default 24 h idle, sweep every 15 min). */
  reaper?: Partial<Omit<IdleReaperOptions, "host" | "journal" | "taskLog">>;
  /** `false` turns the idle clean-up off (`WWT_SPACE_IDLE_HOURS=0` in the composer). */
  idleCleanup?: boolean;
}

/** The kit. */
export interface RecoveryKit {
  readonly taskLog: TaskLog;
  readonly journal: SpaceJournal;
  readonly recovery: RecoveryManager;
  readonly reaper: IdleReaper;
  /** Reads the previous run's journal, starts journal, task log subscriptions and the clean-up timer. */
  start(): void;
  /** A Chrome of `profileId` was launched and its mux is usable. */
  onBrowserLaunched(profileId: string, mux: CdpMux): void;
  /** A Chrome exited. Call before `SdkHost.detachBrowser`. */
  onChromeExit(info: ChromeExitInfo): void;
  /** `false` while Spaces exist or wait for a restore. */
  canIdleShutdown(): boolean;
  /** Daemon shutdown, before `SdkHost.dispose()`. */
  close(options?: { keepSpaces?: boolean }): Promise<void>;
}

/** Builds the kit (nothing runs until {@link RecoveryKit.start}). */
export function createRecoveryKit(o: RecoveryKitOptions): RecoveryKit {
  const taskLog = o.taskLog ?? createTaskLog({ platform: o.platform }).log;
  const file = journalFile(o.platform);
  const journal = new SpaceJournal({ file, onError: (e) => o.log?.(`recovery journal: ${e.message}`) });
  // Page labels of restored Spaces live in the SDK state dir the runner gives script processes.
  const recovery = new RecoveryManager({ host: o.host, journal, journalFile: file, taskLog, ledgerDir: sdkStateDir(o.platform), ...(o.log ? { log: o.log } : {}), ...o.manager });
  const reaper = new IdleReaper({ host: o.host, journal, taskLog, ...(o.log ? { log: o.log } : {}), ...o.reaper });
  // Agent keys travel with the Spaces in the journal, so a restart keeps "reopen by name" for the same agent.
  agentSpacesOf(o.host).onRecord = (id, key) => journal.setAgentKey(id, key);
  let closed = false;
  return {
    taskLog,
    journal,
    recovery,
    reaper,
    start() {
      recovery.start();
      o.host.setRestoreGate?.((clientId) => recovery.gate(clientId));
      taskLog.attachRegistry(o.host.store);
      taskLog.daemonStart({ version: o.version, pid: process.pid, resumed: recovery.previousUnclean });
      if (o.idleCleanup !== false) reaper.start();
    },
    onBrowserLaunched(profileId, mux) {
      taskLog.auditCdp(mux, { profileId, onActivity: (spaceId) => journal.touch(spaceId) });
      void recovery.scheduleRestore(profileId);
    },
    onChromeExit(info) {
      recovery.onChromeExit(info);
    },
    canIdleShutdown: () => recovery.canIdleShutdown(),
    async close(options = {}) {
      if (closed) return;
      closed = true;
      reaper.stop();
      o.host.setRestoreGate?.(undefined);
      await recovery.shutdown(options);
      taskLog.daemonStop(options.keepSpaces ? "restart" : "shutdown");
      await taskLog.close();
    },
  };
}
