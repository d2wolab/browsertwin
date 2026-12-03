/**
 * Chrome executable discovery: `WWT_CHROME_PATH`, then on
 * Windows the `App Paths` registry key (HKCU, HKLM) and the I8 candidates,
 * on macOS the app bundle under `/Applications` and `~/Applications`.
 *
 * Linux is not a product target (R9: Windows, macOS). Its candidates exist
 * only so development and tests can run real Chrome on Linux machines
 * (for example cloud containers): fixed install paths, then the same command
 * names on `PATH`.
 *
 * @module
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";

import { CHROME_EXECUTABLE_CANDIDATES } from "@wwt/protocol";
import type { BrowserKind } from "@wwt/protocol";

/** Environment variable that overrides discovery. */
export const WWT_CHROME_PATH_ENV = "WWT_CHROME_PATH";

/** Inputs of {@link findChromeExecutable} (all injectable for tests). */
export interface FindChromeOptions {
  /** Browser family (default `chrome`). */
  browser?: BrowserKind;
  /** Platform (default `process.platform`). */
  platform?: NodeJS.Platform;
  /** Environment (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Home directory (default `os.homedir()`). */
  home?: string;
  /** File existence check. */
  exists?: (path: string) => boolean;
  /** Reads the default value of a registry key; `undefined` when absent (win32 only). */
  readRegistryDefault?: (key: string) => Promise<string | undefined>;
}

const WIN_APP_PATHS: Record<BrowserKind, string> = {
  chrome: "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
  edge: "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe",
};

const EXTRA_CANDIDATES: Record<"win32" | "darwin", Record<BrowserKind, readonly string[]>> = {
  win32: {
    chrome: [],
    // Stable is a system install under Program Files (x86); a per-user install goes to %LOCALAPPDATA%.
    edge: [
      "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe",
      "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe",
      "%LOCALAPPDATA%\\Microsoft\\Edge\\Application\\msedge.exe",
    ],
  },
  darwin: {
    chrome: ["~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
    edge: [
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "~/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ],
  },
};

/**
 * Linux (development and tests only, not a product target): install paths of
 * Google Chrome / Chromium packages, then these command names on `PATH`.
 */
export const LINUX_CHROME_CANDIDATES: Record<BrowserKind, { paths: readonly string[]; commands: readonly string[] }> = {
  chrome: {
    paths: [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    ],
    commands: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"],
  },
  edge: {
    paths: ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable", "/opt/microsoft/msedge/msedge"],
    commands: ["microsoft-edge", "microsoft-edge-stable"],
  },
};

/** Expands `%VAR%` (win32) and a leading `~`. Returns `undefined` if a variable is unset. */
export function expandPath(path: string, env: Readonly<Record<string, string | undefined>>, home: string): string | undefined {
  let missing = false;
  const out = path.replace(/%([^%]+)%/g, (_, name: string) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    const v = key ? env[key] : undefined;
    if (!v) missing = true;
    return v ?? "";
  });
  if (missing) return undefined;
  return out.startsWith("~/") ? home.replace(/[\\/]+$/, "") + out.slice(1) : out;
}

/** Parses `reg query <key> /ve` output (any UI language). */
export function parseRegDefault(stdout: string): string | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const m = /\sREG_(?:EXPAND_)?SZ\s+(.+?)\s*$/.exec(line);
    if (m) return m[1].replace(/^"(.*)"$/, "$1");
  }
  return undefined;
}

/** Default registry reader: `reg.exe query`. */
export function regQueryDefault(key: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("reg", ["query", key, "/ve"], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      resolve(err ? undefined : parseRegDefault(String(stdout)));
    });
  });
}

/** Every candidate path in search order (for diagnostics and tests). */
export async function chromeCandidates(options: FindChromeOptions = {}): Promise<string[]> {
  const browser = options.browser ?? "chrome";
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const out: string[] = [];
  const override = env[WWT_CHROME_PATH_ENV];
  if (override) out.push(override);
  if (platform === "win32") {
    const read = options.readRegistryDefault ?? regQueryDefault;
    for (const hive of ["HKCU", "HKLM"]) {
      const v = await read(`${hive}\\${WIN_APP_PATHS[browser]}`);
      if (v) out.push(v);
    }
    const list = browser === "chrome" ? CHROME_EXECUTABLE_CANDIDATES.win32 : EXTRA_CANDIDATES.win32.edge;
    for (const c of list) {
      const p = expandPath(c, env, home);
      if (p) out.push(p);
    }
  } else if (platform === "darwin") {
    const list = browser === "chrome" ? [...CHROME_EXECUTABLE_CANDIDATES.darwin, ...EXTRA_CANDIDATES.darwin.chrome] : EXTRA_CANDIDATES.darwin.edge;
    for (const c of list) {
      const p = expandPath(c, env, home);
      if (p) out.push(p);
    }
  } else if (platform === "linux") {
    const { paths, commands } = LINUX_CHROME_CANDIDATES[browser];
    out.push(...paths);
    const dirs = (env.PATH ?? "").split(":").filter((d) => d.startsWith("/"));
    for (const name of commands) for (const d of dirs) out.push(posix.join(d, name));
  }
  return [...new Set(out)];
}

/**
 * Finds the installed Chrome (or Edge).
 * @throws Error with `code: 'CHROME_NOT_FOUND'`.
 */
export async function findChromeExecutable(options: FindChromeOptions = {}): Promise<string> {
  const exists = options.exists ?? existsSync;
  const candidates = await chromeCandidates(options);
  for (const c of candidates) if (exists(c)) return c;
  const browser = options.browser ?? "chrome";
  throw Object.assign(new Error(`${browser === "edge" ? "Microsoft Edge" : "Google Chrome"} not found (looked in: ${candidates.join("; ") || "nothing for this platform"}). Set ${WWT_CHROME_PATH_ENV}.`), {
    code: "CHROME_NOT_FOUND",
  });
}
