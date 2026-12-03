/**
 * Helpers for the integration tests: run the repo's wwt-browser CLI
 * (`packages/cli/dist/bin.js`) against the composed daemon, and shut that daemon down.
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const CLI_BIN = join(repo, "packages", "cli", "dist", "bin.js");

/**
 * Environment for a test daemon: temporary data root (→ temporary profile), small windows.
 * @param {{dataRoot: string, windowSize?: string, extra?: Record<string,string>}} o
 */
export function cliEnv({ dataRoot, windowSize = "800x600", extra = {} }) {
  return { ...process.env, WWT_DATA_ROOT: dataRoot, WWT_WINDOW_SIZE: windowSize, WWT_CHROME_IDLE_MS: "0", ...extra };
}

/**
 * Runs `node packages/cli/dist/bin.js <args>` and collects output.
 * @param {string[]} args
 * @param {{stdin?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number}} [o]
 */
export function runWwt(args, { stdin, env = process.env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdin ?? "");
  });
}

/** Sends `shutdown{force}` to the daemon of `serverName` (no-op when none listens). Waits for it to go. */
export async function shutdownDaemon(serverName, env = process.env) {
  const saved = process.env.WWT_DATA_ROOT;
  process.env.WWT_DATA_ROOT = env.WWT_DATA_ROOT ?? "";
  try {
    const { IpcClient } = await import(pathToFileURL(join(repo, "packages", "cli", "dist", "index.js")).href);
    const { currentPlatform, socketPath, tokenFile } = await import("@wwt/protocol");
    const p = currentPlatform();
    let client;
    try {
      client = await IpcClient.connect(socketPath(p, serverName), tokenFile(p, serverName), "0.0.0");
    } catch {
      return false;
    }
    const closed = new Promise((r) => client.onClosed(() => r(undefined)));
    client.send({ type: "shutdown", force: true });
    await Promise.race([closed, new Promise((r) => setTimeout(r, 15_000))]);
    client.close();
    return true;
  } finally {
    if (saved === undefined) delete process.env.WWT_DATA_ROOT;
    else process.env.WWT_DATA_ROOT = saved;
  }
}
