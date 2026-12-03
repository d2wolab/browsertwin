/**
 * `profiles.*`: thin calls into the profiles module's ProfileStore.
 * No method here returns cookies, page storage or any secret (S3); sign-in state
 * is the account name and whether account storage exists.
 *
 * @module
 */

import { HOSTAPI_ERROR } from "@wwt/protocol";
import type { HostApiMethods, HostProfile, ProfileRetention, SpaceRegistry } from "@wwt/protocol";

import type { HostApiDeps } from "./deps.js";
import { HostApiError, invalidParams, notAvailable } from "./errors.js";

type Store = NonNullable<HostApiDeps["profiles"]>;

/** `profiles.*` handlers. */
export class HostProfiles {
  constructor(
    private readonly deps: Pick<HostApiDeps, "profiles" | "profilesService" | "profileRunning" | "closeProfileBrowser"> & { registry: SpaceRegistry },
  ) {}

  private store(): Store {
    if (!this.deps.profiles) throw notAvailable("profile store is not available in this daemon build");
    return this.deps.profiles;
  }

  /** `profiles.list`. */
  async list(): Promise<HostApiMethods["profiles.list"]["result"]> {
    const svc = this.deps.profilesService;
    if (svc) return mapped(() => svc.list());
    const store = this.store();
    const records = await store.list();
    const profiles: HostProfile[] = [];
    for (const r of records) {
      let signinState;
      try {
        signinState = await store.signinState(r.id);
      } catch {
        signinState = { accountStorage: false };
      }
      const p: HostProfile = { id: r.id, name: r.name, isDefault: r.isDefault, signinState: { ...signinState } };
      if (r.role) p.role = r.role;
      if (this.deps.profileRunning) p.running = this.deps.profileRunning(r.id);
      profiles.push(p);
    }
    return { profiles, retention: await store.retention() };
  }

  /** `profiles.setRetention`. */
  async setRetention(params: Record<string, unknown>): Promise<{ retention: ProfileRetention }> {
    const mode = params.mode;
    if (mode !== "keep" && mode !== "deleteOnUninstall") throw invalidParams('mode must be "keep" or "deleteOnUninstall"');
    if (this.deps.profilesService) return mapped(() => this.deps.profilesService!.setRetention(mode));
    const store = this.store();
    await store.setRetention(mode);
    return { retention: await store.retention() };
  }

  /** `profiles.setRole`: role name kept in profiles.json (menu bar badge). */
  async setRole(params: Record<string, unknown>): Promise<{ id: string; role?: string }> {
    const { id, role } = params;
    if (typeof id !== "string" || id.length === 0) throw invalidParams("id must be a non-empty string");
    if (typeof role !== "string") throw invalidParams("role must be a string");
    if (this.deps.profilesService?.setRole) return mapped(() => this.deps.profilesService!.setRole!(id, role));
    const store = this.store();
    if (!store.setRole) throw notAvailable("this profile store cannot keep role names");
    if (!(await store.list()).some((r) => r.id === id)) throw new HostApiError(HOSTAPI_ERROR.PROFILE_NOT_FOUND, `no profile ${id}`);
    await store.setRole(id, role);
    const rec = (await store.list()).find((r) => r.id === id);
    return rec?.role ? { id, role: rec.role } : { id };
  }

  /** `profiles.create`: a new profile with a role name; the daemon picks the id. */
  async create(params: Record<string, unknown>): Promise<{ id: string; role: string }> {
    const role = typeof params.role === "string" ? params.role.trim() : "";
    if (!role) throw invalidParams("role must be a non-empty string");
    const svc = this.deps.profilesService;
    if (!svc?.createNamed) throw notAvailable("this daemon cannot create profiles");
    return mapped(() => svc.createNamed!(role));
  }

  /** `profiles.remove`: refuses while agent Spaces of the profile are open; closes its Chrome first. */
  async remove(params: Record<string, unknown>): Promise<{ removed: string; backupPath?: string }> {
    const id = params.id;
    if (typeof id !== "string" || id.length === 0) throw invalidParams("id must be a non-empty string");
    if (params.backup !== undefined && typeof params.backup !== "boolean") throw invalidParams("backup must be a boolean");
    if (this.deps.profilesService) return mapped(() => this.deps.profilesService!.remove(id, params.backup === true));
    const store = this.store();
    const known = (await store.list()).some((r) => r.id === id);
    if (!known) throw new HostApiError(HOSTAPI_ERROR.PROFILE_NOT_FOUND, `no profile ${id}`);
    const busy = this.deps.registry.list().filter((s) => s.profileId === id && s.createdBy === "agent");
    if (busy.length) {
      throw new HostApiError(HOSTAPI_ERROR.PROFILE_IN_USE, `profile ${id} has open agent Spaces: ${busy.map((s) => s.id).join(", ")}`, {
        spaceIds: busy.map((s) => s.id),
      });
    }
    if (this.deps.profileRunning?.(id)) {
      if (!this.deps.closeProfileBrowser) throw new HostApiError(HOSTAPI_ERROR.PROFILE_IN_USE, `Chrome of profile ${id} is running`);
      await this.deps.closeProfileBrowser(id);
    }
    const r = await store.remove(id, { backup: params.backup === true });
    return r.backupPath ? { removed: id, backupPath: r.backupPath } : { removed: id };
  }
}

/** Keeps a numeric host API `code` of the profiles module's errors (ProfilesError). */
export async function mapped<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "number" && !(error instanceof HostApiError)) throw new HostApiError(code, (error as Error).message);
    throw error;
  }
}
