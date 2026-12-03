/**
 * File-based {@link ProfileStore} (I9).
 *
 * Layout under the data root: `profiles/<id>/` (Chrome user-data-dir),
 * `profiles.json` (registry: names, default), `config.json` (retention),
 * `backups/`, `import/<id>/extensions.json`.
 *
 * Deletion is the only irreversible operation and is guarded: the target must
 * be a real (non-link) folder whose real path is exactly
 * `<real data root>/profiles/<id>`.
 *
 * @module
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
import { configFile, currentPlatform, dataRoot, joinFor, profileDir, profilesDir, type PlatformInfo } from "@wwt/protocol/paths";
import {
  DEFAULT_PROFILE_ID,
  type ImportOptions,
  type ImportResult,
  type ImportSource,
  type ProfileRecord,
  type ProfileRetention,
  type ProfileStore,
  type RemoveProfileOptions,
  type SigninState,
} from "@wwt/protocol/profile";
import { secureDirectory } from "./acl.js";
import { ProfileError } from "./errors.js";
import { browserUserDataDir, isDirectory, listSourceProfiles, runImport, type ImportPart } from "./import.js";
import { copyTree, removeTree } from "./longpath.js";
import { defaultInUse, type InUseProbe } from "./lock.js";
import { readSigninStatus, type SigninStatus } from "./signin.js";

/** Options of {@link FileProfileStore}. */
export interface FileProfileStoreOptions {
  /** Platform info (data root comes from it; tests set `env.WWT_DATA_ROOT`). Default: current. */
  platform?: PlatformInfo;
  /** "Chrome holds this folder" probe. */
  isInUse?: InUseProbe;
  /** Applies owner-only permissions to a new folder. */
  secure?: (dir: string) => void;
  /** Clock (epoch ms). */
  now?: () => number;
  /** Fill `SigninState.account` with a fixed non-identifying marker when signed in (default false: `account` stays empty). */
  markSignedInAccount?: boolean;
}

interface Registry {
  version: 1;
  defaultId: string;
  profiles: { id: string; name: string; createdAt: number; role?: string }[];
}

const DEFAULT_PARTS: readonly ImportPart[] = ["bookmarks", "preferences", "extensions"];

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function sameFs(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function timestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, "-");
}

/** Marker used for `SigninState.account` when {@link FileProfileStoreOptions.markSignedInAccount} is on. */
export const SIGNED_IN_MARKER = "signed-in";

/** The I9 implementation. */
export class FileProfileStore implements ProfileStore {
  private readonly p: PlatformInfo;
  private readonly root: string;
  private readonly inUse: InUseProbe;
  private readonly secure: (dir: string) => void;
  private readonly now: () => number;
  private readonly markAccount: boolean;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: FileProfileStoreOptions = {}) {
    this.p = opts.platform ?? currentPlatform();
    this.root = dataRoot(this.p);
    const parsed = parse(resolve(this.root));
    if (resolve(this.root) === parsed.root || resolve(this.root) === resolve(this.p.homedir)) {
      throw new ProfileError("UNSAFE_PATH", "data root must not be a drive root or the home folder");
    }
    this.inUse = opts.isInUse ?? defaultInUse(this.p.platform);
    this.secure = opts.secure ?? ((dir) => secureDirectory(dir, { platform: this.p.platform }));
    this.now = opts.now ?? Date.now;
    this.markAccount = opts.markSignedInAccount ?? false;
  }

  /** Data root in use. */
  get dataRootDir(): string {
    return this.root;
  }

  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private checkId(id: string): string {
    try {
      return profileDir(this.p, id);
    } catch {
      throw new ProfileError("INVALID_ID", "invalid profile id (use letters, digits, '.', '_', '-')");
    }
  }

  private registryFile(): string {
    return joinFor(this.p, this.root, "profiles.json");
  }

  private loadRegistry(): Registry {
    const r = readJson<Registry>(this.registryFile());
    if (r && r.version === 1 && Array.isArray(r.profiles)) return r;
    return { version: 1, defaultId: DEFAULT_PROFILE_ID, profiles: [] };
  }

  private saveRegistry(r: Registry): void {
    writeJsonAtomic(this.registryFile(), r);
  }

  private ensureDir(id: string): string {
    const dir = this.checkId(id);
    if (!existsSync(dir)) {
      mkdirSync(profilesDir(this.p), { recursive: true });
      mkdirSync(dir);
      this.secure(dir);
    }
    return dir;
  }

  private ensureDefault(reg: Registry): boolean {
    let changed = false;
    if (!reg.profiles.some((x) => x.id === DEFAULT_PROFILE_ID) && reg.defaultId === DEFAULT_PROFILE_ID) {
      reg.profiles.push({ id: DEFAULT_PROFILE_ID, name: "Default", createdAt: this.now() });
      changed = true;
    }
    this.ensureDir(reg.defaultId);
    return changed;
  }

  async list(): Promise<ProfileRecord[]> {
    return this.serial(() => {
      const reg = this.loadRegistry();
      const changed = this.ensureDefault(reg);
      if (changed) this.saveRegistry(reg);
      const known = new Map(reg.profiles.map((x) => [x.id, x]));
      const out: ProfileRecord[] = [];
      let names: string[] = [];
      try {
        names = readdirSync(profilesDir(this.p));
      } catch {
        names = [];
      }
      for (const name of names) {
        let dir: string;
        try {
          dir = profileDir(this.p, name);
        } catch {
          continue; // not a valid profile id: ignore
        }
        let st;
        try {
          st = lstatSync(dir);
        } catch {
          continue;
        }
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        const rec = known.get(name);
        out.push({
          id: name,
          name: rec?.name ?? name,
          isDefault: name === reg.defaultId,
          userDataDir: dir,
          createdAt: rec?.createdAt ?? Math.round(st.birthtimeMs || st.ctimeMs),
          ...(rec?.role ? { role: rec.role } : {}),
        });
      }
      return out.sort((a, b) => (a.isDefault === b.isDefault ? a.createdAt - b.createdAt || a.id.localeCompare(b.id) : a.isDefault ? -1 : 1));
    });
  }

  async defaultId(): Promise<string> {
    return this.serial(() => this.loadRegistry().defaultId);
  }

  /** Makes `id` the default profile (creating it when new). */
  async setDefault(id: string): Promise<void> {
    await this.serial(() => {
      this.ensureDir(id);
      const reg = this.loadRegistry();
      if (!reg.profiles.some((x) => x.id === id)) reg.profiles.push({ id, name: id, createdAt: this.now() });
      reg.defaultId = id;
      this.saveRegistry(reg);
    });
  }

  /** Creates a profile folder (owner-only) and registers it. Existing id: returns the record. */
  async create(id: string, name?: string): Promise<ProfileRecord> {
    return this.serial(() => {
      const dir = this.ensureDir(id);
      const reg = this.loadRegistry();
      let rec = reg.profiles.find((x) => x.id === id);
      if (!rec) {
        rec = { id, name: name ?? id, createdAt: this.now() };
        reg.profiles.push(rec);
        this.saveRegistry(reg);
      }
      return { id, name: rec.name, isDefault: reg.defaultId === id, userDataDir: dir, createdAt: rec.createdAt };
    });
  }

  /** Role name shown as a badge in the menu bar (e.g. "Operator"). `""` clears it. At most 24 characters. */
  async setRole(id: string, role: string): Promise<void> {
    await this.serial(() => {
      this.checkId(id);
      const reg = this.loadRegistry();
      let rec = reg.profiles.find((x) => x.id === id);
      if (!rec) {
        const known = readdirSafe(profilesDir(this.p)).includes(id);
        if (!known) throw new ProfileError("PROFILE_NOT_FOUND", `profile ${JSON.stringify(id)} not found`);
        rec = { id, name: id, createdAt: this.now() };
        reg.profiles.push(rec);
      }
      const clean = role.trim().slice(0, 24);
      if (clean) rec.role = clean;
      else delete rec.role;
      this.saveRegistry(reg);
    });
  }

  async userDataDir(id: string): Promise<string> {
    return this.serial(() => this.ensureDir(id));
  }

  /** Sign-in presence details (no account data). */
  async signinStatus(id: string): Promise<SigninStatus> {
    const dir = this.checkId(id);
    return readSigninStatus(dir);
  }

  async signinState(id: string): Promise<SigninState> {
    const s = await this.signinStatus(id);
    const state: SigninState = { accountStorage: s.accountStorage };
    if (this.markAccount && s.signedIn) state.account = SIGNED_IN_MARKER;
    return state;
  }

  async retention(): Promise<ProfileRetention> {
    const cfg = readJson<{ retention?: unknown }>(configFile(this.p));
    return cfg?.retention === "deleteOnUninstall" ? "deleteOnUninstall" : "keep";
  }

  async setRetention(value: ProfileRetention): Promise<void> {
    if (value !== "keep" && value !== "deleteOnUninstall") throw new RangeError(`invalid retention: ${String(value)}`);
    await this.serial(() => {
      const file = configFile(this.p);
      const cfg = readJson<Record<string, unknown>>(file) ?? {};
      cfg.retention = value;
      writeJsonAtomic(file, cfg);
    });
  }

  /**
   * Throws unless `dir` is a real folder directly inside the real `<data root>/profiles`.
   * Returns nothing; links and junctions anywhere on the way make it throw.
   */
  private assertSafeProfileFolder(id: string, dir: string): void {
    const unsafe = (why: string) => new ProfileError("UNSAFE_PATH", `refusing to touch ${JSON.stringify(id)}: ${why}`);
    let realRoot: string;
    let realProfiles: string;
    try {
      realRoot = realpathSync.native(this.root);
      realProfiles = realpathSync.native(profilesDir(this.p));
    } catch {
      throw unsafe("data root or profiles folder missing");
    }
    if (!sameFs(realProfiles, join(realRoot, "profiles"))) throw unsafe("profiles folder is a link or lies outside the data root");
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      throw new ProfileError("PROFILE_NOT_FOUND", `profile ${JSON.stringify(id)} not found`);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw unsafe("not a plain folder (link or file)");
    const realDir = realpathSync.native(dir);
    if (!sameFs(realDir, join(realProfiles, id))) throw unsafe("real path differs from the expected location");
    if (!(realDir + sep).toLowerCase().startsWith((realProfiles + sep).toLowerCase())) throw unsafe("outside the profiles folder");
  }

  async remove(id: string, opts: RemoveProfileOptions = {}): Promise<{ backupPath?: string }> {
    return this.serial(() => {
      const dir = this.checkId(id);
      this.assertSafeProfileFolder(id, dir);
      if (this.inUse(dir)) throw new ProfileError("PROFILE_IN_USE", `Chrome is using profile ${JSON.stringify(id)}; close it first`);
      let backupPath: string | undefined;
      if (opts.backup) {
        const backups = joinFor(this.p, this.root, "backups");
        mkdirSync(backups, { recursive: true });
        this.secure(backups);
        backupPath = joinFor(this.p, backups, `${id}-${timestamp(this.now())}`);
        copyTree(dir, backupPath, this.p.platform);
      }
      removeTree(dir, this.p.platform);
      const reg = this.loadRegistry();
      reg.profiles = reg.profiles.filter((x) => x.id !== id);
      if (reg.defaultId === id && id !== DEFAULT_PROFILE_ID) reg.defaultId = DEFAULT_PROFILE_ID;
      this.saveRegistry(reg);
      return backupPath ? { backupPath } : {};
    });
  }

  async importFrom(source: ImportSource, opts: ImportOptions = {}): Promise<ImportResult> {
    return this.serial(() => {
      const reg = this.loadRegistry();
      const targetId = opts.targetProfileId ?? reg.defaultId;
      const targetDir = this.ensureDir(targetId);
      if (this.inUse(targetDir)) throw new ProfileError("PROFILE_IN_USE", `Chrome is using profile ${JSON.stringify(targetId)}; close it first`);
      const userData = source.dataPath ?? browserUserDataDir(this.p, source.browser);
      if (!isDirectory(userData)) throw new ProfileError("SOURCE_NOT_FOUND", `no ${source.browser} data folder found`);
      const folders = listSourceProfiles(userData);
      const folder = source.profile ?? folders.find((f) => f.lastUsed)?.folder ?? folders[0]?.folder ?? "Default";
      if (!/^(Default|Profile \d+)$/.test(folder)) throw new ProfileError("SOURCE_NOT_FOUND", "invalid source profile folder name");
      const sourceDir = join(userData, folder);
      if (!isDirectory(sourceDir)) throw new ProfileError("SOURCE_NOT_FOUND", `source profile ${JSON.stringify(folder)} not found`);
      const parts = (opts.parts ?? DEFAULT_PARTS).filter((x): x is ImportPart => ["bookmarks", "preferences", "extensions", "history"].includes(x));
      if (this.inUse(userData)) {
        return {
          profileId: targetId,
          imported: [],
          skipped: parts.map((part) => ({ part, reason: `${source.browser} is running; close it and run the import again` })),
          extensionIds: [],
        };
      }
      const t = this.now();
      const out = runImport({
        sourceDir,
        targetDir,
        metaDir: joinFor(this.p, this.root, "import", targetId),
        backupDir: joinFor(this.p, this.root, "backups", `${targetId}-import-${timestamp(t)}`),
        parts,
        clearExisting: opts.clearExisting === true,
        browser: source.browser,
        now: () => t,
      });
      return { profileId: targetId, imported: out.imported, skipped: out.skipped, extensionIds: out.extensionIds };
    });
  }

  /** Lists source profile folders of a browser (names only). */
  listImportSources(browser: "chrome" | "edge", dataPath?: string): { dataFolderFound: boolean; running: boolean; profiles: { folder: string; lastUsed: boolean }[] } {
    const userData = dataPath ?? browserUserDataDir(this.p, browser);
    const found = isDirectory(userData);
    return { dataFolderFound: found, running: found && this.inUse(userData), profiles: found ? listSourceProfiles(userData) : [] };
  }

  /** Extension ids stored by the last import (empty when none). */
  readImportedExtensions(id: string): string[] {
    const f = joinFor(this.p, this.root, "import", id, "extensions.json");
    const j = readJson<{ ids?: unknown }>(f);
    return Array.isArray(j?.ids) ? j.ids.filter((x): x is string => typeof x === "string") : [];
  }
}
