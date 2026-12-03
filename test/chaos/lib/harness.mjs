/**
 * Isolated wwt-browser daemon lifecycle for chaos runs.
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cliEnv, runWwt, shutdownDaemon, CLI_BIN } from "../../integration/lib/wwt.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export function makeServerName(seed) {
  // CLI: 1–64 chars a-z, 0-9, -, start letter/digit
  return `c${String(seed).slice(0, 8)}${process.pid}`.replace(/[^a-z0-9-]/gi, "").toLowerCase().slice(0, 64);
}

/**
 * @param {{ seed: number, uiStyle?: string, grid?: string, headless?: boolean, windowSize?: string }} o
 */
export function createSession(o) {
  const dataRoot = mkdtempSync(join(tmpdir(), "wwt-chaos-"));
  const serverName = makeServerName(o.seed);
  const scriptsDir = join(dataRoot, "scripts");
  mkdirSync(scriptsDir, { recursive: true });
  const statePath = join(dataRoot, "chaos-state.json");
  writeFileSync(statePath, JSON.stringify({ spaceId: null }), "utf8");
  const env = cliEnv({
    dataRoot,
    windowSize: o.windowSize ?? "900x700",
    extra: {
      WWT_UI_STYLE: o.uiStyle ?? "rich",
      WWT_GRID: o.grid ?? "0",
      WWT_DAEMON_LOG: join(dataRoot, "daemon.log"),
      ...(o.headless ? { WWT_HEADLESS: "1" } : {}),
    },
  });
  return { dataRoot, serverName, scriptsDir, statePath, env, repo, CLI_BIN };
}

export function readState(session) {
  try {
    return JSON.parse(readFileSync(session.statePath, "utf8"));
  } catch {
    return { spaceId: null };
  }
}

export function writeState(session, patch) {
  const cur = readState(session);
  writeFileSync(session.statePath, JSON.stringify({ ...cur, ...patch }), "utf8");
}

export async function stopSession(session) {
  try {
    await shutdownDaemon(session.serverName, session.env);
  } catch {
    /* ignore */
  }
  try {
    rmSync(session.dataRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/**
 * Run a top-level await script via `wwt-browser nodejs` (stdin).
 * Scripts should print `::result::{json}` for structured output.
 */
export async function runScript(session, name, source, { timeoutMs = 45_000 } = {}) {
  const path = join(session.scriptsDir, `${name}.mjs`);
  writeFileSync(path, source, "utf8");
  const t0 = Date.now();
  const r = await runWwt([`--server-name=${session.serverName}`, "nodejs"], {
    stdin: source,
    env: session.env,
    timeoutMs,
  });
  const ms = Date.now() - t0;
  // Wall-clock only: navigation "timeout" errors are expected under chaos, not runner stalls.
  const timedOut = ms >= timeoutMs - 100;
  return { ...r, ms, timedOut, path };
}

/** Chrome pid for this daemon via status IPC (same approach as wwt-features). */
export async function chromePid(session) {
  const saved = process.env.WWT_DATA_ROOT;
  process.env.WWT_DATA_ROOT = session.dataRoot;
  try {
    const { IpcClient } = await import(pathToFileURL(join(repo, "packages", "cli", "dist", "index.js")).href);
    const { currentPlatform, socketPath, tokenFile } = await import("@wwt/protocol");
    const p = currentPlatform();
    const client = await IpcClient.connect(socketPath(p, session.serverName), tokenFile(p, session.serverName), "chaos");
    const status = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), 5000);
      const off = client.subscribe((m) => {
        if (m.type === "status") {
          clearTimeout(t);
          off();
          resolve(m);
        }
      });
      client.send({ type: "status" });
    });
    client.close();
    return status?.chrome?.[0]?.pid ?? null;
  } catch {
    return null;
  } finally {
    if (saved === undefined) delete process.env.WWT_DATA_ROOT;
    else process.env.WWT_DATA_ROOT = saved;
  }
}

export function killHard(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* gone */
  }
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function daemonLog(session) {
  const p = join(session.dataRoot, "daemon.log");
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

export { runWwt, CLI_BIN };
