/**
 * Two engines on one computer, the way BrowserTwin and an app that embeds the engine would
 * run, with their own `WWT_DATA_ROOT` and `--server-name`. No window: the daemons start without Chrome (no task), and
 * the shortcut check runs in a headless Chrome of its own (temp profile, about:blank, behind the real-browser lock).
 *
 * - engine A: the defaults; engine B: display off, shortcut Ctrl+Shift+U, updates off (all from B's
 *   daemon-settings.json, the way an embedding app sets them without an environment)
 * - both answer on their own socket with their own token; nothing of one is under the other's data root
 * - `bar.poll`: A as before (no `display`), B `display: false`
 * - B's extension copy (only under B's data root) gives Chrome the new key; an existing profile follows it too;
 *   `off` leaves no key
 * - `btwin upgrade --check` with B's data root installs nothing; with A's it goes on as before
 * - a third daemon with A's server name and A's data root is refused (the spawn lock / socket in use)
 *
 *   npm run build && node test/integration/embed-two-engines.mjs [--out file.json]
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const imp = (p) => import(pathToFileURL(join(root, p)).href);
const { withRealBrowserLock, realBrowserLockPath, defaultDataRoot } = await imp("test/lib/realbrowser-lock.mjs");
const { findChromeExecutable } = await imp("packages/daemon/dist/chrome/find.js");
const { HostApiClient } = await imp("packages/hostapi-client/dist/index.js");
const { currentPlatform, socketPath, tokenFile, profilesDir } = await imp("packages/protocol/dist/index.js");
const { CLI_BIN, shutdownDaemon } = await imp("test/integration/lib/wwt.mjs");
const OUT = (() => {
  const i = process.argv.indexOf("--out");
  return i > 0 ? process.argv[i + 1] : undefined;
})();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (ok, what, detail) => {
  results.push({ ok: !!ok, what, ...(ok ? {} : { detail }) });
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${ok ? "" : " " + String(JSON.stringify(detail)).slice(0, 400)}`);
};

const tmp = mkdtempSync(join(tmpdir(), "wwt-embed2-"));
const engines = {
  a: { name: "embed-a", data: join(tmp, "a") },
  b: { name: "embed-b", data: join(tmp, "b") },
};
for (const e of Object.values(engines)) mkdirSync(e.data, { recursive: true });
// B is set up the way an embedding app would do it without passing an environment: its data root's settings file
writeFileSync(join(engines.b.data, "daemon-settings.json"), JSON.stringify({ schema: 1, env: { WWT_DISPLAY: "0", WWT_TOGGLE_SHORTCUT: "Ctrl+Shift+U", WWT_UPDATES: "0" } }));
const clean = (env) => {
  const out = { ...env };
  for (const k of Object.keys(out)) if (/^(WWT|BTWIN)_/.test(k)) delete out[k];
  return out;
};
const envOf = (e) => ({ ...clean(process.env), WWT_DATA_ROOT: e.data, BTWIN_DATA_ROOT: e.data, WWT_CHROME_IDLE_MS: "0", BTWIN_INSTALL_ROOT: join(e.data, "install"), WWT_INSTALL_ROOT: join(e.data, "install"), BTWIN_UPDATE_SOURCE: join(e.data, "no-such-source") });
const platformOf = (e) => ({ ...currentPlatform(), env: envOf(e) });

function startDaemon(e, name = e.name) {
  const logs = [];
  const child = spawn(process.execPath, [join(root, "packages/daemon/dist/main.js"), `--server-name=${name}`], { env: envOf(e), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  child.stdout.on("data", (c) => logs.push(String(c)));
  child.stderr.on("data", (c) => logs.push(String(c)));
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));
  return { child, logs, exited };
}

async function connect(e) {
  for (let i = 0; i < 100; i++) {
    try {
      return await HostApiClient.connect({ serverName: e.name, platform: platformOf(e), launch: false, timeoutMs: 1000 });
    } catch {
      await sleep(150);
    }
  }
  throw new Error(`engine ${e.name} did not answer`);
}

async function chromeCommands(extDir, profile, { afresh = false } = {}) {
  rmSync(join(profile, "DevToolsActivePort"), { force: true }); // a profile used before: never its old port
  const chrome = spawn(await findChromeExecutable(), ["--headless=new", "--remote-debugging-port=0", "--enable-unsafe-extension-debugging", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
  try {
    let port;
    for (let i = 0; i < 100 && !port; i++) {
      await sleep(100);
      try {
        port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
      } catch {}
    }
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = new WebSocket(v.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let id = 0;
    const w = new Map();
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id) w.get(d.id)?.(d);
    };
    const call = (method, params = {}, sessionId) => new Promise((r, j) => { const n = ++id; w.set(n, (d) => (d.error ? j(new Error(d.error.message)) : r(d.result))); ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) })); });
    let loaded = await call("Extensions.loadUnpacked", { path: extDir });
    if (afresh) {
      // what the daemon does when the profile kept another key (CdpExtensionBridge.ensureShortcut): out, then in again
      await call("Extensions.uninstall", { id: loaded.id });
      await sleep(300);
      loaded = await call("Extensions.loadUnpacked", { path: extDir });
    }
    let sw;
    for (let i = 0; i < 30 && !sw; i++) {
      await sleep(100);
      sw = (await call("Target.getTargets")).targetInfos.find((t) => t.type === "service_worker" && t.url.includes(loaded.id));
    }
    const { sessionId } = await call("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
    const r = await call("Runtime.evaluate", { expression: "chrome.commands.getAll().then((a) => a.find((c) => c.name === 'wwt-toggle-control'))", awaitPromise: true, returnByValue: true }, sessionId);
    ws.close();
    return r.result.value;
  } finally {
    chrome.kill();
    await sleep(600);
  }
}

const started = [];
try {
  const A = startDaemon(engines.a);
  const B = startDaemon(engines.b);
  started.push(A, B);
  const ca = await connect(engines.a);
  const cb = await connect(engines.b);
  check(true, "both engines answer on their own server name");
  const pa = platformOf(engines.a);
  const pb = platformOf(engines.b);
  const paths = {
    a: { socket: socketPath(pa, engines.a.name), token: tokenFile(pa, engines.a.name), profiles: profilesDir(pa) },
    b: { socket: socketPath(pb, engines.b.name), token: tokenFile(pb, engines.b.name), profiles: profilesDir(pb) },
  };
  check(paths.a.socket !== paths.b.socket && paths.a.token !== paths.b.token && paths.a.profiles !== paths.b.profiles, "sockets, tokens and profile folders differ", paths);
  const under = (p, d) => !relative(d, p).startsWith("..");
  check(under(paths.a.token, engines.a.data) && under(paths.b.token, engines.b.data) && under(paths.a.profiles, engines.a.data) && under(paths.b.profiles, engines.b.data), "each engine's token and profiles are under its own data root", paths);
  check(readFileSync(paths.a.token, "utf8").trim() !== readFileSync(paths.b.token, "utf8").trim(), "the tokens differ");

  const polla = await ca.call("bar.poll", {});
  const pollb = await cb.call("bar.poll", {});
  check(!("display" in polla), "engine A: bar.poll as before (no display key)", Object.keys(polla));
  check(pollb.display === false, "engine B: bar.poll says display: false", Object.keys(pollb));
  const la = (await ca.call("spaces.list", {})).spaces.length;
  const lb = (await cb.call("spaces.list", {})).spaces.length;
  check(la === 0 && lb === 0, "no task space and no Chrome in either engine (nothing opened)", { la, lb });
  ca.close?.();
  cb.close?.();

  const copyA = join(engines.a.data, "extension-shortcut");
  const copyB = join(engines.b.data, "extension-shortcut");
  check(!existsSync(copyA), "engine A loads the extension from its own folder (no copy)");
  const mb = existsSync(join(copyB, "manifest.json")) && JSON.parse(readFileSync(join(copyB, "manifest.json"), "utf8"));
  check(mb && mb.commands["wwt-toggle-control"].suggested_key?.default === "Ctrl+Shift+U", "engine B's extension copy (under B's data root) has Ctrl+Shift+U", mb?.commands);
  const logB = B.logs.join("");
  check(/display is off/.test(logB) && /shortcut: Ctrl\+Shift\+U/.test(logB), "engine B says in its log what is off and the key", logB.slice(-600));

  // a third daemon with A's name and data root: refused, A goes on
  const C = startDaemon(engines.a);
  const codeC = await Promise.race([C.exited, sleep(15_000).then(() => "running")]);
  if (codeC === "running") C.child.kill();
  check(codeC !== "running", "a second daemon on A's name and data root does not start", { codeC, log: C.logs.join("").slice(-400) });
  const ca2 = await connect(engines.a);
  check(Array.isArray((await ca2.call("spaces.list", {})).spaces), "engine A still answers afterwards");
  ca2.close?.();

  // updates: B's data root says off; A's goes on to its (missing) source as before
  const upg = (e) => new Promise((r) => {
    const c = spawn(process.execPath, [CLI_BIN, "upgrade", "--check"], { env: envOf(e), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("close", (code) => r({ code, out }));
  });
  const ub = await upg(engines.b);
  check(ub.code === 0 && /Updates are off \(daemon-settings\.json\)/.test(ub.out), "engine B: btwin upgrade --check installs nothing (updates off)", ub);
  const ua = await upg(engines.a);
  check(!/Updates are off/.test(ua.out), "engine A: btwin upgrade is not turned off", ua);

  // the shortcut in a real (headless) Chrome: B's copy, an existing profile that had the default key, and off
  await withRealBrowserLock({ path: realBrowserLockPath(defaultDataRoot(process.env)), owner: "embed two engines (headless)", timeoutMs: 30 * 60_000 }, async () => {
    const { extensionDir } = await imp("packages/extension/dist/index.js");
    const { extensionFolder } = await imp("packages/daemon/dist/ui/extension-copy.js");
    const prof = join(tmp, "chrome-profile");
    const before = await chromeCommands(extensionDir(), prof);
    check(/Y$/.test(before?.shortcut ?? ""), "default extension: the key is …Y", before);
    const after = await chromeCommands(copyB, prof);
    // found here (macOS): Chrome keeps a profile's key when only the manifest's suggested key changed …
    check(/Y$/.test(after?.shortcut ?? ""), "the same profile with engine B's copy, loaded plainly: Chrome keeps …Y (why the daemon reinstalls)", after);
    // … and takes the manifest's key on a fresh install, which the daemon then does once
    const fresh = await chromeCommands(copyB, prof, { afresh: true });
    check(/U$/.test(fresh?.shortcut ?? ""), "the same profile, extension installed afresh: the key is …U", fresh);
    const off = await chromeCommands(extensionFolder(extensionDir(), "off", join(tmp, "copy-off")), join(tmp, "chrome-profile-2"));
    check(off && off.shortcut === "", "off: the command is there without a key", off);
  });
} catch (e) {
  check(false, "run", String(e?.stack ?? e));
} finally {
  for (const e of Object.values(engines)) await shutdownDaemon(e.name, envOf(e)).catch(() => false);
  for (const s of started) if (s.child.exitCode === null) s.child.kill();
  await sleep(500);
  rmSync(tmp, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} passed`);
if (OUT) writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), platform: process.platform, results }, null, 2));
process.exit(failed.length ? 1 : 0);
