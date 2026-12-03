/**
 * `<dataRoot>/daemon-settings.json` (menu bar app): option overrides the menu bar app saves,
 * applied once at daemon start before the configuration is read.
 *
 * ```json
 * {"schema":1,"env":{"WWT_COWORK":"1","WWT_WHEEL_MODE":"human"}}
 * ```
 *
 * Rules:
 * - only the keys of {@link SETTINGS_KEYS}, each with its allowed values; anything else is ignored and reported;
 * - a key already set in the environment wins (tests and development runs keep working as before);
 * - no file = nothing happens = the defaults stay as they are.
 *
 * @module
 */

import { readFileSync } from "node:fs";

import { dataRoot, joinFor } from "@wwt/protocol";
import type { PlatformInfo } from "@wwt/protocol";

/** File name under the data root. */
export const SETTINGS_FILE_NAME = "daemon-settings.json";

/** The options the menu bar app may set, with their allowed values. */
export const SETTINGS_KEYS: Readonly<Record<string, readonly string[]>> = {
  WWT_WHEEL_MODE: ["fast", "human", "jump"],
  WWT_STALL_HANDOFF: ["on", "observe", "off"],
  WWT_COWORK: ["0", "1"],
  // Default first (user tabs are on unless "0").
  WWT_USER_TABS: ["1", "0"],
  // Default first (tab groups and the dot grid are on unless "0").
  WWT_TAB_GROUPS: ["1", "0"],
  WWT_UI_GRID: ["1", "0"],
  WWT_SHOW_WINDOW: ["0", "1"],
  WWT_ISOLATE_PROBES: ["1", "0"],
  // UI language (i18n); unset = the OS language.
  WWT_UI_LANG: ["en", "ko", "ja", "zh-Hans", "zh-Hant", "es", "de", "fr", "pt-BR", "vi", "th", "id"],
};

/**
 * Keys the user may set in the same file by hand (not shown in the menu bar app yet): how much page-derived text an
 * agent gets, and the page edge effects. Scripts cannot change them (the daemon reads them once at start).
 */
export const USER_SETTINGS_KEYS: Readonly<Record<string, readonly string[] | RegExp>> = {
  /** Characters of one snapshot's text; 0 = no cap (default 80000). */
  WWT_SNAPSHOT_MAX_CHARS: /^\d{1,9}$/,
  /** Visually hidden page content: marked (default), left out, or not checked. */
  WWT_SNAPSHOT_HIDDEN: ["mark", "exclude", "off"],
  /** Icon-only controls get `[inferred: close]` and the like (default on). */
  WWT_INFER_NAMES: ["1", "0"],
  /** An over-long snapshot folds long lists first (default on); `0` cuts it at its end. */
  WWT_SNAPSHOT_FOLD: ["1", "0"],
  /** Page edge while the agent works (default `cloud`); the tray app does not show these yet. */
  WWT_UI_EDGE: ["cloud", "dots", "none"],
  WWT_UI_EDGE_LEVEL: ["2", "1", "3"],
  WWT_UI_RIPPLE: ["1", "0"],
  WWT_UI_EDGE_ADAPT: ["1", "0"],
  /** Look of the clouds (default `ab`). */
  WWT_UI_CLOUD_LOOK: ["ab", "b", "plain"],
  /** For an app that embeds the engine: `0` = none of the product's own display. */
  WWT_DISPLAY: ["1", "0"],
  /** The take-over / give-back shortcut: `off` or a Chrome key; checked again when the config is read. */
  WWT_TOGGLE_SHORTCUT: /^(off|[A-Za-z]+(\+[A-Za-z0-9]+){1,3})$/,
  /** `0`: `btwin upgrade` installs nothing (the app that ships the engine manages its version). */
  WWT_UPDATES: ["1", "0"],
};

/** `<dataRoot>/daemon-settings.json`. */
export function settingsFile(p: PlatformInfo): string {
  return joinFor(p, dataRoot(p), SETTINGS_FILE_NAME);
}

/** What {@link applySettingsFile} did. */
export interface SettingsApplied {
  /** Keys copied into the environment. */
  applied: string[];
  /** Keys left alone because the environment already had them. */
  overridden: string[];
  /** Keys or values that were not accepted, or a read/parse problem. */
  ignored: string[];
}

/**
 * Reads `file` and copies the accepted keys into `env` (only those not set there yet).
 * A missing file is not an error.
 */
export function applySettingsFile(file: string, env: Record<string, string | undefined>): SettingsApplied {
  const result: SettingsApplied = { applied: [], overridden: [], ignored: [] };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.ignored.push(`(read: ${(error as Error).message})`);
    return result;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    result.ignored.push("(not JSON)");
    return result;
  }
  const values = (parsed as { env?: unknown } | null)?.env;
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    result.ignored.push("(no env object)");
    return result;
  }
  for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
    const allowed = SETTINGS_KEYS[key] ?? USER_SETTINGS_KEYS[key];
    if (!allowed || typeof value !== "string" || !(allowed instanceof RegExp ? allowed.test(value) : allowed.includes(value))) {
      result.ignored.push(key);
      continue;
    }
    if (env[key] !== undefined) {
      result.overridden.push(key);
      continue;
    }
    env[key] = value;
    result.applied.push(key);
  }
  return result;
}
