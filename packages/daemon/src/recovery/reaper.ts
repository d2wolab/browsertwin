/**
 * IdleReaper — closes agent Spaces nobody has used for a long time (default 24 h). Irreversible, so the rules are strict:
 * a Space is closed only when ALL of these hold at the moment of closing:
 * - it was created by the agent (`createdBy === 'agent'`),
 * - the agent still owns it (`ownership === 'agent'`), it is not waiting to be resumed (`resumePending`),
 * - it was never touched by the user: not user-created, never handed over, never user-owned, not a restored user Space
 *   (the journal's `userTouched`),
 * - it has been idle (no events, no CDP traffic of its Space) for `idleMs`.
 * It closes through `closeTaskSpace` of the SDK host, which re-checks ownership itself.
 * Extra paths of a Space (per-Space state folders) are removed with the long-path safe {@link removeTree}.
 *
 * @module
 */

import { RecoveryClient, isSdkError } from "./client.js";
import type { RecoveryHost } from "./client.js";
import type { JournalEntry, SpaceJournal } from "./journal.js";
import type { TaskLog } from "../tasklog/index.js";
import { removeTree } from "../tasklog/secure.js";

/** Options of {@link IdleReaper}. */
export interface IdleReaperOptions {
  host: RecoveryHost;
  journal: SpaceJournal;
  taskLog?: TaskLog;
  /** Idle time before a Space is closed (default 24 h). */
  idleMs?: number;
  /** Sweep interval (default 15 min). */
  intervalMs?: number;
  /** Paths to delete after a Space was closed (e.g. its state folder); long paths are handled. */
  pathsOf?: (entry: Readonly<JournalEntry>) => string[];
  now?: () => number;
  log?: (message: string) => void;
}

/** The reaper. */
export class IdleReaper {
  private timer: ReturnType<typeof setInterval> | undefined;
  private sweeping: Promise<number[]> | undefined;
  private readonly now: () => number;
  private readonly idleMs: number;

  constructor(private readonly options: IdleReaperOptions) {
    this.now = options.now ?? Date.now;
    this.idleMs = options.idleMs ?? 24 * 3600_000;
  }

  /** Starts the periodic sweep. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep().catch(() => undefined), this.options.intervalMs ?? 15 * 60_000);
    this.timer.unref?.();
  }

  /** Stops the periodic sweep. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Spaces that would be closed right now (no side effects). */
  candidates(): number[] {
    return this.options.host.store.list().filter((s) => this.eligible(s.id)).map((s) => s.id);
  }

  private eligible(spaceId: number): boolean {
    const { host, journal } = this.options;
    const space = host.store.get(spaceId);
    const entry = journal.entry(spaceId);
    if (!space || !entry) return false;
    if (space.createdBy !== "agent" || space.ownership !== "agent" || space.resumePending) return false;
    if (entry.userTouched || entry.createdBy !== "agent") return false;
    return this.now() - entry.lastActivityAt >= this.idleMs;
  }

  /** One sweep. @returns Ids of the closed Spaces. */
  sweep(): Promise<number[]> {
    this.sweeping ??= this.run().finally(() => (this.sweeping = undefined));
    return this.sweeping;
  }

  private async run(): Promise<number[]> {
    const { host, journal, taskLog } = this.options;
    const closed: number[] = [];
    const ids = this.candidates();
    if (ids.length === 0) return closed;
    const client = new RecoveryClient(host, "reaper").open();
    try {
      for (const id of ids) {
        if (!this.eligible(id)) continue; // re-check: it may have been used or handed over since
        const entry = journal.entry(id);
        const idleHours = entry ? Math.round(((this.now() - entry.lastActivityAt) / 3600_000) * 10) / 10 : undefined;
        host.useTaskSpace(client.id, id);
        const r = await host.closeTaskSpace(client.id);
        if (isSdkError(r)) {
          this.options.log?.(`cleanup: Space ${id} not closed (${r.error_code})`);
          continue;
        }
        closed.push(id);
        taskLog?.event("cleanup.closed", { spaceId: id, idleHours });
        for (const p of (entry && this.options.pathsOf?.(entry)) || []) await removeTree(p).catch((e) => this.options.log?.(`cleanup: ${(e as Error).message}`));
      }
    } finally {
      await client.close();
    }
    return closed;
  }
}
