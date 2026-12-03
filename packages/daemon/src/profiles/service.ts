/**
 * ProfilesService: logic behind host API `profiles.*` / `setup.start` and the
 * CLI commands `setup`, `profile retention`, `profile delete`.
 *
 * It owns no Chrome and no Space code: the daemon wiring passes a
 * {@link SetupHost} (Space/Chrome side) and the `FileProfileStore`.
 *
 * Privacy: only presence of sign-in data is read. Nothing here logs or returns
 * an account name, id, cookie or token.
 *
 * @module
 */

import { HOSTAPI_ERROR, type HostProfile } from "@wwt/protocol/hostapi";
import type { ProfileRetention } from "@wwt/protocol/profile";
import { ProfileError, type FileProfileStore, type SigninStatus } from "@wwt/profile";

/** URL of the settings page shown to the user for the sign-in. */
export const SETUP_URL = "chrome://settings/people";

/** Poll interval of the completion check. */
export const SETUP_POLL_MS = 5_000;

/** After completion (and before the check is true) the first-run window keeps unowned new tabs away from agent Spaces. */
export const FIRST_RUN_WINDOW_MS = 120_000;

/** Store surface used here (the real {@link FileProfileStore} satisfies it). */
export type ProfilesStore = Pick<
  FileProfileStore,
  | "list"
  | "defaultId"
  | "userDataDir"
  | "importFrom"
  | "remove"
  | "retention"
  | "setRetention"
  | "signinState"
  | "signinStatus"
  | "listImportSources"
  | "readImportedExtensions"
  | "create"
> &
  Partial<Pick<FileProfileStore, "setRole">>;

/** Space/Chrome side of the first-run flow, supplied by the daemon wiring. */
export interface SetupHost {
  /**
   * Opens (or reuses) the user-owned settings Space of `profileId` (`createdBy:'user'`,
   * `ownership:'user'`, name "로그인 설정") on {@link SETUP_URL}, launching that profile's
   * Chrome if needed. Must not send any CDP input to the window.
   */
  openSettingsSpace(profileId: string, url: string): Promise<number>;
  /** Opens one more tab (user-owned) in that Space's window. */
  openTab(spaceId: number, url: string): Promise<void>;
  /** `window.show`: brings the Space window to the OS foreground. */
  showWindow(spaceId: number): Promise<void>;
  /** `true` while agent (task) Spaces of that profile exist. */
  hasAgentSpaces(profileId: string): boolean;
  /** `true` while a Chrome of the daemon runs that profile. */
  isRunning(profileId: string): boolean;
  /** Closes the daemon's Chrome of that profile (no-op if none). */
  closeProfile(profileId: string): Promise<void>;
  /** Pushes `setup.completed` to host API subscribers. */
  notifyCompleted(payload: { profileId: string; account?: string }): void;
}

/** Timer hooks (tests). */
export interface Clock {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const realClock: Clock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
};

/** Error carrying a host API code. */
export class ProfilesError extends Error {
  /** Host API / JSON-RPC code ({@link HOSTAPI_ERROR}). */
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "ProfilesError";
    this.code = code;
  }
}

/** Maps a store error to a host API error (others pass through). */
export function toHostApiError(err: unknown): unknown {
  if (err instanceof ProfileError) {
    switch (err.code) {
      case "PROFILE_IN_USE":
        return new ProfilesError(HOSTAPI_ERROR.PROFILE_IN_USE, err.message);
      case "PROFILE_NOT_FOUND":
        return new ProfilesError(HOSTAPI_ERROR.PROFILE_NOT_FOUND, err.message);
      default:
        return new ProfilesError(HOSTAPI_ERROR.INVALID_PARAMS, err.message);
    }
  }
  return err;
}

/** Options of {@link ProfilesService}. */
export interface ProfilesServiceOptions {
  store: ProfilesStore;
  host: SetupHost;
  clock?: Clock;
  pollMs?: number;
  firstRunWindowMs?: number;
}

/** Result of {@link ProfilesService.startSetup}. */
export interface SetupStarted {
  spaceId: number;
  profileId: string;
}

interface Running {
  profileId: string;
  spaceId: number;
  timer: unknown;
  waiters: ((s: SigninStatus) => void)[];
}

/** Profiles and first-run logic. */
export class ProfilesService {
  private readonly store: ProfilesStore;
  private readonly host: SetupHost;
  private readonly clock: Clock;
  private readonly pollMs: number;
  private readonly windowMs: number;
  private readonly running = new Map<string, Running>();
  private readonly firstRunUntil = new Map<string, number>();
  private readonly completed = new Map<string, SigninStatus>();

  constructor(opts: ProfilesServiceOptions) {
    this.store = opts.store;
    this.host = opts.host;
    this.clock = opts.clock ?? realClock;
    this.pollMs = opts.pollMs ?? SETUP_POLL_MS;
    this.windowMs = opts.firstRunWindowMs ?? FIRST_RUN_WINDOW_MS;
  }

  /** `profiles.list`. */
  async list(): Promise<{ profiles: HostProfile[]; retention: ProfileRetention }> {
    const records = await this.store.list();
    const profiles: HostProfile[] = [];
    for (const r of records) {
      profiles.push({
        id: r.id,
        name: r.name,
        isDefault: r.isDefault,
        signinState: await this.store.signinState(r.id),
        running: this.host.isRunning(r.id),
        ...(r.role ? { role: r.role } : {}),
      });
    }
    return { profiles, retention: await this.store.retention() };
  }

  /** `profiles.setRole`: role name in profiles.json (menu bar badge). */
  async setRole(id: string, role: string): Promise<{ id: string; role?: string }> {
    if (!this.store.setRole) throw new ProfilesError(HOSTAPI_ERROR.NOT_AVAILABLE, "this profile store cannot keep role names");
    const known = (await this.store.list()).some((r) => r.id === id);
    if (!known) throw new ProfilesError(HOSTAPI_ERROR.PROFILE_NOT_FOUND, `no profile ${id}`);
    await this.store.setRole(id, role);
    const rec = (await this.store.list()).find((r) => r.id === id);
    return rec?.role ? { id, role: rec.role } : { id };
  }

  /** `profiles.create`: new profile folder (`n-<time>`) with a role name. */
  async createNamed(role: string): Promise<{ id: string; role: string }> {
    if (!this.store.setRole) throw new ProfilesError(HOSTAPI_ERROR.NOT_AVAILABLE, "this profile store cannot keep role names");
    const taken = new Set((await this.store.list()).map((r) => r.id));
    let id = `n-${this.clock.now().toString(36)}`;
    for (let i = 2; taken.has(id); i++) id = `n-${this.clock.now().toString(36)}-${i}`;
    await this.store.create(id, role);
    await this.store.setRole(id, role);
    const rec = (await this.store.list()).find((r) => r.id === id);
    return { id, role: rec?.role ?? role.trim().slice(0, 24) };
  }

  /** `profiles.setRetention`. */
  async setRetention(mode: ProfileRetention): Promise<{ retention: ProfileRetention }> {
    if (mode !== "keep" && mode !== "deleteOnUninstall") throw new ProfilesError(HOSTAPI_ERROR.INVALID_PARAMS, "mode must be keep or deleteOnUninstall");
    await this.store.setRetention(mode);
    return { retention: mode };
  }

  /**
   * `profiles.remove`. Refuses while agent Spaces of the profile exist, closes the
   * daemon's Chrome of it, then deletes (the store re-checks that no Chrome holds it).
   */
  async remove(id: string, backup = false): Promise<{ removed: string; backupPath?: string }> {
    try {
      if (this.host.hasAgentSpaces(id)) {
        throw new ProfilesError(HOSTAPI_ERROR.PROFILE_IN_USE, `agent Spaces of profile ${JSON.stringify(id)} are open; close or finish them first`);
      }
      this.stopSetup(id);
      if (this.host.isRunning(id)) await this.host.closeProfile(id);
      const res = await this.store.remove(id, { backup });
      this.completed.delete(id);
      this.firstRunUntil.delete(id);
      return { removed: id, ...res };
    } catch (err) {
      throw toHostApiError(err);
    }
  }

  /** `setup.start`: opens the sign-in window and starts the 5-second completion check. */
  async startSetup(params: { profileId?: string; sites?: readonly string[]; retention?: ProfileRetention } = {}): Promise<SetupStarted> {
    try {
      const profileId = params.profileId ?? (await this.store.defaultId());
      await this.store.userDataDir(profileId); // creates the folder with owner-only permissions
      if (params.retention) await this.store.setRetention(params.retention);
      const sites = (params.sites ?? []).filter((s) => /^https?:\/\//i.test(s));
      const existing = this.running.get(profileId);
      if (existing) {
        await this.host.showWindow(existing.spaceId);
        return { spaceId: existing.spaceId, profileId };
      }
      this.completed.delete(profileId);
      const spaceId = await this.host.openSettingsSpace(profileId, SETUP_URL);
      for (const site of sites) await this.host.openTab(spaceId, site);
      await this.host.showWindow(spaceId);
      this.firstRunUntil.set(profileId, Number.POSITIVE_INFINITY);
      const run: Running = { profileId, spaceId, timer: undefined, waiters: [] };
      run.timer = this.clock.setInterval(() => void this.check(run), this.pollMs);
      this.running.set(profileId, run);
      void this.check(run);
      return { spaceId, profileId };
    } catch (err) {
      throw toHostApiError(err);
    }
  }

  private async check(run: Running): Promise<void> {
    if (this.running.get(run.profileId) !== run) return;
    let status: SigninStatus;
    try {
      status = await this.store.signinStatus(run.profileId);
    } catch {
      return;
    }
    if (!status.complete) return;
    this.running.delete(run.profileId);
    this.clock.clearInterval(run.timer);
    this.completed.set(run.profileId, status);
    this.firstRunUntil.set(run.profileId, this.clock.now() + this.windowMs);
    this.host.notifyCompleted({ profileId: run.profileId });
    for (const w of run.waiters) w(status);
  }

  /** Stops a running check without completing (user cancelled / profile removed). */
  stopSetup(profileId: string): void {
    const run = this.running.get(profileId);
    if (!run) return;
    this.running.delete(profileId);
    this.clock.clearInterval(run.timer);
    this.firstRunUntil.delete(profileId);
    for (const w of run.waiters) w({ signedIn: false, accountStorage: false, complete: false });
  }

  /**
   * Resolves with the final status when sign-in completes, or `undefined` at the timeout / when stopped.
   */
  waitForSetup(profileId: string, timeoutMs: number): Promise<SigninStatus | undefined> {
    const done = this.completed.get(profileId);
    if (done) return Promise.resolve(done);
    const run = this.running.get(profileId);
    if (!run) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(undefined), timeoutMs);
      run.waiters.push((s) => {
        clearTimeout(t);
        resolve(s.complete ? s : undefined);
      });
    });
  }

  /**
   * `true` during first run: from `setup.start` until 2 minutes after completion. While true the
   * daemon must not attribute tabs without an opener to agent Spaces (extension welcome tabs
   * belong to the user).
   */
  isFirstRunWindow(profileId: string): boolean {
    const until = this.firstRunUntil.get(profileId);
    return until !== undefined && this.clock.now() <= until;
  }

  /** Stops all checks (daemon shutdown). */
  dispose(): void {
    for (const id of [...this.running.keys()]) this.stopSetup(id);
  }
}
