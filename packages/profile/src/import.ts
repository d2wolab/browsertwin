/**
 * Non-secret import. Copies only an allow-list of things:
 * `Bookmarks`, a short list of harmless `Preferences` keys, the extension id
 * list (+ optional history files). Never touches cookies, `Login Data*`,
 * `Web Data`, `Local State`, token stores or caches: nothing is copied by
 * "everything except"; every file name comes from the lists below.
 *
 * @module
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { joinFor, type PlatformInfo } from "@wwt/protocol/paths";
import type { ImportBrowser } from "@wwt/protocol/profile";

/** Files the importer may ever read from a source profile folder. */
export const IMPORT_SOURCE_ALLOWLIST = [
  "Bookmarks",
  "Preferences",
  "History",
  "Favicons",
  "Top Sites",
] as const;

/** File names that must never appear in an import result (checked by tests and by {@link assertNoSecretNames}). */
export const FORBIDDEN_NAME_PATTERNS: readonly RegExp[] = [
  /^cookies(-journal)?$/i,
  /^login data/i,
  /^web data/i,
  /^local state$/i,
  /^secure preferences$/i,
  /^network$/i,
  /token/i,
  /^accountbookmarks$/i,
  /^affiliation database/i,
  /^trust tokens/i,
];

/** `Preferences` keys (dotted paths) that are copied. Protected prefs (homepage, startup pages, search engine) are left out on purpose: Chrome resets them when their MAC does not match. */
export const PREFERENCE_ALLOWLIST: readonly string[] = [
  "intl.accept_languages",
  "intl.selected_languages",
  "webkit.webprefs.default_font_size",
  "webkit.webprefs.default_fixed_font_size",
  "webkit.webprefs.minimum_font_size",
  "webkit.webprefs.fonts",
  "bookmark_bar.show_on_all_tabs",
  "browser.show_home_button",
  "download.prompt_for_download",
  "spellcheck.dictionaries",
];

const SECRET_WORDS = /token|password|cookie|account|gaia|sync|credential|secret|key/i;

/** Throws when a name could carry login data. Used on every path the importer writes. */
export function assertNoSecretNames(name: string): void {
  if (FORBIDDEN_NAME_PATTERNS.some((r) => r.test(name))) throw new Error(`refusing to handle ${JSON.stringify(name)}`);
}

for (const key of PREFERENCE_ALLOWLIST) {
  if (SECRET_WORDS.test(key)) throw new Error(`secret-like preference key in allow-list: ${key}`);
}

type Json = Record<string, unknown>;

function getPath(obj: Json, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Json)[part];
  }
  return cur;
}

function setPath(obj: Json, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur = obj;
  for (const part of parts.slice(0, -1)) {
    const next = cur[part];
    if (!next || typeof next !== "object" || Array.isArray(next)) cur[part] = {};
    cur = cur[part] as Json;
  }
  cur[parts[parts.length - 1]!] = value;
}

/** Picks the allow-listed keys out of a parsed `Preferences`. */
export function pickPreferences(source: Json): Json {
  const out: Json = {};
  for (const key of PREFERENCE_ALLOWLIST) {
    const v = getPath(source, key);
    if (v !== undefined) setPath(out, key, structuredClone(v));
  }
  return out;
}

/** Writes the allow-listed keys of `picked` over `target` (in place). */
export function mergePreferences(target: Json, picked: Json): Json {
  for (const key of PREFERENCE_ALLOWLIST) {
    const v = getPath(picked, key);
    if (v !== undefined) setPath(target, key, v);
  }
  return target;
}

/** Chrome / Edge user-data folder of the current user. */
export function browserUserDataDir(p: PlatformInfo, browser: ImportBrowser): string {
  const win = p.platform === "win32";
  const local = p.env.LOCALAPPDATA || joinFor(p, p.homedir, "AppData", "Local");
  if (win) return joinFor(p, local, browser === "chrome" ? "Google" : "Microsoft", browser === "chrome" ? "Chrome" : "Edge", "User Data");
  if (p.platform === "darwin") {
    return joinFor(p, p.homedir, "Library", "Application Support", browser === "chrome" ? "Google/Chrome" : "Microsoft Edge");
  }
  return joinFor(p, p.homedir, ".config", browser === "chrome" ? "google-chrome" : "microsoft-edge");
}

/** One source profile folder found on disk. */
export interface SourceProfile {
  /** Folder name (`Default`, `Profile 2`). */
  folder: string;
  /** Folder is the browser's last used one. */
  lastUsed: boolean;
}

/** Lists source profile folders (names only: no display names, no accounts). */
export function listSourceProfiles(userDataDir: string): SourceProfile[] {
  if (!existsSync(userDataDir)) return [];
  let lastUsed = "Default";
  try {
    const ls = JSON.parse(readFileSync(join(userDataDir, "Local State"), "utf8")) as Json;
    const v = getPath(ls, "profile.last_used");
    if (typeof v === "string" && /^[\w .-]{1,64}$/.test(v)) lastUsed = v;
  } catch {
    /* keep default */
  }
  return readdirSync(userDataDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^(Default|Profile \d+)$/.test(e.name) && existsSync(join(userDataDir, e.name, "Preferences")))
    .map((e) => ({ folder: e.name, lastUsed: e.name === lastUsed }));
}

/** Parts the importer knows. */
export type ImportPart = "bookmarks" | "preferences" | "extensions" | "history";

/** Inputs of {@link runImport}. */
export interface RunImportInput {
  /** Source profile folder (`<userData>/<Default>`). */
  sourceDir: string;
  /** Target user-data-dir (the dedicated profile). */
  targetDir: string;
  /** Where the extension id list is stored. */
  metaDir: string;
  /** Where replaced files are copied before being overwritten. */
  backupDir: string;
  /** Parts to import. */
  parts: readonly ImportPart[];
  /** Replace what exists (after backing it up). */
  clearExisting: boolean;
  /** Browser, recorded in the extension list file. */
  browser: ImportBrowser;
  /** Clock. */
  now(): number;
}

/** Outcome of {@link runImport}. */
export interface RunImportOutput {
  imported: string[];
  skipped: { part: string; reason: string }[];
  extensionIds: string[];
}

function backup(file: string, backupDir: string, name: string): void {
  mkdirSync(backupDir, { recursive: true });
  copyFileSync(file, join(backupDir, name));
}

function copyAllowed(srcRoot: string, dstRoot: string, name: (typeof IMPORT_SOURCE_ALLOWLIST)[number], input: RunImportInput): "copied" | "missing" | "exists" {
  assertNoSecretNames(name);
  const src = join(srcRoot, name);
  if (!existsSync(src)) return "missing";
  const dst = join(dstRoot, name);
  if (existsSync(dst)) {
    if (!input.clearExisting) return "exists";
    backup(dst, input.backupDir, name);
  }
  mkdirSync(dstRoot, { recursive: true });
  copyFileSync(src, dst);
  return "copied";
}

/** Copies the allow-listed, non-secret parts. Pure file work; the caller checks that no Chrome holds either folder. */
export function runImport(input: RunImportInput): RunImportOutput {
  const out: RunImportOutput = { imported: [], skipped: [], extensionIds: [] };
  const dstDefault = join(input.targetDir, "Default");
  const skip = (part: string, reason: string) => out.skipped.push({ part, reason });

  for (const part of input.parts) {
    try {
      if (part === "bookmarks") {
        const r = copyAllowed(input.sourceDir, dstDefault, "Bookmarks", input);
        if (r === "copied") out.imported.push("bookmarks");
        else skip("bookmarks", r === "missing" ? "source has no bookmarks" : "target already has bookmarks (use clearExisting to replace after a backup)");
      } else if (part === "preferences") {
        const srcFile = join(input.sourceDir, "Preferences");
        if (!existsSync(srcFile)) {
          skip("preferences", "source has no Preferences");
          continue;
        }
        const picked = pickPreferences(JSON.parse(readFileSync(srcFile, "utf8")) as Json);
        const dstFile = join(dstDefault, "Preferences");
        let merged: Json = {};
        if (existsSync(dstFile)) {
          backup(dstFile, input.backupDir, "Preferences");
          merged = JSON.parse(readFileSync(dstFile, "utf8")) as Json;
        }
        mergePreferences(merged, picked);
        mkdirSync(dstDefault, { recursive: true });
        writeFileSync(dstFile, JSON.stringify(merged));
        out.imported.push("preferences");
      } else if (part === "extensions") {
        const extDir = join(input.sourceDir, "Extensions");
        let ids = existsSync(extDir) ? readdirSync(extDir).filter((n) => /^[a-p]{32}$/.test(n)) : [];
        try {
          const prefs = JSON.parse(readFileSync(join(input.sourceDir, "Preferences"), "utf8")) as Json;
          const settings = getPath(prefs, "extensions.settings") as Record<string, Json> | undefined;
          if (settings) ids = ids.filter((id) => settings[id]?.from_webstore === true);
        } catch {
          /* keep directory ids */
        }
        ids.sort();
        out.extensionIds = ids;
        mkdirSync(input.metaDir, { recursive: true });
        writeFileSync(join(input.metaDir, "extensions.json"), JSON.stringify({ browser: input.browser, importedAt: input.now(), ids }, null, 2));
        out.imported.push("extensions");
      } else if (part === "history") {
        let any = false;
        for (const name of ["History", "Favicons", "Top Sites"] as const) {
          const r = copyAllowed(input.sourceDir, dstDefault, name, input);
          if (r === "copied") any = true;
          else if (r === "exists") skip(`history:${name}`, "target already has it (use clearExisting to replace after a backup)");
        }
        if (any) out.imported.push("history");
        else if (!out.skipped.some((s) => s.part.startsWith("history"))) skip("history", "source has no history");
      }
    } catch (err) {
      skip(part, `failed: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
    }
  }
  return out;
}

/** True when the path exists and is a directory. */
export function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
