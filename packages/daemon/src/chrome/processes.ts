/**
 * Process helpers for ChromeHost: pid liveness and the direct children of a
 * browser process we launched. Only ever used on pids this daemon spawned (and
 * their direct children), never on the user's own Chrome.
 *
 * @module
 */

import { execFile } from "node:child_process";

/** `true` while `pid` exists (`process.kill(pid, 0)`; EPERM = exists, owned by someone else). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Direct children of `pid` (renderer, GPU, utility, crashpad of a Chrome we
 * launched). Windows keeps a child's ParentProcessId after the parent died, so
 * this still finds the children of a browser process that is already gone.
 */
export function childPids(pid: number, platform: NodeJS.Platform = process.platform): Promise<number[]> {
  return new Promise((resolve) => {
    const done = (err: Error | null, stdout: string) =>
      resolve(err ? [] : String(stdout).split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== pid));
    if (platform === "win32") {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}").ProcessId`],
        { windowsHide: true, timeout: 10_000 },
        (err, stdout) => done(err, String(stdout)),
      );
    } else {
      execFile("pgrep", ["-P", String(pid)], { timeout: 5000 }, (err, stdout) => {
        // pgrep exits 1 when nothing matches.
        done(err && (err as unknown as { code?: unknown }).code !== 1 ? err : null, String(stdout ?? ""));
      });
    }
  });
}

/**
 * Chrome processes whose command line carries exactly `--user-data-dir=<dir>`.
 * The folder is our dedicated profile (launch refuses it while anything else
 * uses it), so these are descendants of a Chrome we launched — including ones
 * whose parent already died and is not their direct parent any more.
 */
export function pidsUsingProfile(userDataDir: string, platform: NodeJS.Platform = process.platform): Promise<number[]> {
  const flag = `--user-data-dir=${userDataDir}`;
  return new Promise((resolve) => {
    if (platform === "win32") {
      execFile(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$f = $env:WWT_PROFILE_FLAG; Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Where-Object { $_.CommandLine -and ($_.CommandLine.Contains($f + ' ') -or $_.CommandLine.Contains('"' + $f + '"') -or $_.CommandLine.EndsWith($f)) } | ForEach-Object { $_.ProcessId }`,
        ],
        { windowsHide: true, timeout: 15_000, env: { ...process.env, WWT_PROFILE_FLAG: flag } },
        (err, stdout) => resolve(err ? [] : String(stdout).split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0)),
      );
    } else {
      execFile("ps", ["-axo", "pid=,command="], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve([]);
        const out: number[] = [];
        for (const line of String(stdout).split("\n")) {
          const m = /^\s*(\d+)\s+(.*)$/.exec(line);
          if (m && (m[2].includes(flag + " ") || m[2].endsWith(flag))) out.push(Number(m[1]));
        }
        resolve(out);
      });
    }
  });
}

/** Kills each pid (SIGKILL), ignoring ones already gone. */
export function killPids(pids: readonly number[]): void {
  for (const p of pids) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}
