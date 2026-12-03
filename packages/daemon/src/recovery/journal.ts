/**
 * SpaceJournal — what recovery needs to rebuild windows after Chrome or the daemon died:
 * per Space its name, creator, owner, tab URLs and active tab, plus activity times for the idle clean-up.
 *
 * It follows the {@link SpaceRegistry} events, keeps live entries in memory and writes them (debounced,
 * atomically, owner-only) to `<data root>/run/recovery/spaces.json`. Tab URLs are stored in full because
 * restoring needs them; the file lives in the private data root next to the Chrome profile, and the task log
 * never sees them.
 *
 * Entries of a Chrome that died stay as `pending` until restored; the `closed` events that `detachBrowser`
 * produces for them are ignored once {@link SpaceJournal.suspendProfile} ran (call it before `detachBrowser`).
 *
 * @module
 */

import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { ControlEvent, Space, SpaceCreatedBy, SpaceOwnership, SpaceRegistry, TabsChangedEvent, Unsubscribe, UserControlReason } from "@wwt/protocol";

import { ensureOwnerOnlyDir } from "../tasklog/secure.js";
import type { SecureOptions } from "../tasklog/secure.js";

/** Version of the journal file. */
export const JOURNAL_VERSION = 1;

/** One Space as recovery remembers it. */
export interface JournalEntry {
  /** Space id at the time. A restore gives the Space this id again when it is free. */
  id: number;
  name: string;
  createdBy: SpaceCreatedBy;
  ownership: SpaceOwnership;
  reason?: UserControlReason;
  profileId: string;
  /** Tab URLs in window order. */
  tabs: string[];
  /** CDP target ids of `tabs` (same order), so the SDK's page labels can be moved to the reopened tabs. */
  targetIds?: string[];
  /** Pid of the daemon the Space lived in (its scripts' SDK ledger instance). Absent = this daemon. */
  daemonPid?: number;
  /** Index into `tabs` of the logical active tab. */
  activeIndex?: number;
  stateText: string;
  createdAt: number;
  /** Last activity (events and CDP traffic of the Space), epoch ms. */
  lastActivityAt: number;
  /** The Space was ever owned by the user, created by the user, or handed to the user. Such Spaces are never cleaned up. */
  userTouched: boolean;
  /**
   * Agent key of the run that made it (`runner/agent-key.ts`: `id:<hash>`, `session:<id>` or `proc:<pid>:<start>`),
   * so after a restart `taskSpace("<name>")` still reopens it for that agent. Absent: made without a key.
   */
  agentKey?: string;
}

/** Content of the journal file. */
export interface JournalFile {
  v: number;
  /** Pid of the daemon that wrote it. */
  pid: number;
  savedAt: number;
  /** `true` after a clean shutdown: nothing to restore. */
  cleanShutdown: boolean;
  live: JournalEntry[];
  pending: JournalEntry[];
}

/** Options of {@link SpaceJournal}. */
export interface SpaceJournalOptions {
  /** Journal file; without it nothing is persisted. */
  file?: string;
  /** Restriction settings for the folder (tests inject `run`). */
  secure?: SecureOptions;
  /** Delay before a change is written (default 400 ms). */
  debounceMs?: number;
  now?: () => number;
  /** Failures of the journal itself. */
  onError?: (error: Error) => void;
}

/** Reads the journal file of a previous run. Corrupt or missing files give `undefined`. */
export function readJournalFile(file: string): JournalFile | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<JournalFile>;
    if (parsed?.v !== JOURNAL_VERSION || !Array.isArray(parsed.live) || !Array.isArray(parsed.pending)) return undefined;
    return parsed as JournalFile;
  } catch {
    return undefined;
  }
}

/** The journal. */
export class SpaceJournal {
  private readonly live = new Map<number, JournalEntry>();
  private pendingEntries: JournalEntry[] = [];
  private readonly suspended = new Set<number>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private writing: Promise<void> = Promise.resolve();
  private offs: Unsubscribe[] = [];
  private clean = false;
  private dirty = false;
  private dirReady = false;

  constructor(private readonly options: SpaceJournalOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  // ---------------------------------------------------------------- following the registry

  /** Starts following `registry` (also records its current Spaces). */
  attach(registry: SpaceRegistry): Unsubscribe {
    for (const s of registry.list()) this.onCreated(s);
    const offs = [
      registry.events.on("created", (s) => this.onCreated(s)),
      registry.events.on("closed", (e) => this.onClosed(e.spaceId)),
      registry.events.on("tabsChanged", (e) => this.onTabs(e)),
      registry.events.on("control", (e) => this.onControl(e)),
      registry.events.on("stateChanged", (e) => {
        const entry = this.live.get(e.spaceId);
        if (!entry) return;
        entry.stateText = e.stateText;
        this.touch(e.spaceId);
      }),
    ];
    const off = (): void => offs.forEach((f) => f());
    this.offs.push(off);
    return off;
  }

  private onCreated(s: Space): void {
    // A restored Space keeps its old id: that id is live again, not a dead Chrome's pending Space.
    this.suspended.delete(s.id);
    this.live.set(s.id, {
      id: s.id,
      name: s.name,
      createdBy: s.createdBy,
      ownership: s.ownership,
      ...(s.reason ? { reason: s.reason } : {}),
      profileId: s.profileId,
      tabs: [],
      stateText: s.stateText,
      createdAt: s.createdAt,
      lastActivityAt: this.now(),
      userTouched: s.createdBy !== "agent" || s.ownership !== "agent",
    });
    this.markDirty();
  }

  private onClosed(spaceId: number): void {
    if (this.suspended.has(spaceId)) return; // the Chrome died: the Space is pending, not closed
    if (this.live.delete(spaceId)) this.markDirty();
  }

  private onTabs(e: TabsChangedEvent): void {
    const entry = this.live.get(e.spaceId);
    if (!entry || this.suspended.has(e.spaceId)) return;
    entry.tabs = e.tabs.map((t) => journalUrl(t.url));
    entry.targetIds = e.tabs.map((t) => t.targetId);
    const active = e.activeTargetId === undefined ? -1 : e.tabs.findIndex((t) => t.targetId === e.activeTargetId);
    if (active >= 0) entry.activeIndex = active;
    else delete entry.activeIndex;
    this.touch(e.spaceId);
  }

  private onControl(e: ControlEvent): void {
    const entry = this.live.get(e.spaceId);
    if (!entry || this.suspended.has(e.spaceId)) return;
    entry.ownership = e.to;
    if (e.to === "agentDelegatedToUser") entry.reason = e.reason ?? "manual_takeover";
    else delete entry.reason;
    if (e.from !== "agent" || e.to !== "agent") entry.userTouched = true;
    this.touch(e.spaceId);
  }

  // ---------------------------------------------------------------- activity

  /** Marks activity of a Space (events, CDP traffic). */
  touch(spaceId: number): void {
    const entry = this.live.get(spaceId);
    if (!entry || this.suspended.has(spaceId)) return;
    entry.lastActivityAt = this.now();
    this.markDirty();
  }

  /** Remembers which agent key made a Space (written with the Space, restored with it). */
  setAgentKey(spaceId: number, key: string): void {
    const entry = this.live.get(spaceId);
    if (!entry || entry.agentKey === key) return;
    entry.agentKey = key;
    this.markDirty();
  }

  /** Marks a Space as never to be cleaned up (used for restored user Spaces). */
  protect(spaceId: number): void {
    const entry = this.live.get(spaceId);
    if (entry && !entry.userTouched) {
      entry.userTouched = true;
      this.markDirty();
    }
  }

  /** Live entry of a Space. */
  entry(spaceId: number): Readonly<JournalEntry> | undefined {
    return this.live.get(spaceId);
  }

  /** Number of live Spaces (the daemon must not idle-shut-down while this is above 0). */
  get liveCount(): number {
    return this.live.size;
  }

  // ---------------------------------------------------------------- loss and restore

  /**
   * The Chrome of `profileId` is gone: its live entries become pending (restorable) and their later
   * `closed` events are ignored. Call before `SdkHost.detachBrowser`.
   * @returns The entries now pending for that profile.
   */
  suspendProfile(profileId: string): JournalEntry[] {
    const lost: JournalEntry[] = [];
    for (const entry of this.live.values()) {
      if (entry.profileId !== profileId) continue;
      this.suspended.add(entry.id);
      lost.push({ ...entry, tabs: [...entry.tabs], ...(entry.targetIds ? { targetIds: [...entry.targetIds] } : {}) });
    }
    for (const entry of lost) this.live.delete(entry.id);
    this.pendingEntries.push(...lost);
    if (lost.length) this.markDirty();
    return lost;
  }

  /** Drops what is pending for a profile (expected exit, or recovery gave up). */
  dropPending(profileId: string): number {
    const before = this.pendingEntries.length;
    this.pendingEntries = this.pendingEntries.filter((e) => e.profileId !== profileId);
    if (this.pendingEntries.length !== before) this.markDirty();
    return before - this.pendingEntries.length;
  }

  /** Takes (removes and returns) the pending entries of a profile. They are written back by {@link putBack} on failure. */
  takePending(profileId: string): JournalEntry[] {
    const mine = this.pendingEntries.filter((e) => e.profileId === profileId);
    this.pendingEntries = this.pendingEntries.filter((e) => e.profileId !== profileId);
    if (mine.length) this.markDirty();
    return mine;
  }

  /** Pending entries (a copy). */
  pending(profileId?: string): JournalEntry[] {
    return this.pendingEntries.filter((e) => profileId === undefined || e.profileId === profileId).map((e) => ({ ...e, tabs: [...e.tabs], ...(e.targetIds ? { targetIds: [...e.targetIds] } : {}) }));
  }

  /** Adds entries of a previous run (loaded from its file) as pending. */
  adoptPending(entries: readonly JournalEntry[]): void {
    this.pendingEntries.push(...entries.map((e) => ({ ...e, tabs: [...e.tabs], ...(e.targetIds ? { targetIds: [...e.targetIds] } : {}) })));
    if (entries.length) this.markDirty();
  }

  // ---------------------------------------------------------------- persistence

  /** Marks the run as cleanly finished (nothing to restore next time) and writes immediately. */
  async markCleanShutdown(): Promise<void> {
    this.clean = true;
    this.live.clear();
    this.pendingEntries = [];
    await this.flush();
  }

  /** Stops following the registry and the debounce timer (does not write). */
  detach(): void {
    for (const off of this.offs.splice(0)) off();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private markDirty(): void {
    this.dirty = true;
    this.clean = false;
    if (!this.options.file || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.options.debounceMs ?? 400);
    this.timer.unref?.();
  }

  /** Writes the file now (atomic replace). */
  flush(): Promise<void> {
    const file = this.options.file;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!file || (!this.dirty && !this.clean)) return this.writing;
    this.dirty = false;
    const body: JournalFile = {
      v: JOURNAL_VERSION,
      pid: process.pid,
      savedAt: this.now(),
      cleanShutdown: this.clean,
      live: [...this.live.values()],
      pending: this.pendingEntries,
    };
    const text = JSON.stringify(body);
    this.writing = this.writing.then(async () => {
      try {
        const dir = dirname(file);
        if (!this.dirReady) {
          ensureOwnerOnlyDir(dir, this.options.secure);
          this.dirReady = true;
        }
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, text, { encoding: "utf8", mode: 0o600 });
        await rename(tmp, file);
      } catch (error) {
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    });
    return this.writing;
  }
}

/** Query parameter names that carry credentials or one-time codes (matched case-insensitively, as whole words). */
const SECRET_PARAM = /(^|[_-])(token|access[_-]?token|id[_-]?token|refresh[_-]?token|code|auth|authorization|session|sessionid|sid|key|api[_-]?key|secret|password|passwd|pwd|otp|sig|signature|ticket|jwt|saml\w*)([_-]|$)/i;

/**
 * What the recovery journal keeps of a tab's URL (it is written to disk, 0600, under the private data root): the
 * fragment is dropped (OAuth implicit-flow tokens live there) and query parameters named like credentials or
 * one-time codes are removed; the rest of the query stays, so a restored tab still opens the same page.
 * Unparsable URLs are kept without their fragment.
 */
export function journalUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return url.split("#")[0]!;
    u.hash = "";
    for (const name of [...u.searchParams.keys()]) if (SECRET_PARAM.test(name)) u.searchParams.delete(name);
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
    }
    return u.href;
  } catch {
    return url.split("#")[0]!;
  }
}
