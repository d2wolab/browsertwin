/**
 * I9 — ProfileStore: dedicated Chrome profiles under the data root.
 *
 * Implemented in `packages/profile` and `packages/daemon/src/profiles`.
 * Profiles never contain imported secrets: no cookies, Login Data or tokens
 * Login happens by the user in the dedicated window.
 *
 * Frozen: only optional fields may be added.
 *
 * @module
 */

/** One dedicated profile. */
export interface ProfileRecord {
  /** Locator (`default`, …), also the folder name. */
  id: string;
  /** Display name. */
  name: string;
  /** Used when `createTaskSpace` gets no profile id. */
  isDefault: boolean;
  /** Absolute `--user-data-dir`. */
  userDataDir: string;
  /** Epoch ms. */
  createdAt: number;
  /** Role name the person gave it (menu bar badge), if any. */
  role?: string;
}

/** What happens to profiles when the program is uninstalled (user option, default `keep`). */
export type ProfileRetention = "keep" | "deleteOnUninstall";

/** Source browser for the optional non-secret import. */
export type ImportBrowser = "chrome" | "edge";

/** Import source. */
export interface ImportSource {
  /** Browser. */
  browser: ImportBrowser;
  /** Source profile folder name (`Default`, `Profile 2`); default = last used. */
  profile?: string;
  /** Explicit user-data folder of the source browser. */
  dataPath?: string;
}

/** Import options. */
export interface ImportOptions {
  /** Target profile id (default: default profile). */
  targetProfileId?: string;
  /** Back up and replace what was imported before. */
  clearExisting?: boolean;
  /** Parts to copy (default bookmarks + preferences + extension list). */
  parts?: readonly ("bookmarks" | "preferences" | "extensions" | "history")[];
}

/** Import outcome. */
export interface ImportResult {
  /** Target profile. */
  profileId: string;
  /** Parts copied. */
  imported: string[];
  /** Parts skipped with a reason (e.g. source browser running → locked file). */
  skipped: { part: string; reason: string }[];
  /** Extension Web Store ids to offer for installation. */
  extensionIds: string[];
}

/** Sign-in state read from `Local State` and account storage files. */
export interface SigninState {
  /** Account e-mail / gaia name when signed in. */
  account?: string;
  /** `AccountBookmarks` / `Login Data For Account` exist. */
  accountStorage: boolean;
}

/** Options of {@link ProfileStore.remove}. */
export interface RemoveProfileOptions {
  /** Copy the folder to `<data>/backups/<id>-<time>` first. */
  backup?: boolean;
}

/**
 * I9. Lists, creates and removes dedicated profiles; reads sign-in state.
 */
export interface ProfileStore {
  /** All profiles (creates `default` on first call). */
  list(): Promise<ProfileRecord[]>;
  /** Id of the default profile. */
  defaultId(): Promise<string>;
  /** `--user-data-dir` of a profile (creates the folder with user-only ACL / 0700). */
  userDataDir(id: string): Promise<string>;
  /** Non-secret import (bookmarks, preferences, extension list). */
  importFrom(source: ImportSource, opts?: ImportOptions): Promise<ImportResult>;
  /** Deletes a profile folder (long-path safe). Chrome for it must be closed first. Returns backup path if any. */
  remove(id: string, opts?: RemoveProfileOptions): Promise<{ backupPath?: string }>;
  /** Current retention option. */
  retention(): Promise<ProfileRetention>;
  /** Stores the retention option in `config.json`. */
  setRetention(value: ProfileRetention): Promise<void>;
  /** Sign-in state of a profile (read-only file access, safe while Chrome runs). */
  signinState(id: string): Promise<SigninState>;
  /** Sets or clears (`""`) the role name kept in profiles.json. Optional: stores without it cannot. */
  setRole?(id: string, role: string): Promise<void>;
}

/** Id of the profile created on first run. */
export const DEFAULT_PROFILE_ID = "default";
