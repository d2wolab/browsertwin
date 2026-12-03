/**
 * Chrome versions this build was verified on. A Chrome outside the range
 * still runs; the host only warns, because what pages see of the browser, the snapshot
 * source (`Page.getAnnotatedPageContent`) and CDP behaviour can change between
 * major versions.
 *
 * @module
 */

/**
 * Major versions verified with the real-Chrome gates (guard, first-run,
 * snapshot). Update this one list after re-running them on a new major.
 */
export const CHROME_VERIFIED_MAJORS: readonly number[] = [157, 158];

/**
 * Major version of `"158.0.8127.36"` / `"Chrome/158.0…"` / `"HeadlessChrome/158…"` / Edge's `"Edg/158.0.3179.54"`;
 * `undefined` if none. Edge follows the Chromium major (only its minor/build numbers differ), so the same
 * verified majors apply.
 */
export function chromeMajor(version: string): number | undefined {
  const m = /(?:^|[/\s])(\d+)\.\d+(?:\.\d+)*/.exec(String(version).trim());
  return m ? Number(m[1]) : undefined;
}

/** Result of {@link checkChromeVersion}. */
export interface ChromeVersionCheck {
  /** Parsed major version, if any. */
  major?: number;
  /** True when the major version is in {@link CHROME_VERIFIED_MAJORS}. */
  verified: boolean;
  /** One-line warning when not verified. */
  warning?: string;
}

/** Checks a version string against {@link CHROME_VERIFIED_MAJORS}. */
export function checkChromeVersion(version: string, verified: readonly number[] = CHROME_VERIFIED_MAJORS, label = "Chrome"): ChromeVersionCheck {
  const major = chromeMajor(version);
  if (major !== undefined && verified.includes(major)) return { major, verified: true };
  const range = verified.length ? verified.join(", ") : "none";
  const what = major === undefined ? `${label} version "${version}" could not be read` : `${label} ${version} is outside the verified versions (${range})`;
  return {
    ...(major !== undefined ? { major } : {}),
    verified: false,
    warning: `warning: ${what}; continuing, but detection, snapshot and input behaviour were not checked on it.`,
  };
}

/**
 * Collects version warnings for a daemon: every one goes to `log`; each Chrome version is
 * queued once for the user, and {@link VersionNotices.take} hands the queue out (the runner
 * writes it to the stderr of the next CLI run that ends, since a CLI-started daemon has no stderr).
 */
export interface VersionNotices {
  /** Pass as `ChromeHostOptions.onVersionWarning`. */
  onVersionWarning(message: string, info: { profileId: string; version: string }): void;
  /** Queued notices, emptied. */
  take(): string[];
}

/** Creates a {@link VersionNotices}. */
export function createVersionNotices(log: (line: string) => void = () => {}): VersionNotices {
  const queued: string[] = [];
  const seen = new Set<string>();
  return {
    onVersionWarning(message, info) {
      log(`chrome ${info.profileId}: ${message}`);
      if (seen.has(info.version)) return;
      seen.add(info.version);
      queued.push(message);
    },
    take: () => queued.splice(0),
  };
}
