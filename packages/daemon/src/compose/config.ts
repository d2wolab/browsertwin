/**
 * Daemon configuration from argv and environment.
 *
 * | Source | Meaning |
 * |---|---|
 * | `--server-name=<name>` | IPC server name (default `default`) |
 * | `--profile=<id>` / `WWT_PROFILE` | Default profile id (default `default`) |
 * | `--prewarm` | Launch the default profile's Chrome right after start, before any task (the menu bar app's "keep ready" option; default off) |
 * | `WWT_DATA_ROOT` | Data root (profiles, run dir) — tests point it at a temporary folder |
 * | `WWT_WINDOW_SIZE=<w>x<h>` | Preferred size of new Space windows (tests: small windows) |
 * | `WWT_CHROME_IDLE_MS` | Close Chrome after this long with no page left (default `0` = never, see readDaemonConfig) |
 * | `WWT_EXTENSION_PATH` | Companion extension folder (default: `@wwt/extension` `extensionDir()`) |
 * | `WWT_EXTENSION=0` | Run without the extension (isolated-world polling fallback) |
 * | `WWT_BROWSER` | `chrome` (default) or `edge` (Microsoft Edge; discovery and launch prepared, not yet verified on a real Edge) |
 * | `WWT_UI_STYLE` | `rich` (default, the product look) or `quiet` — **development and tests only**: no page effects, a blue top line and outline drawn by the CDP overlay instead. Not offered in the tray app; do not ship it as an option (see `@wwt/extension` README) |
 * | `WWT_UI_LANG` | UI language: en, ko, ja, zh-Hans, zh-Hant, es, de, fr, pt-BR, vi, th, id (default: the OS language, else en) — control bar, tab group titles |
 * | `WWT_UI_GRID` | white-dot grid while the agent works, rich only (default on; `0` turns it off) |
 * | `WWT_UI_EDGE` | window edge while the agent works, rich only: `cloud` (default), `dots` (dot-grid edge, option), `none` |
 * | `WWT_UI_EDGE_LEVEL` | strength of the dot edge and the cursor ripple: `1`, `2` (default), `3` |
 * | `WWT_UI_RIPPLE` | rings of dots from the agent's pointer when it arrives or clicks (default on; `0` turns it off) |
 * | `WWT_UI_CLOUD_LOOK` | look of the clouds, rich and edge `cloud` only: `ab` (default) the clouds come apart inward into dots the size of the grid's and swell near clicks, `b` the same without the dots, `plain` the clouds as before; unset = `ab`; an unknown value = `ab` with a warning |
 * | `WWT_UI_EDGE_ADAPT` | dot edge drawn white over a faint shadow over pictures (default on; `0` turns it off) |
 * | `WWT_TOOLBAR_PANEL` | `1` opens a small toolbar panel on icon click (default off = toggle) |
 * | `WWT_COWORK` | `1` turns on co-work mode, phase 1 occupancy rules (prototype; default off) |
 * | `WWT_COWORK_PREVIEW` | `1` with `WWT_COWORK=1`: phase-2 experiment, previews confirmed with → (default off) |
 * | `WWT_COWORK_AUTO_MS` | preview only: auto-confirm a preview after this many ms (default off) |
 * | `WWT_USER_TABS` | tabs the person opens in an agent window are theirs — no take-over, no product layer, hidden from the agent (default on; `0` turns it off) |
 * | `WWT_TAB_GROUPS` | the agent's tabs form one Chrome tab group per agent window (default on; `0` turns it off) |
 * | `WWT_DISPLAY` | `0`: none of the product's own display: no page bar, no hand-off card or notification, no shield notice, and `bar.poll` says `display: false` so the BrowserTwin app's floating bars and tray signal stay away. The engine runs as before; the page edge and the agent's pointer stay (they show who is in control). Default on |
 * | `WWT_TOGGLE_SHORTCUT` | the take-over / give-back shortcut: `off`, or a Chrome key such as `Ctrl+Shift+U` (on macOS Chrome reads Ctrl as ⌘). Default `Ctrl+Shift+Y` (⌘⇧Y) |
 *
 * `<dataRoot>/daemon-settings.json` (written by the menu bar app) can set a few of these before this is
 * read; the environment wins and no file means the defaults (`settings-file.ts`).
 *
 * @module
 */

import { extensionDir } from "@wwt/extension";
import { DEFAULT_SERVER_NAME } from "@wwt/protocol";
import type { BrowserKind } from "@wwt/protocol";

import type { UiCloudLook, UiEdge, UiEdgeLevel, UiStyle } from "../ui/attach.js";
import { checkCloudLook } from "../ui/attach.js";
import { spawnSync } from "node:child_process";
import { matchUiLang } from "@wwt/protocol";
import type { UiLangCode } from "@wwt/protocol";

/** UI language of the rich layer / toolbar panel. */
/** UI language (12); `en` is the fallback. */
export type UiLang = UiLangCode;

/** Resolved daemon configuration. */
import { barFeaturesFromEnv } from "../hostapi/bar-asks.js";

export interface DaemonConfig {
  serverName: string;
  profileId: string;
  windowSize?: { width: number; height: number };
  chromeIdleMs: number;
  extensionPath?: string;
  /** In-window status look (default `rich`). */
  uiStyle: UiStyle;
  /** Labels / bar / panel language (default `ko`). */
  uiLang: UiLang;
  /** White-dot grid while the agent has control; rich only (default `true`, `WWT_UI_GRID=0` = off). */
  uiGrid: boolean;
  /** Window edge while the agent works (default `cloud`, `WWT_UI_EDGE`). */
  uiEdge: UiEdge;
  /** Strength of the dot edge and the ripple (default 2, `WWT_UI_EDGE_LEVEL`). */
  uiEdgeLevel: UiEdgeLevel;
  /** Cursor ripple (default `true`, `WWT_UI_RIPPLE=0` = off). */
  uiRipple: boolean;
  /** Dot edge over pictures drawn white over a shadow (default `true`, `WWT_UI_EDGE_ADAPT=0` = off). */
  uiEdgeAdapt: boolean;
  /** Look of the clouds (`WWT_UI_CLOUD_LOOK`); undefined = not set, the layer's default `ab`. */
  uiCloudLook?: UiCloudLook;
  /** Toolbar icon opens a panel instead of toggling (default `false`). */
  toolbarPanel: boolean;
  /** Co-work mode prototype (default `false`). */
  cowork?: boolean;
  /** User tabs in agent windows (default `true`; `WWT_USER_TABS=0` = off). */
  userTabs?: boolean;
  /** A plain `page.snapshot()` returns only what changed (default off; `WWT_SNAPSHOT_DELTA=1`). Scripts get it as their environment. */
  snapshotDelta?: boolean;
  /** Engine features for bars (all off by default; `WWT_BAR_CONFIRM`, `WWT_BAR_POPUPS`, `WWT_BAR_WAITING` = 1). */
  barFeatures?: import("@wwt/protocol").BarFeatures;
  /** Agent tabs in a tab group (default `true`; `WWT_TAB_GROUPS=0` = off). */
  tabGroups?: boolean;
  /** Launch the default profile's Chrome right after start (`--prewarm`, default `false`). */
  prewarm?: boolean;
  /** Browser family (`WWT_BROWSER=edge`; default `chrome`). Edge is prepared, not yet verified on a real Edge. */
  browser: BrowserKind;
  /**
   * `false` = none of the product's own display (page bar, hand-off card and notification,
   * shield notice; `bar.poll` answers `display: false` for the BrowserTwin app). Default `true` (`WWT_DISPLAY=0`, `--no-display`).
   */
  display?: boolean;
  /** 305: the take-over / give-back shortcut; `"off"` or a Chrome key (`WWT_TOGGLE_SHORTCUT`, `--toggle-shortcut=`). Unset = the manifest's Ctrl+Shift+Y. */
  toggleShortcut?: ToggleShortcut;
}

/** The take-over / give-back shortcut: off, or a Chrome key (`Ctrl+Shift+U`, `Alt+Shift+Y`). */
export type ToggleShortcut = "off" | string;

const SHORTCUT_KEYS = /^(?:[A-Z0-9]|Comma|Period|Home|End|PageUp|PageDown|Space|Insert|Delete|Up|Down|Left|Right|F(?:[1-9]|1[0-2]))$/;

/**
 * Parses a shortcut (`off` or a Chrome `suggested_key`): Ctrl or Alt (not both), optional Shift, one key; `Command` and
 * `MacCtrl` are accepted too. Anything else is `undefined` (the default shortcut stays) so a typo never stops the
 * extension from loading (Chrome refuses a manifest with a bad key).
 */
export function parseToggleShortcut(raw: string | undefined): ToggleShortcut | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  if (/^(off|none|0)$/i.test(v)) return "off";
  const parts = v.split("+").map((x) => x.trim());
  const key = parts.pop() ?? "";
  const mods = parts.map((m) => ({ ctrl: "Ctrl", control: "Ctrl", alt: "Alt", option: "Alt", shift: "Shift", command: "Command", cmd: "Command", macctrl: "MacCtrl" })[m.toLowerCase()]);
  if (mods.some((m) => !m) || new Set(mods).size !== mods.length) return undefined;
  const k = key.length === 1 ? key.toUpperCase() : key;
  if (!SHORTCUT_KEYS.test(k)) return undefined;
  const main = mods.filter((m) => m !== "Shift");
  if (main.length !== 1) return undefined; // Ctrl or Alt (or Command / MacCtrl), never two of them, never Shift alone
  return [...main, ...(mods.includes("Shift") ? ["Shift"] : []), k].join("+");
}

/** Parses `WWT_BROWSER` (`chrome` | `edge`); anything else → `chrome`. */
export function parseBrowser(raw: string | undefined): BrowserKind {
  return raw?.trim().toLowerCase() === "edge" ? "edge" : "chrome";
}

/** Parses `WWT_UI_STYLE` (`rich` | `quiet`); anything else → `rich` (default). `quiet` is for development and tests only. */
export function parseUiStyle(raw: string | undefined): UiStyle {
  return raw === "quiet" ? "quiet" : "rich";
}

/**
 * Parses `WWT_UI_LANG` (one of {@link UI_LANGS}, or a locale such as `ko-KR`). Unset or unknown: the OS language —
 * `LC_ALL` / `LC_MESSAGES` / `LANG`, then on macOS the first of `AppleLanguages` (a daemon started by the menu bar
 * app has no `LANG`), then the ICU default locale (Windows: the user's display language) — and English otherwise.
 */
export function parseUiLang(raw: string | undefined, env: Record<string, string | undefined> = process.env, platform: string = process.platform): UiLang {
  return matchUiLang(raw) ?? osUiLang(env, platform) ?? "en";
}

/** The OS UI language, if it is one of ours. Reads `defaults` once on macOS when no locale variable is set. */
export function osUiLang(env: Record<string, string | undefined> = process.env, platform: string = process.platform): UiLang | undefined {
  const fromEnv = matchUiLang(env.LC_ALL) ?? matchUiLang(env.LC_MESSAGES) ?? matchUiLang(env.LANG);
  if (fromEnv) return fromEnv;
  if (platform === "darwin") {
    try {
      const out = spawnSync("/usr/bin/defaults", ["read", "-g", "AppleLanguages"], { encoding: "utf8", timeout: 1500 });
      const first = /"?([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*)"?/.exec((out.stdout || "").replace(/^\s*\(/, ""))?.[1];
      const hit = matchUiLang(first);
      if (hit) return hit;
    } catch {
      // no defaults tool: fall through
    }
  }
  try {
    return matchUiLang(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    return undefined;
  }
}

/** Parses `WWT_UI_EDGE`: `dots` or `none`, anything else the default `cloud`. */
export function parseUiEdge(raw: string | undefined): UiEdge {
  return raw === "dots" || raw === "none" ? raw : "cloud";
}

/** Parses `WWT_UI_EDGE_LEVEL`: `1` or `3`, anything else the default 2. */
export function parseUiEdgeLevel(raw: string | undefined): UiEdgeLevel {
  return raw === "1" ? 1 : raw === "3" ? 3 : 2;
}

/** Parses `WWT_UI_CLOUD_LOOK`: unset or empty = undefined (the layer's default), `ab` / `b` / `plain`, anything else `ab` with a warning. */
export function parseUiCloudLook(raw: string | undefined, warn?: (msg: string) => void): UiCloudLook | undefined {
  return raw === undefined || raw === "" ? undefined : checkCloudLook(raw, warn);
}

/** Parses a `1`-means-on flag (`WWT_TOOLBAR_PANEL`). */
export function parseOnFlag(raw: string | undefined): boolean {
  return raw === "1";
}

/** Parses a default-on flag (`WWT_UI_GRID`, `WWT_TAB_GROUPS`, `WWT_UI_RIPPLE`, `WWT_UI_EDGE_ADAPT`): only `0` turns it off. */
export function parseOffFlag(raw: string | undefined): boolean {
  return raw !== "0";
}

/** Parses `argv` (without node/script) and `env`. */
export function readDaemonConfig(argv: readonly string[] = process.argv.slice(2), env: Record<string, string | undefined> = process.env): DaemonConfig {
  const flag = (name: string): string | undefined => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit?.slice(name.length + 3);
  };
  const size = /^(\d{3,5})x(\d{3,5})$/.exec(env.WWT_WINDOW_SIZE ?? "");
  // Default 0 (off): after a Space finished with no window left, closing Chrome left a
  // chrome.exe that never exits (TerminateProcess included), so every later call failed "No active browser".
  const idle = Number(env.WWT_CHROME_IDLE_MS ?? "0");
  return {
    serverName: flag("server-name") ?? DEFAULT_SERVER_NAME,
    profileId: flag("profile") ?? env.WWT_PROFILE ?? "default",
    windowSize: size ? { width: Number(size[1]), height: Number(size[2]) } : undefined,
    chromeIdleMs: Number.isFinite(idle) && idle >= 0 ? idle : 0,
    extensionPath: env.WWT_EXTENSION === "0" ? undefined : env.WWT_EXTENSION_PATH || extensionDir(),
    uiStyle: parseUiStyle(env.WWT_UI_STYLE),
    uiLang: parseUiLang(env.WWT_UI_LANG),
    uiGrid: parseOffFlag(env.WWT_UI_GRID),
    uiEdge: parseUiEdge(env.WWT_UI_EDGE),
    uiEdgeLevel: parseUiEdgeLevel(env.WWT_UI_EDGE_LEVEL),
    uiRipple: parseOffFlag(env.WWT_UI_RIPPLE),
    uiEdgeAdapt: parseOffFlag(env.WWT_UI_EDGE_ADAPT),
    ...(env.WWT_UI_CLOUD_LOOK ? { uiCloudLook: parseUiCloudLook(env.WWT_UI_CLOUD_LOOK) } : {}),
    toolbarPanel: parseOnFlag(env.WWT_TOOLBAR_PANEL),
    ...(env.WWT_COWORK === "1" ? { cowork: true } : {}),
    ...(env.WWT_USER_TABS === "0" ? {} : { userTabs: true }),
    barFeatures: barFeaturesFromEnv(env),
    ...(env.WWT_SNAPSHOT_DELTA === "1" ? { snapshotDelta: true } : {}),
    tabGroups: parseOffFlag(env.WWT_TAB_GROUPS),
    ...(argv.includes("--prewarm") ? { prewarm: true } : {}),
    browser: parseBrowser(env.WWT_BROWSER),
    ...(env.WWT_DISPLAY === "0" || argv.includes("--no-display") ? { display: false } : {}),
    ...((): { toggleShortcut?: ToggleShortcut } => {
      const raw = flag("toggle-shortcut") ?? env.WWT_TOGGLE_SHORTCUT;
      const v = parseToggleShortcut(raw);
      if (raw && !v) process.stderr.write(`[wwt-daemon] toggle shortcut ${JSON.stringify(raw)} is not a Chrome shortcut (Ctrl or Alt, optional Shift, one key); the default stays\n`);
      return v ? { toggleShortcut: v } : {};
    })(),
  };
}
