/**
 * Safe filesystem helpers of the installer: containment checks and a remove that never
 * follows symbolic links or junctions. Standalone (the installer runs from the bundle).
 * @module
 */
import { chmodSync, lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, parse, posix, resolve, sep, win32 } from "node:path";

/** `\\?\` form of an absolute path on win32 (identity elsewhere): paths over 260 characters. */
export function toLongPath(p, platform = process.platform) {
  if (platform !== "win32") return p;
  const abs = win32.resolve(p);
  if (abs.startsWith("\\\\?\\")) return abs;
  if (abs.startsWith("\\\\")) return "\\\\?\\UNC\\" + abs.slice(2);
  return "\\\\?\\" + abs;
}

const fold = (p, platform) => (platform === "win32" ? p.toLowerCase() : p);

/** True when `child` is strictly below `root` (lexical, after resolving `..`). */
export function isStrictlyInside(child, root, platform = process.platform) {
  const mod = platform === "win32" ? win32 : posix;
  const c = fold(mod.resolve(child), platform);
  const r = fold(mod.resolve(root), platform);
  const rel = mod.relative(r, c);
  return rel !== "" && !rel.startsWith("..") && !mod.isAbsolute(rel);
}

/** True for a link (symlink, or a junction which Node reports as one). */
export function isLink(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** True when the path exists (without following a final link). */
export function existsNoFollow(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Throws unless `target` may be deleted as part of `root`:
 *  - `root` is a real directory (not a link), its name is `expectName`, and it is not a drive root;
 *  - `target` is lexically strictly inside `root` (or equals it when `allowRoot`);
 *  - the real path of `target`'s parent is inside the real path of `root` (no link in between leads out).
 * The final component of `target` is never resolved (a link is removed as a link).
 */
export function assertDeletable(target, root, { expectName, allowRoot = false, platform = process.platform } = {}) {
  const mod = platform === "win32" ? win32 : posix;
  const r = mod.resolve(root);
  if (parse(r).root === r) throw new Error(`refusing to use a drive root as a root: ${r}`);
  if (expectName && fold(mod.basename(r), platform) !== fold(expectName, platform)) throw new Error(`root ${r} is not named ${expectName}`);
  if (existsNoFollow(r) && isLink(r)) throw new Error(`root ${r} is a link; refusing`);
  const t = mod.resolve(target);
  const same = fold(t, platform) === fold(r, platform);
  if (same ? !allowRoot : !isStrictlyInside(t, r, platform)) throw new Error(`${t} is outside ${r}; refusing`);
  if (!same && existsNoFollow(mod.dirname(t))) {
    const realParent = realpathSync(mod.dirname(t));
    const realRoot = realpathSync(r);
    const ok = fold(realParent, platform) === fold(realRoot, platform) || isStrictlyInside(realParent, realRoot, platform);
    if (!ok) throw new Error(`${t} reaches outside ${r} through a link; refusing`);
  }
  return t;
}

function join(parent, name) {
  const s = parent.startsWith("\\\\?\\") || process.platform === "win32" ? "\\" : sep;
  return parent.endsWith("\\") || parent.endsWith("/") ? parent + name : parent + s + name;
}

function unlinkAny(p) {
  const st = lstatSync(p);
  if (st.isSymbolicLink() && process.platform === "win32") {
    // a directory junction/symlink: rmdir removes the link itself, never its target
    try {
      rmdirSync(p);
      return;
    } catch {
      /* file symlink: fall through to unlink */
    }
  }
  try {
    unlinkSync(p);
  } catch (err) {
    if (err && (err.code === "EPERM" || err.code === "EACCES") && !st.isDirectory()) {
      chmodSync(p, 0o666); // read-only file
      unlinkSync(p);
      return;
    }
    if (err && err.code === "EISDIR") {
      rmdirSync(p);
      return;
    }
    throw err;
  }
}

/**
 * Removes a file, link or directory tree. Links are removed as links, never followed.
 * @returns {{files: number, dirs: number, links: number}}
 */
export function removeTree(p, platform = process.platform) {
  const stats = { files: 0, dirs: 0, links: 0 };
  const walk = (q) => {
    const st = lstatSync(q);
    if (st.isSymbolicLink()) {
      stats.links += 1;
      unlinkAny(q);
    } else if (!st.isDirectory()) {
      stats.files += 1;
      unlinkAny(q);
    } else {
      for (const name of readdirSync(q)) walk(join(q, name));
      stats.dirs += 1;
      rmdirSync(q);
    }
  };
  walk(toLongPath(p, platform));
  return stats;
}

/** Parent folders that are empty after a removal are left alone; this only reports the parent. */
export const parentOf = (p) => dirname(resolve(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** {@link removeTree} that retries while files are still locked (a just-stopped process). */
export async function removeTreeRetry(p, platform = process.platform, { tries = 80, delayMs = 250 } = {}) {
  let last;
  for (let i = 0; i < tries; i += 1) {
    try {
      return removeTree(p, platform);
    } catch (err) {
      last = err;
      const code = err && err.code;
      if (code === "ENOENT") {
        if (!existsNoFollow(p)) return { files: 0, dirs: 0, links: 0 };
      } else if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES" && code !== "ENOTEMPTY") throw err;
      await sleep(delayMs);
    }
  }
  throw last;
}
