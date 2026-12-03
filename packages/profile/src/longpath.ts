/**
 * Long-path helpers and a tree remove/copy that never follows links.
 *
 * Profiles contain paths over 260 characters (speech/language packs), so on
 * Windows every delete/copy goes through the `\\?\` prefix. Symbolic links and
 * junctions are removed/skipped as links, never followed.
 *
 * @module
 */

import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { win32 } from "node:path";

/** `\\?\` form of an absolute path on win32 (identity elsewhere). */
export function toLongPath(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return p;
  const abs = win32.resolve(p);
  if (abs.startsWith("\\\\?\\")) return abs;
  if (abs.startsWith("\\\\")) return "\\\\?\\UNC\\" + abs.slice(2);
  return "\\\\?\\" + abs;
}

function join(parent: string, name: string): string {
  const sep = parent.startsWith("\\\\?\\") ? "\\" : process.platform === "win32" ? "\\" : "/";
  return parent.endsWith("\\") || parent.endsWith("/") ? parent + name : parent + sep + name;
}

/** Counters returned by the tree helpers. */
export interface TreeStats {
  files: number;
  dirs: number;
  /** Symbolic links / junctions met (removed as links, or skipped by copy). */
  links: number;
  /** Longest path seen, in characters (without the `\\?\` prefix). */
  longestPath: number;
}

function newStats(): TreeStats {
  return { files: 0, dirs: 0, links: 0, longestPath: 0 };
}

function plain(p: string): string {
  return p.startsWith("\\\\?\\UNC\\") ? "\\\\" + p.slice(8) : p.startsWith("\\\\?\\") ? p.slice(4) : p;
}

/** Removes a file or a link (including a Windows junction) without following it. */
function unlinkAny(p: string): void {
  try {
    unlinkSync(p);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      try {
        chmodSync(p, 0o666);
        unlinkSync(p);
        return;
      } catch {
        /* fall through to rmdir (junction) */
      }
    }
    if (code === "EISDIR" || code === "EPERM" || code === "EACCES") {
      rmdirSync(p); // junction: removes the link itself, not the target
      return;
    }
    throw err;
  }
}

/**
 * Removes a directory tree. Links are removed as links, never followed.
 * @param dir Directory (absolute).
 * @param platform Platform whose path rules apply.
 */
export function removeTree(dir: string, platform: NodeJS.Platform = process.platform): TreeStats {
  const stats = newStats();
  const walk = (p: string): void => {
    stats.longestPath = Math.max(stats.longestPath, plain(p).length);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) {
      stats.links++;
      unlinkAny(p);
      return;
    }
    if (!st.isDirectory()) {
      stats.files++;
      unlinkAny(p);
      return;
    }
    for (const entry of readdirSync(p)) walk(join(p, entry));
    stats.dirs++;
    rmdirSync(p);
  };
  walk(toLongPath(dir, platform));
  return stats;
}

/**
 * Copies a directory tree (files and directories only; links are skipped).
 * @param from Source directory.
 * @param to Destination directory (created).
 * @param platform Platform whose path rules apply.
 */
export function copyTree(from: string, to: string, platform: NodeJS.Platform = process.platform): TreeStats {
  const stats = newStats();
  const walk = (src: string, dst: string): void => {
    stats.longestPath = Math.max(stats.longestPath, plain(dst).length);
    mkdirSync(dst, { recursive: true });
    stats.dirs++;
    for (const name of readdirSync(src)) {
      const s = join(src, name);
      const d = join(dst, name);
      const st = lstatSync(s);
      if (st.isSymbolicLink()) {
        stats.links++;
      } else if (st.isDirectory()) {
        walk(s, d);
      } else if (st.isFile()) {
        copyFileSync(s, d);
        stats.files++;
      }
    }
  };
  walk(toLongPath(from, platform), toLongPath(to, platform));
  return stats;
}
