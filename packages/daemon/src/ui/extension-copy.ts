/**
 * The companion extension with another take-over / give-back shortcut.
 *
 * Chrome reads an extension's shortcut from its manifest (`commands.*.suggested_key`), and a script cannot change it
 * (only the person can, on chrome://extensions/shortcuts). So an app that embeds the engine and wants the shortcut off
 * or on another key gets a copy of the extension folder, under its own data root, whose manifest says so; every other
 * file is the same, byte for byte (the daemon's freshness check compares `sw.js` with the running worker). Without the
 * option the extension is loaded from its own folder, as before.
 *
 * @module
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import type { ToggleShortcut } from "../compose/config.js";

/** Name of the take-over / give-back command in the manifest (`@wwt/extension` TOGGLE_COMMAND). */
const COMMAND = "wwt-toggle-control";

/** The manifest with the shortcut set: `off` keeps the command (the toolbar icon still works) without a key. */
export function manifestWithShortcut(manifest: Record<string, unknown>, shortcut: ToggleShortcut): Record<string, unknown> {
  const commands = { ...((manifest.commands as Record<string, Record<string, unknown>> | undefined) ?? {}) };
  const cmd = { ...(commands[COMMAND] ?? { description: "Take over / give back control of this window" }) };
  if (shortcut === "off") delete cmd.suggested_key;
  // One key for every system: Chrome reads Ctrl as Command on macOS (a key with Command is for macOS only).
  else cmd.suggested_key = /\bCommand\b/.test(shortcut) ? { mac: shortcut } : { default: shortcut };
  commands[COMMAND] = cmd;
  return { ...manifest, commands };
}

/**
 * Folder to load the extension from. Unchanged (`dir`) without a shortcut option; otherwise `<into>` holds a copy with
 * the manifest changed, refreshed whenever a file of `dir` is newer or the manifest differs. Never throws: on trouble
 * the original folder is used (the default shortcut) and `note` says why.
 */
export function extensionFolder(dir: string, shortcut: ToggleShortcut | undefined, into: string, note: (m: string) => void = () => {}): string {
  if (!shortcut) return dir;
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
    const want = `${JSON.stringify(manifestWithShortcut(manifest, shortcut), null, 2)}\n`;
    const have = existsSync(join(into, "manifest.json")) ? readFileSync(join(into, "manifest.json"), "utf8") : undefined;
    if (have !== want || newerFiles(dir, into)) {
      rmSync(into, { recursive: true, force: true });
      mkdirSync(into, { recursive: true });
      cpSync(dir, into, { recursive: true });
      writeFileSync(join(into, "manifest.json"), want);
    }
    return into;
  } catch (e) {
    note(`toggle shortcut: cannot prepare the extension copy (${(e as Error).message}); the default shortcut stays`);
    return dir;
  }
}

/** Whether any file of `src` is missing from `dst` or differs in size or is newer there (manifest left out). */
function newerFiles(src: string, dst: string): boolean {
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  for (const f of walk(src)) {
    const rel = relative(src, f);
    if (rel === "manifest.json") continue;
    const g = join(dst, rel);
    if (!existsSync(g)) return true;
    const a = statSync(f);
    const b = statSync(g);
    if (a.size !== b.size || a.mtimeMs > b.mtimeMs) return true;
  }
  return false;
}

/** How the shortcut reads in the product's own words (`⌘⇧Y` / `Ctrl+Shift+Y`); `undefined` when it is off. */
export function shortcutLabel(shortcut: ToggleShortcut | undefined, platform: string = process.platform): string | undefined {
  if (shortcut === "off") return undefined;
  const k = shortcut ?? "Ctrl+Shift+Y";
  if (platform !== "darwin") return k.replace(/\bCommand\b/, "Ctrl").replace(/\bMacCtrl\b/, "Ctrl");
  return k
    .split("+")
    .map((p) => ({ Ctrl: "⌘", Command: "⌘", MacCtrl: "⌃", Alt: "⌥", Shift: "⇧" })[p] ?? p)
    .join("");
}
