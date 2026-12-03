#!/usr/bin/env node
/**
 * Probe (needs a real Chrome, NOT part of `npm test`): is an extension that is only
 * copied as a folder (`Default/Extensions/<id>/<version>/`) into a fresh profile
 * adopted by Chrome? Extension folder copy probe.
 *
 *   node packages/profile/scripts/extension-copy-probe.mjs
 *
 * Runs inside the machine-wide real-browser lock, with a temp --user-data-dir,
 * headless (no window), and removes everything afterwards. Uses a made-up
 * extension id and manifest; no user data is read.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withRealBrowserLock } from "../../../test/lib/realbrowser-lock.mjs";

const chrome = process.env.WWT_CHROME || (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
const ID = "abcdefghijklmnopabcdefghijklmnop";

await withRealBrowserLock({ owner: "[wwt] extension-copy-probe", timeoutMs: 20 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wwt-extprobe-"));
  let child;
  try {
    const extDir = join(dir, "Default", "Extensions", ID, "1.0_0");
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(extDir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "wwt probe", version: "1.0" }));
    child = spawn(chrome, [`--user-data-dir=${dir}`, "--headless=new", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", "about:blank"], { stdio: "ignore" });
    const portFile = join(dir, "DevToolsActivePort");
    for (let i = 0; i < 100 && !existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
    if (!existsSync(portFile)) throw new Error("Chrome did not start");
    const [port] = readFileSync(portFile, "utf8").split("\n");
    await new Promise((r) => setTimeout(r, 4000)); // let Chrome scan its extension folders
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const loaded = targets.some((t) => String(t.url).includes(ID));
    const ws = new WebSocket((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    await new Promise((r) => child.once("exit", r));
    const readJson = (f) => { try { return JSON.parse(readFileSync(join(dir, "Default", f), "utf8")); } catch { return undefined; } };
    const registered = Boolean(readJson("Secure Preferences")?.extensions?.settings?.[ID] || readJson("Preferences")?.extensions?.settings?.[ID]);
    console.log(JSON.stringify({ chrome, folderStillThere: existsSync(extDir), registeredInPreferences: registered, pageTargetFromExtension: loaded }, null, 2));
    console.log(registered ? "RESULT: Chrome adopted the copied folder" : "RESULT: Chrome did NOT register a folder-only copy (needs an entry in Secure Preferences with a valid MAC) -> use the install-list route");
  } finally {
    if (child && child.exitCode === null) child.kill();
    await new Promise((r) => setTimeout(r, 500));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});
