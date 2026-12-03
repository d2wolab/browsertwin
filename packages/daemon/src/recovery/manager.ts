/**
 * RecoveryManager — rebuilds Spaces after an abnormal Chrome exit or a daemon restart.
 *
 * Flow after Chrome dies unexpectedly:
 * 1. `onChromeExit(info)` (before `SdkHost.detachBrowser`): the journal keeps the profile's Spaces as pending.
 *    The mux has already failed waiting commands with `BTWIN_TASK_HOST_DISCONNECTED`, once per command.
 * 2. The next call that needs the browser launches Chrome lazily; the composer calls `scheduleRestore(profile)`
 *    right after the launch.
 * 3. `restore` recreates every pending Space through the public SDK calls: background window, tabs in order
 *    (http/https/about:blank only), active tab, state text, then ownership (`handOffTaskSpace` for a Space the
 *    user had control of, `completeTaskSpace` for a user-owned one). A user Space is never made agent-owned.
 *
 * After a daemon restart the same flow runs from the journal file of the dead run (`start`).
 * A crash loop is cut: when Chrome dies again within `quickCrashMs` of a restore twice in a row, the pending
 * Spaces are dropped (`recovery.abandoned`).
 *
 * @module
 */

import { RecoveryClient, isSdkError } from "./client.js";
import type { RecoveryHost } from "./client.js";
import { readJournalFile } from "./journal.js";
import { agentSpacesOf } from "../runner/agent-key.js";
import { ledgerInstanceId, remapPageLedger } from "./ledger.js";
import type { LedgerRemapResult } from "./ledger.js";
import type { JournalEntry, SpaceJournal } from "./journal.js";
import type { ChromeExitInfo } from "@wwt/protocol";
import type { TaskLog } from "../tasklog/index.js";

/** Tabs worth reopening: http(s) pages and a blank page. Everything else (`chrome:`, `file:`, `data:`, `javascript:`, `view-source:` …) is skipped. */
export function isRestorableUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) || url === "about:blank";
}

/** Options of {@link RecoveryManager}. */
export interface RecoveryOptions {
  host: RecoveryHost;
  journal: SpaceJournal;
  /** Journal file of this run; its predecessor is read by {@link RecoveryManager.start}. */
  journalFile?: string;
  taskLog?: TaskLog;
  /** Pending Spaces idle for longer than this are not restored (default 24 h, like the clean-up). */
  maxAgeMs?: number;
  /** Tabs restored per Space (default 20). */
  maxTabsPerSpace?: number;
  /** A Chrome death within this time after a restore started counts as a crash loop step (default 30 s). */
  quickCrashMs?: number;
  /** Crash loop steps before pending Spaces are dropped (default 2). */
  maxQuickCrashes?: number;
  /**
   * Before restoring, wait until the host's Spaces and tabs have not changed for this long (default 600 ms,
   * at most `maxSettleMs`, default 5 s): the call that triggered the launch is usually still creating its own window,
   * and real Chrome showed duplicate/late tabs when a restore overlapped it (see the hand-over, "known differences").
   */
  settleMs?: number;
  maxSettleMs?: number;
  /**
   * SDK state dir (`BTWIN_STATE_DIR` of the script processes). When set, the page labels of a restored
   * Space are moved to its reopened tabs (see `ledger.ts`). Without it labels are lost on a restore.
   */
  ledgerDir?: string;
  /** SDK ledger instance id of the scripts of a daemon pid (default `browser-host:<pid>`; tests override it). */
  ledgerInstance?: (daemonPid: number) => string;
  /**
   * A promise while a Chrome is lost but its exit has not been handled yet, else `undefined` (see
   * `ChromeHost.exitPending`). Clients wait for it before they list, create or claim a Space.
   */
  exitPending?: () => Promise<void> | undefined;
  now?: () => number;
  log?: (message: string) => void;
}

/** One restored Space. */
export interface RestoredSpace {
  /** Id in the dead run. */
  oldId: number;
  /** Id on the host now: `oldId` unless that id was taken (then a new one, see {@link RecoveryManager.idMap}). */
  newId: number;
  name: string;
  ownership: JournalEntry["ownership"];
  tabs: number;
  skippedTabs: number;
  /** Page labels carried over to the reopened tabs (`undefined`: no ledger dir, or no labels for the Space). */
  labels?: LedgerRemapResult;
}

/** Result of one restore pass. */
export interface RestoreReport {
  profileId: string;
  restored: RestoredSpace[];
  /** Entries too old to restore. */
  stale: number;
  failed: { oldId: number; name: string; message: string }[];
  /** Entries put back as pending because Chrome went away during the pass. */
  deferred: number;
}

/** The manager. */
export class RecoveryManager {
  /** Report of the last restore pass per profile (diagnostics, tests). */
  readonly reports = new Map<string, RestoreReport>();
  /** Old → new Space id of everything restored in this run (equal unless the old id was taken). */
  readonly idMap = new Map<number, number>();

  private readonly host: RecoveryHost;
  private readonly journal: SpaceJournal;
  private readonly taskLog?: TaskLog;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private readonly maxAgeMs: number;
  private readonly maxTabs: number;
  private readonly quickCrashMs: number;
  private readonly maxQuick: number;
  private readonly settleMs: number;
  private readonly maxSettleMs: number;
  private readonly restoring = new Map<string, Promise<RestoreReport | undefined>>();
  /** Host clients of the running restores (they must not wait on themselves). */
  private readonly restoreClients = new Set<string>();
  private readonly restoreStartedAt = new Map<string, number>();
  private readonly quickCrashes = new Map<string, number>();
  private previousRunUnclean = false;

  constructor(private readonly options: RecoveryOptions) {
    this.host = options.host;
    this.journal = options.journal;
    this.taskLog = options.taskLog;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.maxAgeMs = options.maxAgeMs ?? 24 * 3600_000;
    this.maxTabs = options.maxTabsPerSpace ?? 20;
    this.quickCrashMs = options.quickCrashMs ?? 30_000;
    this.maxQuick = options.maxQuickCrashes ?? 2;
    this.settleMs = options.settleMs ?? 600;
    this.maxSettleMs = options.maxSettleMs ?? 5000;
  }

  // ---------------------------------------------------------------- start / stop

  /**
   * Daemon start: reads the journal file of the previous run. After an unclean end its Spaces become
   * pending (restored when their profile's Chrome launches). Then starts following the Space registry.
   * Call once, before the first browser launch.
   * @returns Number of Spaces pending from the previous run.
   */
  start(): number {
    let adopted = 0;
    const file = this.options.journalFile;
    const previous = file ? readJournalFile(file) : undefined;
    if (previous && !previous.cleanShutdown) {
      this.previousRunUnclean = true;
      const entries = [...previous.live, ...previous.pending]
        .filter((e) => e && typeof e.profileId === "string" && Array.isArray(e.tabs))
        .map((e) => (e.daemonPid === undefined && Number.isSafeInteger(previous.pid) ? { ...e, daemonPid: previous.pid } : e));
      this.journal.adoptPending(entries);
      // Scripts of this run must not get these ids before the restore hands them back.
      this.host.reserveSpaceIds?.(entries.map((e) => e.id));
      adopted = entries.length;
    }
    this.journal.attach(this.host.store);
    void this.journal.flush();
    this.taskLog?.event("recovery.start", { previousRunUnclean: this.previousRunUnclean, pending: adopted });
    this.log(`recovery: previous run ${this.previousRunUnclean ? "ended abnormally" : "ended cleanly or left no journal"}, ${adopted} Space(s) pending`);
    return adopted;
  }

  /** `true` when the previous run ended without a clean shutdown (for `daemon.start` in the task log). */
  get previousUnclean(): boolean {
    return this.previousRunUnclean;
  }

  /**
   * Daemon shutdown. Default: Spaces are gone for good (clean shutdown, nothing restored next start).
   * `keepSpaces: true` (updates): the Spaces are kept pending for the next start.
   */
  async shutdown(options: { keepSpaces?: boolean } = {}): Promise<void> {
    await Promise.allSettled([...this.restoring.values()]);
    if (options.keepSpaces) {
      for (const profileId of new Set(this.liveProfiles())) this.journal.suspendProfile(profileId);
      this.journal.detach();
      await this.journal.flush();
      return;
    }
    this.journal.detach();
    await this.journal.markCleanShutdown();
  }

  private liveProfiles(): string[] {
    return this.host.store.list().map((s) => s.profileId);
  }

  /**
   * For {@link RecoveryHost.setRestoreGate}: while a restore runs, other clients wait for it before they list,
   * create or claim a Space, so a script started right after a crash sees the restored Space with its labels
   * instead of a half-restored one (or making a second Space of the same name).
   */
  gate(clientId: string): Promise<void> | undefined {
    if (this.restoreClients.has(clientId)) return undefined;
    // Chrome died but the daemon has not dropped its Spaces yet: a script that took one of them now would lose it
    // a moment later ("Task space N does not exist"). After the exit is handled the Spaces are pending and a restore
    // (or a fresh Space) follows the normal path.
    const exiting = this.options.exitPending?.();
    if (exiting) return exiting.then(() => this.gate(clientId));
    if (this.restoring.size === 0) return undefined;
    return this.idle();
  }

  /** The daemon must not shut down on idle while this is `false` (Spaces exist or wait for a restore). */
  canIdleShutdown(): boolean {
    return this.journal.liveCount === 0 && this.journal.pending().length === 0;
  }

  // ---------------------------------------------------------------- Chrome exit

  /**
   * A Chrome exited. Call this first in the composer's `chrome.onExit` handler, before `SdkHost.detachBrowser`
   * (which closes the Spaces and would otherwise erase them from the journal).
   */
  onChromeExit(info: ChromeExitInfo): void {
    this.taskLog?.chromeExit(info);
    const lost = this.journal.suspendProfile(info.profileId);
    if (info.expected) {
      this.journal.dropPending(info.profileId);
      this.quickCrashes.delete(info.profileId);
      return;
    }
    const started = this.restoreStartedAt.get(info.profileId);
    const quick = started !== undefined && this.now() - started < this.quickCrashMs;
    const steps = quick ? (this.quickCrashes.get(info.profileId) ?? 0) + 1 : 0;
    this.quickCrashes.set(info.profileId, steps);
    if (steps >= this.maxQuick) {
      const dropped = this.journal.dropPending(info.profileId);
      this.quickCrashes.delete(info.profileId);
      this.taskLog?.event("recovery.abandoned", { profile: info.profileId, spaces: dropped, reason: "crash-loop" });
      this.log(`recovery: Chrome ${info.profileId} died again right after a restore (${steps}x); dropped ${dropped} pending Space(s)`);
      return;
    }
    this.taskLog?.event("recovery.pending", { profile: info.profileId, spaces: lost.length });
    this.log(`recovery: Chrome ${info.profileId} exited abnormally; ${lost.length} Space(s) wait for the next launch`);
  }

  // ---------------------------------------------------------------- restore

  /**
   * Starts a restore of the profile's pending Spaces once its Chrome is tracked by the host. Returns at once;
   * the returned promise resolves with the report (or `undefined` when nothing was pending). Call right after
   * a successful launch (inside the composer's `ensure`), never awaited there.
   */
  scheduleRestore(profileId: string): Promise<RestoreReport | undefined> {
    const running = this.restoring.get(profileId);
    if (running) return running;
    if (this.journal.pending(profileId).length === 0) return Promise.resolve(undefined);
    const p = Promise.resolve()
      .then(() => this.restore(profileId))
      .catch((error) => {
        this.log(`recovery: restore of ${profileId} failed: ${(error as Error).message}`);
        return undefined;
      })
      .finally(() => this.restoring.delete(profileId));
    this.restoring.set(profileId, p);
    return p;
  }

  /** Resolves when no restore is running. */
  async idle(): Promise<void> {
    while (this.restoring.size) await Promise.allSettled([...this.restoring.values()]);
  }

  private async restore(profileId: string): Promise<RestoreReport | undefined> {
    await this.host.attachBrowser(profileId);
    await this.waitForQuiet();
    const taken = this.journal.takePending(profileId);
    if (taken.length === 0) return undefined;
    this.restoreStartedAt.set(profileId, this.now());
    const report: RestoreReport = { profileId, restored: [], stale: 0, failed: [], deferred: 0 };
    const fresh = taken.filter((e) => {
      const stale = this.now() - e.lastActivityAt > this.maxAgeMs;
      if (stale) report.stale++;
      return !stale;
    });
    fresh.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    const client = new RecoveryClient(this.host, "recovery").open();
    this.restoreClients.add(client.id);
    try {
      for (let i = 0; i < fresh.length; i++) {
        const entry = fresh[i]!;
        try {
          report.restored.push(await this.restoreOne(client, entry));
        } catch (error) {
          const message = (error as Error).message;
          if ((error as { unavailable?: boolean }).unavailable) {
            // Chrome is gone again: keep this and the rest for the next launch, do not spin.
            const rest = fresh.slice(i);
            this.journal.adoptPending(rest);
            report.deferred = rest.length;
            break;
          }
          report.failed.push({ oldId: entry.id, name: entry.name, message });
        }
      }
    } finally {
      this.restoreClients.delete(client.id);
      await client.close();
    }
    this.reports.set(profileId, report);
    this.taskLog?.event("recovery.restore", {
      profile: profileId,
      restored: report.restored.length,
      stale: report.stale,
      failed: report.failed.length,
      deferred: report.deferred,
    });
    this.log(`recovery: ${profileId}: restored ${report.restored.length}, stale ${report.stale}, failed ${report.failed.length}, deferred ${report.deferred}`);
    return report;
  }

  /** Resolves when the host's Spaces and tabs stopped changing (or after `maxSettleMs`). */
  private async waitForQuiet(): Promise<void> {
    if (this.settleMs <= 0) return;
    const signature = (): string => this.host.store.list().map((s) => `${s.id}:${s.targetIds.length}`).join(",");
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    const start = Date.now();
    let last = signature();
    let since = Date.now();
    while (Date.now() - since < this.settleMs && Date.now() - start < this.maxSettleMs) {
      await sleep(Math.min(100, this.settleMs));
      const now = signature();
      if (now !== last) {
        last = now;
        since = Date.now();
      }
    }
  }

  private async restoreOne(client: RecoveryClient, entry: JournalEntry): Promise<RestoredSpace> {
    const host = this.host;
    const ref = host.createTaskSpaceWithId && Number.isSafeInteger(entry.id) && entry.id > 0
      ? await host.createTaskSpaceWithId(client.id, entry.name, entry.profileId, entry.id)
      : await host.createTaskSpace(client.id, entry.name, entry.profileId);
    if (isSdkError(ref)) {
      throw Object.assign(new Error(`${ref.error_code}: ${ref.error}`), { unavailable: ref.error_code === "BTWIN_BROWSER_UNAVAILABLE" });
    }
    const spaceId = ref.id;
    host.useTaskSpace(client.id, spaceId);
    this.idMap.set(entry.id, spaceId);
    // The agent that made it can still reopen it by name; no key in the entry: it stays unknown.
    agentSpacesOf(host).record(spaceId, entry.name, entry.agentKey);
    if (spaceId !== entry.id) this.log(`recovery: Space ${entry.id} restored as ${spaceId} (old id taken or not available)`);

    const kept = entry.tabs.map((url, index) => ({ url, index })).filter((t) => isRestorableUrl(t.url)).slice(0, this.maxTabs);
    const blank = host.store.get(spaceId)?.targetIds[0];
    const created: { targetId: string; index: number }[] = [];
    // The window's own blank tab serves as the first tab when the Space's first tab was a blank page.
    const reuseBlank = kept[0]?.url === "about:blank" && blank !== undefined;
    for (const [i, tab] of kept.entries()) {
      if (i === 0 && reuseBlank) {
        created.push({ targetId: blank!, index: tab.index });
        continue;
      }
      const r = await host.createTab(client.id, tab.url);
      if (!isSdkError(r)) created.push({ targetId: r.targetId, index: tab.index });
    }
    if (!reuseBlank && created.length > 0 && blank) client.cdp("Target.closeTarget", { targetId: blank });
    // Labels first, before the state and ownership calls: the sooner they point at live tabs, the smaller the
    // window in which a script's reconcile could drop them.
    const labels = await this.carryLabels(entry, spaceId, created);
    const wanted = entry.activeIndex === undefined ? undefined : created.find((c) => c.index === entry.activeIndex);
    if (wanted && wanted !== created[created.length - 1]) client.cdp("Target.activateTarget", { targetId: wanted.targetId });
    if (entry.stateText) await host.setAgentTaskState(client.id, entry.stateText);

    if (entry.ownership === "agentDelegatedToUser") await host.handOffTaskSpace(client.id);
    else if (entry.ownership === "user") await host.completeTaskSpace(client.id);
    if (entry.userTouched) this.journal.protect(spaceId);
    return {
      oldId: entry.id,
      newId: spaceId,
      name: entry.name,
      ownership: entry.ownership,
      tabs: created.length,
      skippedTabs: entry.tabs.length - created.length,
      ...(labels ? { labels } : {}),
    };
  }

  /** Moves the SDK page labels of the old Space to the reopened tabs. Failures are logged, never fatal. */
  private async carryLabels(entry: JournalEntry, spaceId: number, created: readonly { targetId: string; index: number }[]): Promise<LedgerRemapResult | undefined> {
    const dir = this.options.ledgerDir;
    if (!dir || !entry.targetIds) return undefined;
    const instance = this.options.ledgerInstance ?? ledgerInstanceId;
    const targets = new Map<string, string>();
    for (const c of created) {
      const old = entry.targetIds[c.index];
      if (old) targets.set(old, c.targetId);
    }
    try {
      const result = await remapPageLedger({
        dir,
        fromInstance: instance(entry.daemonPid ?? process.pid),
        toInstance: instance(process.pid),
        fromSpaceId: entry.id,
        toSpaceId: spaceId,
        targets,
      });
      if (result) this.taskLog?.event("recovery.labels", { spaceId, kept: result.kept.length, dropped: result.dropped.length });
      return result;
    } catch (error) {
      this.log(`recovery: page labels of Space ${spaceId} not carried over: ${(error as Error).message}`);
      return undefined;
    }
  }
}
