/**
 * Entry of the single executable. One binary, two names:
 *   wwt-browser(.exe)   the CLI (packages/cli)
 *   wwt-browserd(.exe)  a launcher that starts the daemon with the bundled Node and returns at once
 *                       (the CLI starts the daemon detached through this name, see launch.ts).
 * Bundled to CommonJS by scripts/release/build-cli-sea.mjs (`import.meta.url` is shimmed).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { processIo, runCli } from "../../packages/cli/dist/main.js";

const self = basename(process.execPath).toLowerCase().replace(/\.exe$/, "");

function launchDaemon(args) {
  const root = dirname(process.execPath);
  const node = join(root, "node", process.platform === "win32" ? "node.exe" : "node");
  const entry = join(root, "lib", "daemon-main.mjs");
  if (!existsSync(node) || !existsSync(entry)) {
    process.stderr.write(`wwt-browserd: incomplete install (missing ${existsSync(node) ? entry : node})\n`);
    return 1;
  }
  const child = spawn(node, [entry, ...args], { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
  child.on("error", () => {});
  child.unref();
  return 0;
}

// Under SEA, process.argv = [execPath, execPath, ...userArgs].
const userArgs = process.argv.slice(2);
(async () => {
  if (self === 'wwt-browserd') process.exitCode = launchDaemon(userArgs);
  else process.exitCode = await runCli(userArgs, processIo());
})();
