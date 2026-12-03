/**
 * I8 — ChromeHost and launch flags.
 *
 * Flags are the canonical launch list. Changing them changes what every page sees of the browser, so
 * re-run the real-browser tests after an edit.
 * Implemented in `packages/daemon/src/chrome`.
 *
 * Frozen: only optional fields may be added.
 *
 * @module
 */

import type { CdpMux } from "./cdp-mux.js";
import type { Unsubscribe } from "./space.js";

/** CDP transport. `pipe` is the default; `port` is the D-CONN fallback. */
export type ChromeTransport = "pipe" | "port";

/** Browser family. Chrome first; Edge only if time remains (9.1 I11). */
export type BrowserKind = "chrome" | "edge";

/**
 * Flags common to both transports, in canonical order, excluding
 * `--user-data-dir` (added by {@link buildChromeArgs}) and the transport flag.
 */
export const CHROME_BASE_FLAGS: readonly string[] = [
  "--no-startup-window",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-blink-features=AutomationControlled",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
  "--disable-features=CalculateNativeWinOcclusion",
  "--enable-unsafe-extension-debugging",
];

/** Transport flag for `pipe` (fd 3 = to Chrome, fd 4 = from Chrome, NUL-delimited JSON). */
export const CHROME_PIPE_FLAG = "--remote-debugging-pipe";

/** Builds the transport flag for `port` (127.0.0.1, fixed non-zero random port per launch). */
export function chromePortFlag(port: number): string {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new RangeError(`invalid remote debugging port: ${port}`);
  }
  return `--remote-debugging-port=${port}`;
}

/** Flags that must never appear. */
export const CHROME_FORBIDDEN_FLAGS: readonly string[] = [
  "--enable-automation",
  "--headless",
  "--disable-extensions",
  "--user-agent",
  "--window-size",
  "--disable-gpu",
  "--remote-debugging-address",
];

/** Options of {@link buildChromeArgs}. */
export interface ChromeArgsOptions {
  /** Absolute dedicated profile folder. */
  userDataDir: string;
  /** Transport (default `pipe`). */
  transport?: ChromeTransport;
  /** Required when `transport === 'port'`. */
  port?: number;
  /** Extra flags (tests only); forbidden flags are rejected. */
  extra?: readonly string[];
}

/**
 * Canonical argv (without the executable) for launching Chrome.
 * `--user-data-dir` comes first, then the transport flag, then {@link CHROME_BASE_FLAGS}.
 *
 * @throws RangeError when a forbidden flag is passed in `extra` or `port` is missing.
 */
export function buildChromeArgs(options: ChromeArgsOptions): string[] {
  const transport = options.transport ?? "pipe";
  const transportFlag =
    transport === "pipe"
      ? CHROME_PIPE_FLAG
      : chromePortFlag(options.port ?? Number.NaN);
  const extra = [...(options.extra ?? [])];
  for (const flag of extra) {
    const name = flag.split("=")[0];
    if (CHROME_FORBIDDEN_FLAGS.includes(name) || name === "--remote-debugging-port" || name === "--remote-debugging-pipe") {
      throw new RangeError(`flag not allowed: ${flag}`);
    }
  }
  return [`--user-data-dir=${options.userDataDir}`, transportFlag, ...CHROME_BASE_FLAGS, ...extra];
}

/** Profile to launch. */
export interface ChromeProfileRef {
  /** Profile id (I9). */
  id: string;
  /** Absolute `--user-data-dir`. */
  userDataDir: string;
}

/** Options of {@link ChromeHost.launch}. */
export interface ChromeLaunchOptions {
  /** Default `pipe`. */
  transport?: ChromeTransport;
  /** Executable override (else discovered). */
  executablePath?: string;
  /** Browser family (default `chrome`). */
  browser?: BrowserKind;
  /** Load the companion extension via `Extensions.loadUnpacked` after connect. */
  extensionPath?: string;
  /** Launch timeout (ms) until the CDP connection answers `Browser.getVersion`. */
  timeoutMs?: number;
}

/** A running Chrome. */
export interface ChromeInstance {
  /** Profile it runs. */
  profileId: string;
  /** Multiplexer over its connection. */
  mux: CdpMux;
  /** Browser process id. */
  pid: number;
  /** Chrome version (e.g. `157.0.8103.79`). */
  version: string;
  /** Transport in use. */
  transport: ChromeTransport;
  /** Extension id when the companion extension was loaded. */
  extensionId?: string;
}

/** Why a Chrome went away. */
export interface ChromeExitInfo {
  /** Profile. */
  profileId: string;
  /** Exit code, if any. */
  code: number | null;
  /** Signal, if any. */
  signal: string | null;
  /** `true` when we asked it to close. */
  expected: boolean;
}

/** Launch failure codes. */
export type ChromeLaunchErrorCode =
  | "CHROME_NOT_FOUND"
  | "PROFILE_IN_USE"
  | "LAUNCH_TIMEOUT"
  | "LAUNCH_FAILED";

/**
 * I8. Starts and supervises one Chrome per profile.
 */
export interface ChromeHost {
  /**
   * Launches (or returns the already running) Chrome for `profile`.
   * Rejects with an `Error` whose `code` is a {@link ChromeLaunchErrorCode}.
   */
  launch(profile: ChromeProfileRef, options?: ChromeLaunchOptions): Promise<ChromeInstance>;
  /** The running instance for a profile, if any. */
  get(profileId: string): ChromeInstance | undefined;
  /** Called when a Chrome exits for any reason. */
  onExit(listener: (info: ChromeExitInfo) => void): Unsubscribe;
  /** Closes one profile's Chrome, or all when omitted. */
  close(profileId?: string): Promise<void>;
}

/** Candidate executable locations per platform (the Windows registry is read too). */
export const CHROME_EXECUTABLE_CANDIDATES: Readonly<Record<"win32" | "darwin", readonly string[]>> = {
  win32: [
    "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe",
    "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe",
    "%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe",
  ],
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
};
