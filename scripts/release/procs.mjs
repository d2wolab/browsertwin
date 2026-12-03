/**
 * Processes started from a temporary test folder (daemon, worker, Chrome of a temp profile), for the
 * verify-* scripts: they must not leave anything running when they end.
 * A path is matched as given and with links resolved (macOS: /var/... is /private/var/...).
 * @module
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";

/** `[{pid, cmd}]` of processes whose command line contains `dir` (either spelling). Never this process. */
export function processesUnder(dir) {
  const needles = [dir];
  try {
    const real = realpathSync(dir);
    if (real !== dir) needles.push(real);
  } catch {
    // folder already removed: the given spelling only
  }
  let rows;
  if (process.platform === "win32") {
    const script = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }";
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    rows = (r.stdout ?? "").split(/\r?\n/).map((l) => l.split("\t")).filter((x) => x.length >= 2).map(([pid, ...c]) => ({ pid: Number(pid), cmd: c.join("\t") }));
  } else {
    const r = spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    rows = (r.stdout ?? "").split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), cmd: m[2] }));
  }
  const fold = (s) => (process.platform === "win32" ? s.toLowerCase() : s);
  return rows.filter((p) => p.pid !== process.pid && needles.some((n) => fold(p.cmd).includes(fold(n))));
}

/**
 * Stops every process under `dir`: TERM, then KILL after `graceMs`. Returns the processes found.
 * @param {string} dir
 * @param {{graceMs?: number}} [o]
 */
export async function stopProcessesUnder(dir, o = {}) {
  const found = processesUnder(dir);
  const signal = (pid, sig) => {
    try {
      process.kill(pid, sig);
    } catch {
      // already gone
    }
  };
  for (const p of found) signal(p.pid, "SIGTERM");
  const until = Date.now() + (o.graceMs ?? 5000);
  while (Date.now() < until && processesUnder(dir).length) await new Promise((r) => setTimeout(r, 200));
  for (const p of processesUnder(dir)) signal(p.pid, "SIGKILL");
  return found;
}
