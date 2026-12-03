/**
 * File-list check of a bundle: no vendored folder and no file named after the product our SDK was
 * derived from. Paths are checked, not contents (contents: check-brand.mjs).
 *
 * Refused: any path with a `vendor` segment and, when the private allow-list names the older
 * product (brand.mjs), a path containing that name or a segment starting with its word.
 *
 * @module
 */
import { namePatterns, olderNames } from "./brand.mjs";
import { listFiles } from "./lib.mjs";

/**
 * @param {string[]} files relative `/`-separated paths
 * @param {import("./brand.mjs").OlderNames | null} [names]
 * @returns {{violations: string[]}}
 */
export function checkFileNames(files, names = olderNames()) {
  const p = names ? namePatterns(names) : null;
  const named = (f) => p !== null && (f.toLowerCase().includes(p.product.toLowerCase()) || f.split("/").some((seg) => seg.toLowerCase().startsWith(p.word)));
  return { violations: files.filter((f) => /(^|\/)vendor(\/|$)/i.test(f) || named(f)) };
}

/** Checks a bundle folder. */
export function checkBundleFiles(dir) {
  return checkFileNames(listFiles(dir));
}
