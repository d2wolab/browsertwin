/**
 * What the SDK host needs from the rest of the daemon: profiles (I9) and one
 * running Chrome per profile (I8 mux + I7 extension bridge). Composition
 * adapts ProfileStore / ChromeHost / ExtensionBridge to these.
 *
 * @module
 */

import type { CdpMux, SdkProfileInfo, ExtensionBridge, ProfileStore } from "@wwt/protocol";

/** Profiles visible to `listProfiles` (internal auth profiles already excluded). */
export interface ProfileSource {
  list(): Promise<SdkProfileInfo[]>;
}

/** One running Chrome as the SDK host sees it. */
export interface BrowserHandle {
  /** Multiplexer over its CDP connection. */
  mux: CdpMux;
  /** Companion extension bridge, if loaded (D-EXT). */
  bridge?: ExtensionBridge;
}

/** Starts or returns the Chrome of a profile. */
export interface BrowserProvider {
  /** Running browser for the profile, launching it if needed. Rejects when Chrome cannot run. */
  ensure(profileId: string): Promise<BrowserHandle>;
}

/** Adapts an I9 {@link ProfileStore} to {@link ProfileSource}. */
export function profilesFromStore(store: Pick<ProfileStore, "list">): ProfileSource {
  return {
    async list() {
      const records = await store.list();
      return records.map((r) => ({ id: r.id, name: r.name, isDefault: r.isDefault }));
    },
  };
}

/** Fixed profile list (tests, single-profile runs). */
export function staticProfiles(profiles: SdkProfileInfo[]): ProfileSource {
  return { list: async () => profiles.map((p) => ({ ...p })) };
}

/** Provider over already running browsers (tests, or a composer that launches up front). */
export function staticBrowsers(map: Record<string, BrowserHandle>): BrowserProvider {
  return {
    async ensure(profileId) {
      const b = map[profileId];
      if (!b) throw Object.assign(new Error(`no browser for profile ${profileId}`), { code: "LAUNCH_FAILED" });
      return b;
    },
  };
}
