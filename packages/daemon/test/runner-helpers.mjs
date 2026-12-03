/**
 * Test helpers: a real IPC server + RunnerService around a FakeSdkHost, and an in-process
 * `runCli` with captured I/O. Every daemon gets its own server name (pipe names are per user,
 * not per data root) and its own temp data root.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { currentPlatform } from "@wwt/protocol";
import { FakeSdkHost } from "@wwt/protocol/testing";

import { startRunnerDaemon } from "../dist/runner/daemon.js";
import { runCli } from "../../cli/dist/main.js";

export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const sdkEntry = join(repoRoot, "dist", "sdk", "index.js");

/**
 * Removes a temp folder without letting a cleanup failure replace the test's result. A one-shot run
 * settles at the worker's end-of-run report, a moment before the worker process exits; on Windows that
 * process (its working folder may be this folder) or a just-killed one can still hold the folder
 * (EPERM/EBUSY), so retry with a delay and, if it still fails, only report the leftover folder.
 */
export function removeTemp(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (e) {
    process.stderr.write(`  (cleanup of ${dir} failed: ${e?.code ?? e}; left behind)\n`);
  }
}

/** Starts a daemon around a fresh FakeSdkHost. */
export async function startTestDaemon(extra = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "wwt5-"));
  const serverName = `t${randomBytes(5).toString("hex")}`;
  const platform = { ...currentPlatform(), env: { ...process.env, WWT_DATA_ROOT: tmp } };
  const host = extra.host ?? new FakeSdkHost();
  const daemon = await startRunnerDaemon({ host, serverName, platform, version: "9.9.9-test", sdkPath: sdkEntry, ...extra.options });
  return {
    daemon,
    host,
    serverName,
    platform,
    tmp,
    /** Runs the CLI in-process against this daemon. */
    async cli(args, { stdin = "", tty = false, cwd = process.cwd(), env, stderrDiscarded } = {}) {
      const out = [];
      const err = [];
      const outTimes = [];
      const code = await runCli([`--server-name=${serverName}`, ...args], {
        async readStdin() {
          return Buffer.from(stdin);
        },
        stdout: (c) => {
          out.push(typeof c === "string" ? c : Buffer.from(c).toString("utf8"));
          outTimes.push(Date.now());
        },
        stderr: (c) => err.push(c),
        stdinIsTTY: tty,
        stdoutIsTTY: false,
        ...(stderrDiscarded ? { stderrDiscarded: true } : {}),
        platform: env ? { ...platform, env: { ...platform.env, ...env } } : platform,
        cwd,
        onInterrupt: () => () => {},
      });
      return { code, stdout: out.join(""), stderr: err.join(""), outChunks: out, outTimes };
    },
    async close() {
      await daemon.close();
      removeTemp(tmp);
    },
  };
}
