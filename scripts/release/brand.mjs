/**
 * Name check: text we ship must not show the name of the product our SDK was derived from, nor its
 * company. Nothing older is allowed anywhere (no older markers, codes or CDP domain): only the
 * attribution files may name it.
 *
 * The names are not written here. They come from the private allow-list (`oss-manifest.mjs`,
 * `OLDER_NAMES`), read only when present. The public source copy has no such file, and this check has
 * nothing to look for there.
 *
 * @module
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * `word`: the product word (lower case); `product`: its CLI and folder name; `company`: company
 * names (matched case-insensitively, spaces optional).
 * @typedef {{ word: string, product: string, company: string[] }} OlderNames
 */

/** @type {OlderNames | null} */
let loaded = null;
const manifestFile = join(dirname(fileURLToPath(import.meta.url)), "oss-manifest.mjs");
if (existsSync(manifestFile)) {
  // private repository only: the public copy has no allow-list
  const m = await import(pathToFileURL(manifestFile).href);
  loaded = m.OLDER_NAMES ?? null;
}

/**
 * The older names, or `null` when the private allow-list is absent.
 * @returns {OlderNames | null}
 */
export function olderNames() {
  return loaded;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Regexes made from the older names.
 * @param {OlderNames} names
 */
export function namePatterns(names) {
  if (!/^[a-z]+$/.test(names.word)) throw new Error(`older names: word must be lower-case letters (got ${JSON.stringify(names.word)})`);
  const word = names.word;
  const anyCase = [...word].map((c) => `[${c.toUpperCase()}${c}]`).join("");
  const companies = (names.company ?? []).map((c) => c.split(/\s+/).filter(Boolean).map(esc).join("\\s*"));
  return {
    word,
    /** The product word as a word or name part, not inside an ordinary word. */
    token: new RegExp(`(?<![A-Za-z])${anyCase}(?![a-z])`, "g"),
    /** The CLI and folder name. */
    product: names.product,
    /** Company names, or `null` when none is listed. */
    company: companies.length ? new RegExp(companies.join("|"), "gi") : null,
  };
}

/** Files that may name the original product: license attribution. */
export const ATTRIBUTION_FILES = /(^|\/)(THIRD_PARTY_NOTICES\.md|sdk\/LICENSE)$/;

/**
 * Finds uses of the older product or company name in `text`.
 * @param {string} text
 * @param {string} [file] relative path with `/` (attribution files are skipped)
 * @param {OlderNames | null} [names] defaults to {@link olderNames}
 * @returns {{line: number, column: number, token: string, kind: "token" | "company", context: string}[]}
 */
export function findBrandViolations(text, file = "", names = olderNames()) {
  if (!names || ATTRIBUTION_FILES.test(file)) return [];
  const p = namePatterns(names);
  const violations = [];
  text.split("\n").forEach((line, i) => {
    const hit = (m, kind) => violations.push({ line: i + 1, column: (m.index ?? 0) + 1, token: m[0], kind, context: line.trim().slice(0, 120) });
    for (const m of line.matchAll(p.token)) hit(m, "token");
    if (p.company) for (const m of line.matchAll(p.company)) hit(m, "company");
  });
  return violations;
}
