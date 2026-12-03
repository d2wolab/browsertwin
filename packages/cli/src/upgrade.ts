/**
 * `btwin upgrade`: installs a newer bundle.
 *
 * The source is one of
 *  - a download location (BASE, `https://...`): the folder the one-line install scripts use. It holds
 *    `SHA256SUMS` (`<sha256>  btwin-<os>-<arch>.tar.gz|zip`, or the 0.1.0-beta.1 names `wwt-lite-…`),
 *    its signature `SHA256SUMS.sig` and the archives. The signature is checked with the pinned release
 *    keys first, then the archive against its SHA-256, before anything is extracted - exactly like
 *    install.sh / install.ps1. Plain `http://` is accepted only for a loopback host (local tests);
 *  - the same files in a local folder or a `file://` URL (offline / closed networks: copy a release's
 *    assets to a share or a USB drive); the same checks;
 *  - for development only, with BTWIN_ALLOW_UNSIGNED=1: a `latest.json` file (releases for each OS/arch
 *    with `url` relative to the file, and SHA-256), or an unpacked bundle folder (has `wwt-bundle.json`),
 * given as `--from <url|path>`, `BTWIN_UPDATE_SOURCE` (or `WWT_UPDATE_SOURCE`), or else the `updateBase` the one-line installer
 * recorded in `install.json`, or else DEFAULT_UPDATE_BASE (latest release of d2wolab/browsertwin). `BTWIN_INSTALL_ROOT` / `BTWIN_INSTALL_HOME` (or `WWT_…`) override the install root and
 * home (tests). The install itself is done by the new bundle's
 * own `install/install.mjs` (the same code as a fresh install: version folder, `current` link,
 * entry skill), run with the new bundle's Node, so there is one install implementation.
 *
 * Integrity (release-trust.ts): SHA256SUMS.sig under a pinned release key, then the archive's SHA-256,
 * then on macOS the code signature and Team ID of the extracted executables, then the installer's own
 * `wwt-bundle.json` check of every file.
 *
 * After installing, a running daemon is asked to exit only when no Space is open (the next call
 * starts the new daemon); otherwise the restart is left pending. A tray app that was running is started again on
 * the new version (installer `--restart-menubar`).
 *
 * @module
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { NAMES, currentPlatform, dataRoot, installRoot as defaultInstallRoot, readEnv, socketPath, tokenFile } from "@wwt/protocol/paths";
import type { PlatformInfo } from "@wwt/protocol/paths";

import { IpcClient } from "./client.js";
import { checkMacTeam, trustOverrides, verifySumsSignature } from "./release-trust.js";

/** One downloadable build in `latest.json`. */
export interface LatestRelease {
  platform: "win32" | "darwin";
  arch: "x64" | "arm64";
  /** Path of the archive (`.zip`, `.tar.gz`) or bundle folder, relative to `latest.json`. No network URLs. */
  url: string;
  /** SHA-256 (hex) of the archive. Not used for folders (they carry `wwt-bundle.json`). */
  sha256?: string;
  size?: number;
}

/** `latest.json`. */
export interface LatestJson {
  schema: 1;
  version: string;
  channel?: string;
  releases: LatestRelease[];
}

/** Where to write messages. */
export interface UpgradeIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** Test hooks and overrides. */
export interface UpgradeOptions {
  platform?: PlatformInfo;
  /** Install root (default: I10 `installRoot`). */
  installRoot?: string;
  /** Data root override for the installer (`--data-root`). */
  dataRoot?: string;
  /** Server name of the daemon to restart (default `default`). */
  serverName?: string;
  /** Runs the new bundle's installer; default spawns the bundled Node. */
  runInstaller?: (nodeBin: string, args: string[]) => { status: number | null; output: string };
  /** Asks the daemon to exit; returns a status text. Default talks to the daemon over IPC. */
  restartDaemon?: (serverName: string, platform: PlatformInfo) => Promise<string>;
  /** fetch used for a download location (tests). */
  fetch?: typeof fetch;
  /** CPU architecture (tests; default process.arch). */
  arch?: string;
  /** Trusted release key PEMs (tests; default: the pinned keys). */
  releaseKeys?: string[];
  /** macOS Team ID check (tests; default checks codesign against the pinned Team ID). */
  checkMacSignature?: (bundleDir: string) => string;
}

/** Parses and validates `latest.json`. */
export function parseLatestJson(text: string): LatestJson {
  const value = JSON.parse(text) as Partial<LatestJson>;
  if (value.schema !== 1) throw new Error("latest.json: unsupported schema (expected 1)");
  if (typeof value.version !== "string" || !/^\d+\.\d+\.\d+/.test(value.version)) throw new Error("latest.json: bad version");
  if (!Array.isArray(value.releases) || value.releases.length === 0) throw new Error("latest.json: no releases");
  for (const r of value.releases) {
    if (typeof r.url !== "string" || /^[a-z][a-z0-9+.-]*:\/\//i.test(r.url)) throw new Error(`latest.json: release url must be a local relative path, got ${JSON.stringify(r.url)}`);
    if (isAbsolute(r.url) || r.url.split(/[\\/]/).includes("..")) throw new Error(`latest.json: release url must stay below the file: ${r.url}`);
  }
  return value as LatestJson;
}

/**
 * Compares versions by semver precedence: `major.minor.patch` as numbers, a pre-release sorts before the plain
 * version, and pre-release identifiers (split on `.`) compare one by one: numeric ones as numbers, others as text,
 * numeric before text, fewer before more (so `0.1.0-beta.10` > `0.1.0-beta.9`; compared as text it would have been
 * smaller and beta.10 would have been "Already up to date"). Build metadata (`+…`) is ignored.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const plain = v.trim().split("+", 1)[0]!;
    const dash = plain.indexOf("-");
    const core = dash === -1 ? plain : plain.slice(0, dash);
    const pre = dash === -1 ? undefined : plain.slice(dash + 1);
    return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre: pre === undefined || pre === "" ? undefined : pre.split(".") };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.pre === undefined && y.pre === undefined) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  const numeric = /^[0-9]+$/;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = numeric.test(p);
    const qn = numeric.test(q);
    if (pn && qn) {
      // as BigInt: identifiers may be longer than a double holds exactly
      const d = BigInt(p) - BigInt(q);
      if (d !== 0n) return d < 0n ? -1 : 1;
    } else if (pn !== qn) {
      return pn ? -1 : 1;
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}

/**
 * The installer's output for a failed install, its reason first: the installer ends with `install failed: <reason>`
 * after its progress lines, and the first line is what people read (e.g. "installer failed: moving the
 * wwt-lite install to BrowserTwin" while the reason, "cannot install … again over itself", came later).
 */
export function installerFailure(output: string): string {
  const lines = output.trim().split(/\r?\n/);
  const i = lines.findIndex((l) => l.startsWith("install failed: "));
  if (i === -1) return output.trim();
  return [lines[i]!.slice("install failed: ".length), ...lines.filter((_, k) => k !== i)].join("\n");
}

/** One line of `SHA256SUMS`. */
export interface SumsEntry {
  name: string;
  sha256: string;
}

/** Parses `SHA256SUMS` (`<64 hex>  <file>` per line; `*` binary marker accepted). */
export function parseSha256Sums(text: string): SumsEntry[] {
  const out: SumsEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *]([^/\\]+)$/.exec(line.trim());
    if (m) out.push({ sha256: m[1]!.toLowerCase(), name: m[2]! });
  }
  return out;
}

/** Default download location: the latest release of the public source repository (fixed asset names). */
export const DEFAULT_UPDATE_BASE = "https://github.com/d2wolab/browsertwin/releases/latest/download";

/**
 * Official locations of the past (the releases repository before 0.1.0-beta.9). A recorded one is not used: the
 * official location is. The installer forgets them too (packaging/installer/install.mjs).
 */
export const RETIRED_UPDATE_BASES = ["https://github.com/d2wolab/wwt-lite-releases/releases/latest/download"];

/**
 * The archive for this OS/arch in `SHA256SUMS`: the fixed name `btwin-<os>-<arch>.<ext>` (release
 * assets), else the 0.1.0-beta.1 fixed name `wwt-lite-<os>-<arch>.<ext>` (releases keep a copy under
 * it), or a versioned `<name>-<version>-<os>-<arch>.<ext>` (version taken from the name).
 */
export function pickSumsEntry(entries: SumsEntry[], platform: string, arch: string): (SumsEntry & { version?: string }) | undefined {
  const os = platform === "win32" ? "win" : platform === "darwin" ? "mac" : platform;
  const ext = platform === "win32" ? "zip" : "tar\\.gz";
  for (const base of [NAMES.asset, NAMES.legacyFolder]) {
    const fixed = entries.filter((e) => e.name === `${base}-${os}-${arch}.${platform === "win32" ? "zip" : "tar.gz"}`);
    if (fixed.length > 1) throw new Error(`SHA256SUMS lists more than one build for ${os}-${arch}`);
    if (fixed.length === 1) return fixed[0];
  }
  for (const base of [NAMES.asset, NAMES.legacyFolder]) {
    const re = new RegExp(`^${base}-([0-9][0-9A-Za-z.+-]*)-${os}-${arch}\\.${ext}$`);
    const hits = entries.map((e) => ({ e, m: re.exec(e.name) })).filter((x) => x.m);
    if (hits.length > 1) throw new Error(`SHA256SUMS lists more than one build for ${os}-${arch}`);
    const hit = hits[0];
    if (hit) return { ...hit.e, version: hit.m![1]! };
  }
  return undefined;
}

/** A download URL we accept: https, or http to a loopback host (local tests). */
export function checkDownloadUrl(text: string): URL {
  const u = new URL(text);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol === "https:" || (u.protocol === "http:" && loopback)) return u;
  throw new Error(`download location must be https:// (got ${u.protocol}//${u.host})`);
}

async function download(url: string, fetchImpl: typeof fetch): Promise<Buffer> {
  checkDownloadUrl(url);
  const res = await fetchImpl(url, { redirect: "follow" });
  if (res.url) checkDownloadUrl(res.url); // a redirect must not leave https
  if (!res.ok) throw new Error(`download failed: ${url} (HTTP ${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

/** Reads files of a release folder: https / loopback http (download), `file://` or a local folder (offline). */
interface ReleaseSource {
  label: string;
  get(name: string): Promise<Buffer>;
}

function releaseSource(source: string, fetchImpl: typeof fetch): ReleaseSource | undefined {
  if (/^file:\/\//i.test(source)) return localRelease(new URL(source).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
    const base = checkDownloadUrl(source).href.replace(/\/+$/, "");
    return {
      label: base,
      get: (name) => download(`${base}/${encodeURIComponent(name)}`, fetchImpl),
    };
  }
  const dir = resolve(source);
  if (existsSync(join(dir, "SHA256SUMS")) && statSync(dir).isDirectory()) return localRelease(dir);
  return undefined;
}

/**
 * The version of an UNSIGNED release folder when it is not newer than `current` (from its VERSION
 * asset, which must match SHA256SUMS), else undefined. Used only to skip; never to install.
 */
async function unsignedNotNewer(release: ReleaseSource, sumsBytes: Buffer, current: string): Promise<string | undefined> {
  const entry = parseSha256Sums(sumsBytes.toString("utf8")).find((e) => e.name === "VERSION");
  if (!entry) return undefined;
  const v = await release.get("VERSION").catch(() => undefined);
  if (!v || createHash("sha256").update(v).digest("hex") !== entry.sha256) return undefined;
  const version = v.toString("utf8").trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?$/.test(version)) return undefined;
  return compareVersions(version, current) <= 0 ? version : undefined;
}

function localRelease(dir: string): ReleaseSource {
  return {
    label: dir,
    async get(name) {
      const p = join(dir, name);
      if (!existsSync(p)) throw new Error(`not found: ${p}`);
      return readFileSync(p);
    },
  };
}

/** Picks the release for this OS/arch. */
export function pickRelease(latest: LatestJson, platform: string, arch: string): LatestRelease | undefined {
  return latest.releases.find((r) => r.platform === platform && r.arch === arch);
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Version installed under `root` (from `install.json`, else the `current` link name). */
export function installedVersion(root: string): string | undefined {
  return readInstallState(root)?.version;
}

function readInstallState(root: string): { version?: string; updateBase?: string | null; updates?: string } | undefined {
  try {
    return JSON.parse(readFileSync(join(root, "install.json"), "utf8")) as { version?: string; updateBase?: string | null; updates?: string };
  } catch {
    return undefined;
  }
}

/**
 * The `updateBase` recorded in install.json, if it can still be used: a URL as it is; a local folder (or `file://`)
 * only while it holds a release (`SHA256SUMS`). A folder that is gone or empty (an old test folder, an unplugged
 * drive) is skipped with a note, and the official releases are used.
 */
export function usableRecordedBase(base: string | null | undefined, io?: Pick<UpgradeIo, "stdout">): string | undefined {
  if (!base) return undefined;
  if (RETIRED_UPDATE_BASES.includes(base.replace(/\/+$/, ""))) return undefined;
  if (/^https?:\/\//i.test(base)) return base;
  let dir = base;
  if (/^file:\/\//i.test(base)) {
    try {
      dir = fileURLToPath(base);
    } catch {
      dir = "";
    }
  }
  if (dir && existsSync(join(dir, "SHA256SUMS"))) return base;
  io?.stdout(`Update source ${base} (recorded at install) holds no release any more; using the official releases. \`btwin upgrade --reset-source\` forgets it.\n`);
  return undefined;
}

/** Forgets the recorded `updateBase` (install.json keeps everything else). */
function resetUpdateBase(root: string): void {
  const file = join(root, "install.json");
  const json = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  json.updateBase = null;
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}

/**
 * Why updates are off, if they are: `BTWIN_UPDATES=0` / `WWT_UPDATES=0`, `"updates": "off"` in install.json
 * (installer `--updates off`), or `WWT_UPDATES: "0"` in the data root's daemon-settings.json (an app that embeds the
 * engine writes it there). `undefined` = on (default).
 */
export function updatesOff(platform: PlatformInfo, state: { updates?: string } | undefined): string | undefined {
  if (readEnv(platform.env, "UPDATES") === "0") return "BTWIN_UPDATES=0";
  if (state?.updates === "off") return "install.json";
  try {
    const s = JSON.parse(readFileSync(join(dataRoot(platform), "daemon-settings.json"), "utf8")) as { env?: Record<string, unknown> };
    if (s?.env?.WWT_UPDATES === "0") return "daemon-settings.json";
  } catch {
    // no settings file: on
  }
  return undefined;
}

function tarBinary(platform: PlatformInfo): string {
  return platform.platform === "win32" ? join(platform.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
}

function findBundleDir(dir: string): string | undefined {
  if (existsSync(join(dir, "wwt-bundle.json"))) return dir;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory() && existsSync(join(p, "wwt-bundle.json"))) return p;
  }
  return undefined;
}

async function defaultRestartDaemon(serverName: string, platform: PlatformInfo): Promise<string> {
  let client: IpcClient;
  try {
    client = await IpcClient.connect(socketPath(platform, serverName), tokenFile(platform, serverName), "upgrade", 1500);
  } catch {
    return "no daemon is running; the next command starts the new version";
  }
  try {
    client.send({ type: "shutdown" });
    const closed = await new Promise<boolean>((done) => {
      const timer = setTimeout(() => done(false), 3000);
      client.onClosed(() => {
        clearTimeout(timer);
        done(true);
      });
    });
    return closed ? "daemon stopped; the next command starts the new version" : "the daemon is still running (Spaces are open); it will pick up the new version after they are closed and it restarts";
  } finally {
    client.close();
  }
}

/**
 * Runs `btwin upgrade [--from <path>] [--force] [--check] [--reset-source]`.
 * @returns process exit code (0 ok / already current, 1 failure)
 */
export async function runUpgrade(argv: string[], io: UpgradeIo, options: UpgradeOptions = {}): Promise<number> {
  const platform = options.platform ?? currentPlatform();
  const flags = new Set(argv.filter((a) => a.startsWith("--") && !a.includes("=")));
  const fromIndex = argv.indexOf("--from");
  const root = resolve(options.installRoot ?? (readEnv(platform.env, "INSTALL_ROOT") || defaultInstallRoot(platform)));
  const state = readInstallState(root);
  // install.json can keep `updateBase: C:\btwin-test` from a one-line install run against a test folder,
  // so the real install would look there for updates. `--reset-source` forgets it; a recorded folder that no longer
  // holds a release is skipped; a source other than the official releases is always named.
  if (flags.has("--reset-source")) {
    const was = state?.updateBase;
    if (was) resetUpdateBase(root);
    io.stdout(was ? `Update source reset to the official releases (was ${was}).\n` : "Update source: the official releases (nothing to reset).\n");
    if (state) state.updateBase = null;
  }
  const given = (fromIndex !== -1 ? argv[fromIndex + 1] : undefined) ?? readEnv(platform.env, "UPDATE_SOURCE");
  const recorded = given ? undefined : usableRecordedBase(state?.updateBase, io);
  const source = given ?? recorded ?? DEFAULT_UPDATE_BASE;
  if (recorded && recorded !== DEFAULT_UPDATE_BASE) io.stdout(`Update source: ${recorded} (recorded at install; \`btwin upgrade --reset-source\` goes back to the official releases)\n`);
  const arch = options.arch ?? process.arch;
  const current = state?.version;
  const cleanup: string[] = [];
  // An app that ships the engine manages its version; nothing is downloaded or installed
  const off = updatesOff(platform, state);
  if (off) {
    io.stdout(`Updates are off (${off}): the app that ships this engine manages its version. Nothing was installed${current ? `; installed ${current}` : ""}.\n`);
    return 0;
  }
  try {
    let bundleDir: string | undefined;
    let expectedVersion: string | undefined;
    const trust = trustOverrides(platform.env);
    const release = releaseSource(source, options.fetch ?? fetch);
    if (release) {
      // release folder (BASE, a share, a USB drive): signed SHA256SUMS + archive, verified before extraction
      const sumsBytes = await release.get("SHA256SUMS");
      // missing or unreadable signature: undefined, which is refused below
      const sigBytes = await release.get("SHA256SUMS.sig").catch(() => undefined);
      // An unsigned release that is not newer (0.1.0-beta.1 as "latest" while a signed Windows-only
      // pre-release is installed): nothing to install, so say so instead of failing. Only ever leads
      // to "do nothing"; anything that would be installed still needs the signature below.
      if (!sigBytes && current && !flags.has("--force")) {
        const older = await unsignedNotNewer(release, sumsBytes, current);
        if (older) {
          io.stdout(`Already up to date (installed ${current}, available ${older}; that release is not signed and not newer, nothing was installed).\n`);
          return 0;
        }
      }
      io.stdout(`${verifySumsSignature(sumsBytes, sigBytes, trust, options.releaseKeys)}\n`);
      const sums = parseSha256Sums(sumsBytes.toString("utf8"));
      const entry = pickSumsEntry(sums, platform.platform, arch);
      if (!entry) throw new Error(`${release.label}/SHA256SUMS has no build for ${platform.platform}-${arch}`);
      // version before the big download: from the name, else the VERSION asset (also in SHA256SUMS)
      let available = entry.version;
      const versionEntry = sums.find((e) => e.name === "VERSION");
      if (!available && versionEntry) {
        const v = await release.get("VERSION");
        if (createHash("sha256").update(v).digest("hex") !== versionEntry.sha256) throw new Error("checksum mismatch for VERSION; nothing was installed");
        available = v.toString("utf8").trim();
      }
      if (available && current && compareVersions(available, current) <= 0 && !flags.has("--force")) {
        io.stdout(`Already up to date (installed ${current}, available ${available}).\n`);
        return 0;
      }
      if (available && flags.has("--check")) {
        io.stdout(`Update available: ${current ?? "none"} -> ${available}\n`);
        return 0;
      }
      io.stdout(`Downloading ${entry.name}\n`);
      const data = await release.get(entry.name);
      const actual = createHash("sha256").update(data).digest("hex");
      if (actual !== entry.sha256) throw new Error(`checksum mismatch for ${entry.name} (expected ${entry.sha256}, got ${actual}); nothing was installed`);
      const temp = mkdtempSync(join(tmpdir(), "wwt-upgrade-"));
      cleanup.push(temp);
      const archive = join(temp, entry.name);
      writeFileSync(archive, data);
      const r0 = spawnSync(tarBinary(platform), ["-xf", archive, "-C", temp], { encoding: "utf8", windowsHide: true });
      if (r0.status !== 0) throw new Error(`cannot extract ${entry.name}: ${r0.stderr || r0.error?.message || "tar failed"}`);
      bundleDir = findBundleDir(temp);
      expectedVersion = available;
    } else {
    // development sources: nothing signed to check
    if (!trust.allowUnsignedSums) throw new Error(`${source} is not a release folder (SHA256SUMS + SHA256SUMS.sig + archive). latest.json and unpacked bundle folders are for development only (BTWIN_ALLOW_UNSIGNED=1)`);
    io.stderr("WARNING: installing from an unsigned development source (BTWIN_ALLOW_UNSIGNED)\n");
    const sourcePath = resolve(source);
    if (!existsSync(sourcePath)) throw new Error(`source not found: ${sourcePath}`);
    if (statSync(sourcePath).isFile() && sourcePath.toLowerCase().endsWith(".json")) {
      const latest = parseLatestJson(readFileSync(sourcePath, "utf8"));
      expectedVersion = latest.version;
      const release = pickRelease(latest, platform.platform, arch);
      if (!release) throw new Error(`latest.json has no build for ${platform.platform}-${arch}`);
      const artifact = resolve(dirname(sourcePath), release.url);
      if (!existsSync(artifact)) throw new Error(`release file not found: ${artifact}`);
      if (statSync(artifact).isDirectory()) {
        bundleDir = findBundleDir(artifact);
      } else {
        if (!release.sha256) throw new Error("latest.json: an archive needs sha256");
        const actual = sha256File(artifact);
        if (actual !== release.sha256.toLowerCase()) throw new Error(`checksum mismatch for ${basename(artifact)} (expected ${release.sha256}, got ${actual})`);
        const temp = mkdtempSync(join(tmpdir(), "wwt-upgrade-"));
        cleanup.push(temp);
        const r = spawnSync(tarBinary(platform), ["-xf", artifact, "-C", temp], { encoding: "utf8", windowsHide: true });
        if (r.status !== 0) throw new Error(`cannot extract ${basename(artifact)}: ${r.stderr || r.error?.message || "tar failed"}`);
        bundleDir = findBundleDir(temp);
      }
    } else if (statSync(sourcePath).isDirectory()) {
      bundleDir = findBundleDir(sourcePath);
    } else {
      throw new Error("source must be latest.json or an unpacked bundle folder (archives need a latest.json with their SHA-256)");
    }
    }
    if (!bundleDir) throw new Error("no wwt-bundle.json found in the source");
    if (platform.platform === "darwin") io.stdout(`${(options.checkMacSignature ?? ((dir: string) => checkMacTeam(dir, trust)))(bundleDir)}\n`);
    const manifest = JSON.parse(readFileSync(join(bundleDir, "wwt-bundle.json"), "utf8")) as { version: string; platform: string; arch: string };
    if (manifest.platform !== platform.platform || manifest.arch !== arch) throw new Error(`bundle is for ${manifest.platform}-${manifest.arch}, this machine is ${platform.platform}-${arch}`);
    if (expectedVersion && manifest.version !== expectedVersion) throw new Error(`latest.json says ${expectedVersion} but the bundle is ${manifest.version}`);
    if (current && compareVersions(manifest.version, current) <= 0 && !flags.has("--force")) {
      io.stdout(`Already up to date (installed ${current}, available ${manifest.version}).\n`);
      return 0;
    }
    if (flags.has("--check")) {
      io.stdout(`Update available: ${current ?? "none"} -> ${manifest.version}\n`);
      return 0;
    }
    const exe = platform.platform === "win32" ? "node.exe" : "node";
    const nodeBin = [join(bundleDir, "node", exe), join(root, "current", "node", exe)].find((p) => existsSync(p));
    if (!nodeBin) throw new Error("no Node runtime found in the bundle");
    const installArgs = [join(bundleDir, "install", "install.mjs"), "install", "--bundle-dir", bundleDir, "--install-root", root, "--setup", "no"];
    // A tray app that ran before is the old program afterwards (it would go on running the old version after the
    // upgrade): the installer starts it again on the new version; one that was not running is not started, and the
    // one that runs this upgrade (its ⋯ → update) restarts itself.
    installArgs.push("--restart-menubar");
    if (options.dataRoot) installArgs.push("--data-root", options.dataRoot);
    const home = readEnv(platform.env, "INSTALL_HOME");
    if (home) installArgs.push("--home", home);
    const run =
      options.runInstaller ??
      ((bin: string, args: string[]) => {
        const r = spawnSync(bin, args, { encoding: "utf8", windowsHide: true, env: platform.env as NodeJS.ProcessEnv });
        return { status: r.status, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
      });
    const result = run(nodeBin, installArgs);
    if (result.status !== 0) throw new Error(`installer failed: ${installerFailure(result.output)}`);
    io.stdout(`Installed ${manifest.version} (was ${current ?? "none"}).\n`);
    io.stdout(`${await (options.restartDaemon ?? defaultRestartDaemon)(options.serverName ?? "default", platform)}\n`);
    io.stdout(`Run \`${NAMES.cli} skill\` again to read the usage guide of the new version.\n`);
    return 0;
  } catch (error) {
    io.stderr(`${NAMES.cli} upgrade: ${(error as Error).message}\n`);
    return 1;
  } finally {
    for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
  }
}
