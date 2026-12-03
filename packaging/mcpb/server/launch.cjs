#!/usr/bin/env node
/**
 * Claude Desktop extension launcher: starts the INSTALLED BrowserTwin CLI as `btwin mcp`
 * and connects its stdin/stdout to the client. The extension carries no engine code; it
 * only finds the binary the BrowserTwin installer put in place:
 *
 *   1. BTWIN_BROWSER_BIN / WWT_BROWSER_BIN (WWT_ is set from the optional "BrowserTwin CLI" field of
 *      the extension settings)
 *   2. macOS   ~/Library/Application Support/BrowserTwin/current/btwin
 *      Windows %LOCALAPPDATA%\Programs\BrowserTwin\current\btwin.exe
 *      then the 0.1.0-beta.1 install (wwt-lite folders, `wwt-browser`) when it was not moved yet
 *   3. `btwin` on the PATH
 *
 * CommonJS, no dependencies: runs on the Node that Claude Desktop ships.
 */
"use strict";
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { homedir } = require("node:os");
const path = require("node:path");

function candidates(env, platform, home) {
  // Join with the TARGET platform's separator, not the host's (matters only when the
  // function is called for another OS, as the tests do; at run time they are the same).
  const { join } = platform === "win32" ? path.win32 : path.posix;
  const list = [];
  const configured = (env.BTWIN_BROWSER_BIN || env.WWT_BROWSER_BIN || "").trim();
  // An unset optional setting may arrive as the literal placeholder.
  if (configured && !configured.startsWith("${")) list.push(configured);
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
    list.push(join(local, "Programs", "BrowserTwin", "current", "btwin.exe"));
    list.push(join(local, "Programs", "wwt-lite", "current", "wwt-browser.exe"));
  } else if (platform === "darwin") {
    list.push(join(home, "Library", "Application Support", "BrowserTwin", "current", "btwin"));
    list.push(join(home, "Library", "Application Support", "wwt-lite", "current", "wwt-browser"));
  }
  return list;
}

function resolveBinary(env = process.env, platform = process.platform, home = homedir()) {
  return candidates(env, platform, home).find((p) => existsSync(p)) || (platform === "win32" ? "btwin.exe" : "btwin");
}

function main() {
  const bin = resolveBinary();
  const child = spawn(bin, ["mcp"], { stdio: "inherit", windowsHide: true, env: process.env });
  child.on("error", (error) => {
    process.stderr.write(
      `BrowserTwin extension: cannot start ${bin} (${error.message}).\n` +
        "Install BrowserTwin first (one-line install from the BrowserTwin releases page), or set the BrowserTwin CLI path in the extension settings.\n",
    );
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
}

module.exports = { candidates, resolveBinary };
if (require.main === module) main();
