/**
 * Shared helpers of the release scripts. Node 24, ESM, no shell.
 * @module
 */
import { createHash } from "node:crypto";
import { createReadStream, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root. */
export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Build output root (git-ignored). */
export const buildRoot = join(repoRoot, ".wwt-build");

/** Product names (mirrors `NAMES` of @wwt/protocol/paths; BrowserTwin rename, 0.1.0-beta.2). */
export const NAMES = { product: "BrowserTwin", cli: "btwin", cliAliases: ["wwt-browser"], daemon: "wwt-browserd", skill: "btwin", folder: "BrowserTwin", legacyFolder: "wwt-lite", asset: "btwin" };

/** Node version bundled with the product (24 LTS line). Overridable with `WWT_NODE_VERSION`. */
export const NODE_VERSION = process.env.WWT_NODE_VERSION || "24.19.0";

/** @param {string} file */
export function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Product version: `WWT_VERSION`, else the root package.json. */
export function productVersion() {
  return process.env.WWT_VERSION || readJson(join(repoRoot, "package.json")).version;
}

/**
 * Target description.
 * @param {string} [platform] `win32` | `darwin`
 * @param {string} [arch] `x64` | `arm64`
 */
export function target(platform = process.platform, arch = process.arch) {
  if (platform !== "win32" && platform !== "darwin") throw new Error(`unsupported platform ${platform} (win32 or darwin)`);
  if (arch !== "x64" && arch !== "arm64") throw new Error(`unsupported arch ${arch}`);
  if (platform === "win32" && arch !== "x64") throw new Error("Windows: only x64 is built in the 2-week scope");
  const exe = platform === "win32" ? ".exe" : "";
  return {
    platform,
    arch,
    exe,
    cli: NAMES.cli + exe,
    daemon: NAMES.daemon + exe,
    node: platform === "win32" ? "node.exe" : "node",
    /** Folder / archive name of the bundle. */
    bundleName: (version) => `${NAMES.asset}-${version}-${platform === "win32" ? "win" : "mac"}-${arch}`,
    /** Release asset name without a version: `releases/latest/download/<name>` stays fixed. */
    assetName: `${NAMES.asset}-${platform === "win32" ? "win" : "mac"}-${arch}.${platform === "win32" ? "zip" : "tar.gz"}`,
    /** The same archive under the 0.1.0-beta.1 fixed name (its `upgrade` and old download links look for it). */
    legacyAssetName: `${NAMES.legacyFolder}-${platform === "win32" ? "win" : "mac"}-${arch}.${platform === "win32" ? "zip" : "tar.gz"}`,
  };
}

/** Parses `--key value`, `--key=value` and `--flag` into an object. */
export function parseArgs(argv, flags = []) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const key = (eq === -1 ? a.slice(2) : a.slice(2, eq)).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (eq !== -1) out[key] = a.slice(eq + 1);
    else if (flags.includes(a.slice(2))) out[key] = true;
    else out[key] = argv[++i];
  }
  return out;
}

/** @param {string} file @returns {Promise<string>} */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
  });
}

/** Lists files below `dir` (relative, `/`-separated). Symlinks are reported as entries, never followed. */
export function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory() && !st.isSymbolicLink()) walk(p);
      else out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir);
  return out;
}

/** Copies a directory tree without dereferencing links (links are skipped). */
export function copyDir(from, to, filter = () => true) {
  mkdirSync(to, { recursive: true });
  cpSync(from, to, {
    recursive: true,
    dereference: false,
    filter: (src) => {
      if (lstatSync(src).isSymbolicLink()) return false;
      return filter(src);
    },
  });
}

/** Writes a file, creating parents. */
export function writeFile(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

/** Throws unless `file` exists. */
export function mustExist(file, hint) {
  if (!existsSync(file)) throw new Error(`missing ${file}${hint ? ` (${hint})` : ""}`);
  return file;
}
