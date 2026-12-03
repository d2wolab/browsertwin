// One-line install pieces (SHA256SUMS, file-name check, installer options, upgrade download path).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { checkFileNames } from "../check-files.mjs";
import { writeBundleManifest } from "../manifest.mjs";
import { macSignIdentity } from "../sign-mac.mjs";
import { winSignConfig } from "../sign-win.mjs";

const root = join(import.meta.dirname, "..", "..", "..");
const { install } = await import(pathToFileURL(join(root, "packaging", "installer", "install.mjs")).href);
const { runUpgrade, parseSha256Sums, pickSumsEntry, checkDownloadUrl } = await import(pathToFileURL(join(root, "packages", "cli", "dist", "upgrade.js")).href);
const win = process.platform === "win32";
const H = (c) => c.repeat(64);

test("SHA256SUMS merge keeps one archive per platform/arch and replaces scripts", async () => {
  // package.mjs runs its build only when executed directly; importing it gives the helper
  const { mergeSha256Sums } = await import(pathToFileURL(join(root, "scripts", "release", "package.mjs")).href);
  let text = mergeSha256Sums("", [{ name: "wwt-lite-0.1.0-mac-arm64.tar.gz", sha256: H("a") }, { name: "install.sh", sha256: H("b") }]);
  text = mergeSha256Sums(text, [{ name: "wwt-lite-0.1.0-win-x64.zip", sha256: H("c") }]);
  text = mergeSha256Sums(text, [{ name: "wwt-lite-0.2.0-mac-arm64.tar.gz", sha256: H("d") }, { name: "install.sh", sha256: H("e") }]);
  assert.deepEqual(text.trim().split("\n"), [`${H("e")}  install.sh`, `${H("c")}  wwt-lite-0.1.0-win-x64.zip`, `${H("d")}  wwt-lite-0.2.0-mac-arm64.tar.gz`]);
  const entries = parseSha256Sums(text);
  assert.equal(pickSumsEntry(entries, "darwin", "arm64").version, "0.2.0");
  assert.equal(pickSumsEntry(entries, "win32", "x64").sha256, H("c"));
  assert.equal(pickSumsEntry(entries, "darwin", "x64"), undefined);
});

test("download URLs: https, or http only to loopback", () => {
  assert.equal(checkDownloadUrl("https://example.com/x").protocol, "https:");
  assert.equal(checkDownloadUrl("http://127.0.0.1:8080/x").hostname, "127.0.0.1");
  assert.throws(() => checkDownloadUrl("http://example.com/x"), /https/);
  assert.throws(() => checkDownloadUrl("file:///etc/passwd"), /https/);
});

test("bundle file-name check refuses vendored folders and older-product names; our own modules pass", () => {
  // A made-up older product: the real names live only in the private allow-list.
  const names = { word: "acme", product: "acme-browser", company: ["Acme Corp"] };
  const files = [
    "lib/node_modules/@wwt/daemon/dist/sdk-host/host.js",
    "lib/node_modules/@wwt/protocol/dist/sdk-host.js",
    "lib/node_modules/@wwt/worker/dist/sdk-proxy.js",
    "sdk/btwin/core.md",
    "vendor/anything/x.js",
    "sdk/acme-browser/SKILL.md",
    "lib/acmeish.js",
    "wwt-browser",
  ];
  assert.deepEqual(checkFileNames(files, names).violations, ["vendor/anything/x.js", "sdk/acme-browser/SKILL.md", "lib/acmeish.js"]);
  assert.deepEqual(checkFileNames(files, null).violations, ["vendor/anything/x.js"], "without the private allow-list only vendored folders are refused");
});

test("signing identities come from the environment and must be hashes", () => {
  assert.equal(macSignIdentity({}), undefined);
  assert.equal(macSignIdentity({ WWT_MAC_APP_CERT: "0123456789abcdef0123456789abcdef01234567" }), "0123456789ABCDEF0123456789ABCDEF01234567");
  assert.throws(() => macSignIdentity({ WWT_MAC_APP_CERT: "Developer ID Application: Someone" }), /SHA-1/);
  assert.equal(winSignConfig({}), undefined, "Windows signing is off by default");
});

async function bundle(base, version, { menubar = true } = {}) {
  const dir = join(base, `btwin-${version}-${win ? "win" : "mac"}-${process.arch}`);
  mkdirSync(join(dir, "skills", "btwin"), { recursive: true });
  mkdirSync(join(dir, "install"), { recursive: true });
  mkdirSync(join(dir, "node"), { recursive: true });
  writeFileSync(join(dir, "skills", "btwin", "SKILL.md"), "skill\n");
  writeFileSync(join(dir, win ? "btwin.exe" : "btwin"), "cli");
  writeFileSync(join(dir, "node", win ? "node.exe" : "node"), "stub");
  for (const f of ["install.mjs", "tree.mjs"]) writeFileSync(join(dir, "install", f), readFileSync(join(root, "packaging", "installer", f)));
  if (menubar) {
    mkdirSync(join(dir, "menubar", "BrowserTwin.app", "Contents"), { recursive: true });
    writeFileSync(join(dir, "menubar", "BrowserTwin.app", "Contents", "Info.plist"), "<plist/>");
  }
  await writeBundleManifest(dir, { version, platform: process.platform, arch: process.arch });
  return dir;
}

test("installer: --menubar no skips and removes the app; choice and updateBase survive a re-install", async () => {
  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-test-"));
  try {
    const b = await bundle(base, "1.0.0");
    const o = { bundleDir: b, installRoot: join(base, "inst", "BrowserTwin"), dataRoot: join(base, "data", "BrowserTwin"), home: join(base, "home"), setup: "no", skillTargets: "none", log: () => {} };
    mkdirSync(o.home, { recursive: true });
    const app = join(o.home, "Applications", "BrowserTwin.app");
    let st = await install({ ...o, updateBase: "https://example.com/rel" });
    assert.equal(st.menubar, "yes");
    assert.equal(st.updateBase, "https://example.com/rel");
    if (process.platform === "darwin") assert.ok(lstatSync(app).isSymbolicLink());
    st = await install({ ...o, menubar: "no" });
    assert.equal(st.menubar, "no");
    assert.equal(st.updateBase, "https://example.com/rel", "kept from the previous install");
    // the old releases repository (0.1.0-beta.7 / beta.8 one-line installs) is forgotten, given or kept
    writeFileSync(join(o.installRoot, "install.json"), JSON.stringify({ ...st, updateBase: "https://github.com/d2wolab/wwt-lite-releases/releases/latest/download" }));
    assert.equal((await install({ ...o, menubar: "no" })).updateBase, null, "an old official location recorded before");
    assert.equal((await install({ ...o, menubar: "no", updateBase: "https://github.com/d2wolab/wwt-lite-releases/releases/latest/download/" })).updateBase, null, "an old official location given");
    st = await install({ ...o, menubar: "no", updateBase: "https://example.com/rel" });
    assert.equal(lstatSync(app, { throwIfNoEntry: false }), undefined, "app link removed");
    assert.equal(existsSync(join(o.installRoot, "1.0.0", "menubar")), false, "menubar folder not copied");
    st = await install(o);
    assert.equal(st.menubar, "no", "opt-out kept on a plain re-install");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("upgrade downloads from a BASE, checks the SHA256SUMS signature and checksum; offline folder and file:// too", { skip: win && "tar.gz fixture" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-up-"));
  const relDir = join(base, "release");
  mkdirSync(relDir);
  const b = await bundle(join(base, "src"), "2.0.0", { menubar: false });
  const name = `btwin-2.0.0-mac-${process.arch}.tar.gz`;
  assert.equal(spawnSync("tar", ["-czf", join(relDir, name), "-C", join(base, "src"), `btwin-2.0.0-mac-${process.arch}`]).status, 0);
  const sha = createHash("sha256").update(readFileSync(join(relDir, name))).digest("hex");
  let sums = `${sha}  ${name}\n`;
  // a throwaway test key (never a release key); the signature follows `sums` unless `sig` is set
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  const pub = publicKey.export({ format: "pem", type: "spki" }).toString();
  const other = generateKeyPairSync("rsa", { modulusLength: 3072 }).publicKey.export({ format: "pem", type: "spki" }).toString();
  let sig;
  const signed = () => sig ?? createSign("sha256").update(sums).sign(privateKey);
  const server = createServer((req, res) => {
    const n = req.url.split("/").pop();
    if (n === "SHA256SUMS") return res.end(sums);
    if (n === "SHA256SUMS.sig") return sig === null ? res.writeHead(404).end() : res.end(signed());
    if (n === name) return res.end(readFileSync(join(relDir, name)));
    res.writeHead(404).end();
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${server.address().port}/rel`;
  const installRoot = join(base, "inst", "BrowserTwin");
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(join(installRoot, "install.json"), JSON.stringify({ version: "1.0.0", updateBase: url }));
  const out = { stdout: "", stderr: "" };
  const io = { stdout: (t) => (out.stdout += t), stderr: (t) => (out.stderr += t) };
  const platform = { platform: "darwin", env: { PATH: process.env.PATH }, homedir: base, username: "t" };
  let ran = null;
  const runInstaller = (_bin, args) => ((ran = args), { status: 0, output: "" });
  const restartDaemon = async () => "no daemon";
  const checkMacSignature = () => "code signature not checked (test bundle)";
  const opts = { platform, installRoot, runInstaller, restartDaemon, releaseKeys: [pub], checkMacSignature };
  try {
    if (process.platform !== "darwin") return;
    // no signature, a signature by another key, a signature over other content: refused, nothing runs
    sig = null;
    assert.equal(await runUpgrade([], io, opts), 1);
    assert.match(out.stderr, /not signed/);
    sig = undefined;
    assert.equal(await runUpgrade([], io, { ...opts, releaseKeys: [other] }), 1);
    assert.match(out.stderr, /does not verify with a BrowserTwin release key/);
    sig = createSign("sha256").update(`${"1".repeat(64)}  ${name}\n`).sign(privateKey);
    assert.equal(await runUpgrade([], io, opts), 1);
    assert.match(out.stderr, /does not verify/);
    // no pinned key yet (before the first signed release): said plainly, signed or not
    assert.equal(await runUpgrade([], io, { ...opts, releaseKeys: [] }), 1);
    assert.match(out.stderr, /has no release signing key yet, so it cannot check any download/);
    sig = null;
    out.stderr = "";
    assert.equal(await runUpgrade([], io, { ...opts, releaseKeys: [] }), 1);
    assert.match(out.stderr, /has no release signing key yet/);
    sig = undefined;
    assert.equal(ran, null);
    // signed, but the archive does not match: nothing runs
    sums = `${"0".repeat(64)}  ${name}\n`;
    assert.equal(await runUpgrade([], io, opts), 1);
    assert.match(out.stderr, /checksum mismatch/);
    assert.equal(ran, null);
    // good: source comes from install.json updateBase
    sums = `${sha}  ${name}\n`;
    out.stdout = "";
    assert.equal(await runUpgrade([], io, opts), 0, out.stderr);
    assert.match(out.stdout, /signature ok \(key [0-9a-f]{16}\)/);
    assert.match(out.stdout, /Installed 2\.0\.0/);
    assert.ok(ran.includes("--bundle-dir"));
    // offline: the same files in a folder, or as file://; a changed archive there is refused too
    writeFileSync(join(relDir, "SHA256SUMS"), sums);
    writeFileSync(join(relDir, "SHA256SUMS.sig"), signed());
    for (const from of [relDir, pathToFileURL(relDir).href]) {
      ran = null;
      out.stdout = "";
      assert.equal(await runUpgrade(["--from", from, "--force"], io, opts), 0, out.stderr);
      assert.match(out.stdout, /signature ok/);
      assert.ok(ran, from);
    }
    writeFileSync(join(relDir, "SHA256SUMS.sig"), Buffer.from("not a signature"));
    ran = null;
    assert.equal(await runUpgrade(["--from", relDir, "--force"], io, opts), 1);
    assert.equal(ran, null);
    // unsigned development sources (latest.json, a bundle folder) only with BTWIN_ALLOW_UNSIGNED
    assert.equal(await runUpgrade(["--from", b.dir ?? join(base, "src", `btwin-2.0.0-mac-${process.arch}`), "--force"], io, opts), 1);
    assert.match(out.stderr, /not a release folder/);
    // up to date
    writeFileSync(join(installRoot, "install.json"), JSON.stringify({ version: "2.0.0", updateBase: url }));
    out.stdout = "";
    assert.equal(await runUpgrade([], io, opts), 0);
    assert.match(out.stdout, /Already up to date/);
    // non-loopback http refused, also when the host is hidden behind user info
    for (const bad of ["http://example.com/rel", "http://localhost:x@evil.example/rel"]) {
      assert.equal(await runUpgrade(["--from", bad, "--force"], io, opts), 1, bad);
      assert.match(out.stderr, /must be https/);
    }
    void b;
  } finally {
    server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("fixed asset names are picked; versioned names still work", async () => {
  const e = parseSha256Sums(`${H("a")}  wwt-lite-mac-arm64.tar.gz\n${H("b")}  wwt-lite-win-x64.zip\n${H("c")}  VERSION\n`);
  assert.deepEqual(pickSumsEntry(e, "darwin", "arm64"), { name: "wwt-lite-mac-arm64.tar.gz", sha256: H("a") });
  assert.equal(pickSumsEntry(e, "win32", "x64").name, "wwt-lite-win-x64.zip");
  assert.equal(pickSumsEntry(parseSha256Sums(`${H("d")}  wwt-lite-1.2.3-mac-x64.tar.gz\n`), "darwin", "x64").version, "1.2.3");
  // BrowserTwin names first; the 0.1.0-beta.1 copy of the same build is not "more than one build"
  const both = parseSha256Sums(`${H("a")}  btwin-mac-arm64.tar.gz\n${H("a")}  wwt-lite-mac-arm64.tar.gz\n${H("c")}  VERSION\n`);
  assert.equal(pickSumsEntry(both, "darwin", "arm64").name, "btwin-mac-arm64.tar.gz");
  assert.equal(pickSumsEntry(parseSha256Sums(`${H("d")}  btwin-1.2.3-win-x64.zip\n`), "win32", "x64").version, "1.2.3");
  // package.mjs lists the archive under both names in one call; both stay
  const { mergeSha256Sums } = await import(pathToFileURL(join(root, "scripts", "release", "package.mjs")).href);
  const merged = mergeSha256Sums(`${H("z")}  btwin-0.0.1-mac-arm64.tar.gz\n`, [{ name: "btwin-mac-arm64.tar.gz", sha256: H("a") }, { name: "wwt-lite-mac-arm64.tar.gz", sha256: H("a") }]);
  assert.deepEqual(merged.trim().split("\n"), [`${H("a")}  btwin-mac-arm64.tar.gz`, `${H("a")}  wwt-lite-mac-arm64.tar.gz`]);
});

test("installer: --no-skills removes our skill folder and is kept on re-install", async () => {
  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-skill-"));
  try {
    const b = await bundle(base, "1.0.0", { menubar: false });
    const o = { bundleDir: b, installRoot: join(base, "inst", "BrowserTwin"), dataRoot: join(base, "data", "BrowserTwin"), home: join(base, "home"), setup: "no", log: () => {} };
    mkdirSync(join(o.home, ".claude"), { recursive: true });
    let st = await install(o);
    assert.equal(st.skillTargets, "auto");
    assert.deepEqual(st.skillDirs.length, 2, "agents always, claude because ~/.claude exists");
    st = await install({ ...o, skillTargets: "none" });
    assert.equal(existsSync(join(o.home, ".agents", "skills", "btwin")), false);
    assert.equal(existsSync(join(o.home, ".claude", "skills", "btwin")), false);
    st = await install(o);
    assert.equal(st.skillTargets, "none");
    assert.deepEqual(st.skillDirs, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// Windows only: the install code takes Windows paths (junctions, \\?\ long paths) when platform is win32.
test("installer (Windows): Start menu shortcut for the tray app, removed on uninstall", { skip: !win && "runs on Windows" }, async () => {
  const { uninstall, memoryPathAdapter } = await import(pathToFileURL(join(root, "packaging", "installer", "install.mjs")).href);
  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-lnk-"));
  try {
    const b = await bundle(base, "1.0.0", { menubar: false });
    mkdirSync(join(b, "menubar"), { recursive: true });
    writeFileSync(join(b, "menubar", "wwt-lite-menubar.exe"), "exe");
    await writeBundleManifest(b, { version: "1.0.0", platform: process.platform, arch: process.arch });
    const made = [];
    const createShortcut = (lnk, t) => {
      mkdirSync(join(lnk, ".."), { recursive: true });
      writeFileSync(lnk, "lnk");
      made.push([lnk, t]);
    };
    const o = { platform: "win32", bundleDir: b, installRoot: join(base, "inst", "BrowserTwin"), dataRoot: join(base, "data", "BrowserTwin"), home: join(base, "home"), setup: "no", skillTargets: "none", pathMode: "user", pathAdapter: memoryPathAdapter(), createShortcut, log: () => {}, listProcesses: () => [], listProfileProcesses: () => [], allowSelf: true };
    const st = await install(o);
    const lnk = join(o.home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "BrowserTwin.lnk");
    assert.equal(st.startMenuLink, lnk);
    assert.ok(made[0][1].endsWith(join("current", "menubar", "wwt-lite-menubar.exe")));
    await install({ ...o, menubar: "no" });
    assert.equal(existsSync(lnk), false, "--no-menubar removes the shortcut");
    await install({ ...o, menubar: "yes" });
    const r = await uninstall(o);
    assert.ok(r.removed.includes(lnk));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("installer (macOS): --restart-menubar starts a tray app that ran before again on the new version, never one that was not running, and leaves the one that ran the update to restart itself", { skip: process.platform !== "darwin" && "runs on macOS" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-restart-"));
  try {
    const b1 = await bundle(join(base, "v1"), "1.0.0");
    const b2 = await bundle(join(base, "v2"), "2.0.0");
    const installRoot = join(base, "inst", "BrowserTwin");
    const opened = [];
    const killed = [];
    const logs = [];
    let tree = [];
    const o = {
      installRoot, dataRoot: join(base, "data", "BrowserTwin"), home: join(base, "home"), setup: "no", skillTargets: "none", log: (m) => logs.push(m), sleep: async () => {},
      listProcessTree: () => tree, isAlive: (pid) => tree.some((p) => p.pid === pid), killProcess: (pid) => { killed.push(pid); tree = tree.filter((p) => p.pid !== pid); },
      openApp: (app) => (opened.push(app), { status: 0 }), selfPid: 900, restartMenubar: true,
    };
    mkdirSync(o.home, { recursive: true });
    await install({ ...o, bundleDir: b1 });
    assert.deepEqual(opened, [], "not running before: not started");
    assert.ok(logs.includes("tray app: was not running; not started"));
    // not running, but it opens at login (the user wants it): started on the new version. A login
    // item of another copy, or none, leaves a closed tray app closed (above).
    const agents = join(o.home, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "com.d2wolab.browsertwin.menubar.plist"), "<plist/>");
    await install({ ...o, bundleDir: b1, restartMenubar: true });
    assert.deepEqual(opened, [join(installRoot, "current", "menubar", "BrowserTwin.app")], "opens at login: started");
    assert.ok(logs.some((m) => m.startsWith("tray app: was not running; started the new version because it opens at login")));
    // with the flag off (the installer's own tests), never
    await install({ ...o, bundleDir: b1, restartMenubar: false });
    assert.equal(opened.length, 1);
    rmSync(join(agents, "com.d2wolab.browsertwin.menubar.plist"));
    opened.length = 0;
    // the 1.0.0 tray app runs (here from a replaced folder, as an older one did from a `<version>.old-<pid>` folder); the
    // daemon too: only the tray app is asked to quit
    const exe = (dir) => join(installRoot, dir, "menubar", "BrowserTwin.app", "Contents", "MacOS", "wwt-lite-menubar");
    tree = [{ pid: 500, ppid: 1, exe: exe("1.0.0.old-77") }, { pid: 501, ppid: 1, exe: join(installRoot, "1.0.0", "node", "node") }, { pid: 900, ppid: 1, exe: "/x/node" }];
    await install({ ...o, bundleDir: b2 });
    assert.deepEqual(killed, [500]);
    assert.deepEqual(opened, [join(installRoot, "current", "menubar", "BrowserTwin.app")]);
    assert.ok(tree.some((p) => p.pid === 501), "the daemon was left alone");
    // the tray app ran this update (it is a parent of the installer): left alone, it restarts itself
    tree = [{ pid: 600, ppid: 1, exe: exe("2.0.0") }, { pid: 700, ppid: 600, exe: "/x/btwin" }, { pid: 900, ppid: 700, exe: "/x/node" }];
    await install({ ...o, bundleDir: b2 });
    assert.deepEqual(killed, [500]);
    assert.equal(opened.length, 1);
    assert.ok(logs.some((m) => m.includes("restarts on the new version itself")));
    // without the flag: nothing (the installer's own tests and verify-install never touch a running app)
    tree = [{ pid: 610, ppid: 1, exe: exe("2.0.0") }];
    await install({ ...o, bundleDir: b2, restartMenubar: false });
    assert.deepEqual(killed, [500]);
    // an old one that does not quit: the new one is not opened next to it
    const stubborn = { ...o, killProcess: (pid) => killed.push(pid) };
    await install({ ...stubborn, bundleDir: b2 });
    assert.equal(opened.length, 1);
    assert.ok(logs.some((m) => m.includes("did not quit")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("installer (Windows): --start-menubar starts the tray app last, stops the one already running, and does nothing without the tray app", { skip: !win && "runs on Windows" }, async () => {
  const { memoryPathAdapter } = await import(pathToFileURL(join(root, "packaging", "installer", "install.mjs")).href);
  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-tray-"));
  try {
    const b = await bundle(base, "1.0.0", { menubar: false });
    mkdirSync(join(b, "menubar"), { recursive: true });
    writeFileSync(join(b, "menubar", "wwt-lite-menubar.exe"), "exe");
    await writeBundleManifest(b, { version: "1.0.0", platform: process.platform, arch: process.arch });
    const started = [];
    const killed = [];
    const logs = [];
    let running = [];
    const installRoot = join(base, "inst", "BrowserTwin");
    const o = {
      platform: "win32", bundleDir: b, installRoot, dataRoot: join(base, "data", "BrowserTwin"), home: join(base, "home"), setup: "no", skillTargets: "none",
      pathMode: "user", pathAdapter: memoryPathAdapter(), createShortcut: () => {}, log: (m) => logs.push(m), listProfileProcesses: () => [], allowSelf: true, sleep: async () => {},
      listProcesses: () => running, killProcess: (pid) => { killed.push(pid); running = running.filter((p) => p.pid !== pid); }, startProcess: (file) => started.push(file),
    };
    const tray = join(installRoot, "current", "menubar", "wwt-lite-menubar.exe");
    // without the flag nothing is started (the installer's own tests and verify-install never open a window)
    await install(o);
    assert.deepEqual(started, []);
    // with it: started once, after the install
    await install({ ...o, startMenubar: true });
    assert.deepEqual(started, [tray]);
    assert.ok(logs.at(-1).startsWith("tray app: started "), logs.at(-1));
    // the same version again while the tray app and the daemon run from it: both are stopped before the
    // version folder is replaced (it cannot be renamed while they hold it), then the tray app starts again
    running = [{ pid: 4242, exe: join(installRoot, "1.0.0", "menubar", "wwt-lite-menubar.exe") }, { pid: 4343, exe: join(installRoot, "1.0.0", "wwt-browserd.exe") }];
    await install({ ...o, startMenubar: true });
    assert.deepEqual(killed, [4242, 4343]);
    assert.ok(logs.some((m) => m.includes("before replacing the version folder")));
    assert.equal(started.length, 2);
    // --menubar no: not started
    await install({ ...o, startMenubar: true, menubar: "no" });
    assert.equal(started.length, 2);

  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
test("installer (Windows): the same version is refused before anything is stopped when a program that started the install runs from its folder", async () => {
  const { parentsInside } = await import(pathToFileURL(join(root, "packaging", "installer", "install.mjs")).href);
  const v = "C:\\Users\\u\\AppData\\Local\\Programs\\BrowserTwin\\0.1.0-beta.5";
  // the installed btwin.exe ran `upgrade --force`; the installer runs with the bundle's Node from a temp folder
  const tree = [
    { pid: 10, ppid: 1, exe: "C:\\Windows\\explorer.exe" },
    { pid: 20, ppid: 10, exe: `${v}\\btwin.exe` },
    { pid: 30, ppid: 20, exe: "C:\\Users\\u\\AppData\\Local\\Temp\\wwt-upgrade-x\\node\\node.exe" },
    { pid: 40, ppid: 1, exe: `${v}\\menubar\\wwt-lite-menubar.exe` },
  ];
  const o = { platform: "win32", selfPid: 30, listProcessTree: () => tree };
  assert.deepEqual(parentsInside(o, v).map((p) => p.pid), [20], "the CLI that started it, not the tray app (not a parent)");
  assert.deepEqual(parentsInside(o, v.toUpperCase()).map((p) => p.pid), [20], "paths compare without case");
  assert.deepEqual(parentsInside(o, `${v}.1`), [], "another folder");
  // started from elsewhere (the repo's CLI, install.ps1): nothing holds it
  assert.deepEqual(parentsInside({ ...o, listProcessTree: () => tree.map((p) => (p.pid === 20 ? { ...p, exe: "C:\\src\\node.exe" } : p)) }, v), []);
  // a parent loop or an empty list does not hang
  assert.deepEqual(parentsInside({ ...o, listProcessTree: () => [{ pid: 30, ppid: 31, exe: "x" }, { pid: 31, ppid: 30, exe: `${v}\\btwin.exe` }] }, v).map((p) => p.pid), [31]);
  assert.deepEqual(parentsInside({ ...o, listProcessTree: () => [] }, v), []);
  // Windows reports the installed CLI through the `current` junction (the parent process was once missed)
  const instRoot = "C:\\Users\\u\\AppData\\Local\\Programs\\BrowserTwin";
  const viaCurrent = tree.map((p) => (p.pid === 20 ? { ...p, exe: `${instRoot}\\current\\btwin.exe` } : p));
  const oc = { ...o, installRoot: instRoot, listProcessTree: () => viaCurrent };
  assert.deepEqual(parentsInside({ ...oc, currentTarget: () => v.toLowerCase() }, v).map((p) => p.pid), [20], "current points at the folder");
  assert.deepEqual(parentsInside({ ...oc, currentTarget: () => `${v}.9`.toLowerCase() }, v), [], "current points at another version");
  assert.deepEqual(parentsInside({ ...oc, currentTarget: () => null }, v), [], "no current link");
});
test("installer: beta.5 -> beta.6 is not refused as the same version, even when started from the beta.5 btwin.exe", async () => {
  const { parentsInside } = await import(pathToFileURL(join(root, "packaging", "installer", "install.mjs")).href);
  // the refusal looks only at the folder being replaced: a new pre-release install puts a new folder next to the old one
  const instRoot = "C:\\Users\\u\\AppData\\Local\\Programs\\BrowserTwin";
  const b5 = `${instRoot}\\0.1.0-beta.5`;
  const b6 = `${instRoot}\\0.1.0-beta.6`;
  const tree = [
    { pid: 20, ppid: 1, exe: `${instRoot}\\current\\btwin.exe` },
    { pid: 30, ppid: 20, exe: "C:\\Users\\u\\AppData\\Local\\Temp\\wwt-upgrade-x\\node\\node.exe" },
  ];
  const o = { platform: "win32", selfPid: 30, installRoot: instRoot, listProcessTree: () => tree, currentTarget: () => b5.toLowerCase() };
  assert.deepEqual(parentsInside(o, b6), [], "beta.6 folder: nothing runs from it");
  assert.deepEqual(parentsInside(o, b5).map((p) => p.pid), [20], "beta.5 again over itself: still refused");
});

test("installer (macOS): beta.5 -> beta.6 restarts a beta.5 tray app on beta.6", { skip: process.platform !== "darwin" && "runs on macOS" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-b6-"));
  try {
    const b5 = await bundle(join(base, "v5"), "0.1.0-beta.5");
    const b6 = await bundle(join(base, "v6"), "0.1.0-beta.6");
    const installRoot = join(base, "inst", "BrowserTwin");
    const opened = [];
    const killed = [];
    let tree = [];
    const o = {
      installRoot, dataRoot: join(base, "data", "BrowserTwin"), home: join(base, "home"), setup: "no", skillTargets: "none", log: () => {}, sleep: async () => {},
      listProcessTree: () => tree, isAlive: (pid) => tree.some((p) => p.pid === pid), killProcess: (pid) => { killed.push(pid); tree = tree.filter((p) => p.pid !== pid); },
      openApp: (app) => (opened.push(app), { status: 0 }), selfPid: 900, restartMenubar: true,
    };
    mkdirSync(o.home, { recursive: true });
    await install({ ...o, bundleDir: b5 });
    const exe = join(installRoot, "0.1.0-beta.5", "menubar", "BrowserTwin.app", "Contents", "MacOS", "wwt-lite-menubar");
    tree = [{ pid: 500, ppid: 1, exe }, { pid: 900, ppid: 1, exe: "/x/node" }];
    await install({ ...o, bundleDir: b6 });
    assert.deepEqual(killed, [500]);
    assert.deepEqual(opened, [join(installRoot, "current", "menubar", "BrowserTwin.app")]);
    assert.ok(existsSync(join(installRoot, "0.1.0-beta.5")) && existsSync(join(installRoot, "0.1.0-beta.6")));
    assert.equal(readlinkSync(join(installRoot, "current")).replace(/[\\/]$/, "").endsWith("0.1.0-beta.6"), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("installer: whatever step fails while a version folder is replaced, `current` and the CLI stay usable", async () => {
  const { memoryPathAdapter } = await import(pathToFileURL(join(root, "packaging", "installer", "install.mjs")).href);
  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-steps-"));
  try {
    const b1 = await bundle(join(base, "v1"), "1.0.0");
    const b2 = await bundle(join(base, "v2"), "2.0.0");
    const installRoot = join(base, "inst", "BrowserTwin");
    const logs = [];
    const o = {
      installRoot, dataRoot: join(base, "data", "BrowserTwin"), home: join(base, "home"), setup: "no", skillTargets: "none", log: (m) => logs.push(m), sleep: async () => {},
      listProcesses: () => [], listProcessTree: () => [], listProfileProcesses: () => [],
      ...(win ? { pathMode: "user", pathAdapter: memoryPathAdapter(), createShortcut: () => {}, allowSelf: true } : {}),
    };
    mkdirSync(o.home, { recursive: true });
    const cli = join(installRoot, "current", win ? "btwin.exe" : "btwin");
    const usable = (version) => {
      assert.equal(readFileSync(cli, "utf8"), "cli", "the CLI is reachable through current");
      assert.equal(JSON.parse(readFileSync(join(installRoot, "current", "wwt-bundle.json"), "utf8")).version, version);
    };
    const eperm = (what) => Object.assign(new Error(`EPERM: operation not permitted, ${what}`), { code: "EPERM" });
    await install({ ...o, bundleDir: b1 });
    usable("1.0.0");
    const v1 = join(installRoot, "1.0.0");

    // 1. the old folder cannot be renamed: nothing changes
    await assert.rejects(install({ ...o, bundleDir: b1, renameDir: (from, to) => { if (from === v1) throw eperm("rename"); renameSync(from, to); } }), /cannot replace .*Nothing was installed/s);
    usable("1.0.0");

    // 2. the new folder cannot be put in place: the old one is put back
    await assert.rejects(install({ ...o, bundleDir: b1, renameDir: (from, to) => { if (to === v1 && !from.includes(".old-")) throw eperm("rename"); renameSync(from, to); } }), /cannot put the new 1\.0\.0 in place/);
    usable("1.0.0");
    assert.deepEqual(readdirSync(installRoot).filter((n) => /\.old-|\.stage-/.test(n)), [], "nothing left over");

    // 3. the replaced folder cannot be deleted (a hard link of the running btwin.exe): the install goes
    // through with a warning, the folder is deleted at the next install
    logs.length = 0;
    await install({ ...o, bundleDir: b1, removeOld: (d) => { throw eperm(`unlink ${join(d, "wwt-browser")}`); } });
    usable("1.0.0");
    assert.ok(logs.some((m) => m.startsWith("warning: could not delete the replaced folder")), logs.join("\n"));
    assert.equal(readdirSync(installRoot).filter((n) => /\.old-\d+$/.test(n)).length, 1);
    await install({ ...o, bundleDir: b2 });
    usable("2.0.0");
    assert.deepEqual(readdirSync(installRoot).filter((n) => /\.old-\d+$/.test(n)), [], "deleted at the next install");

    // 4. a new version whose `current` link cannot be made: the previous link is put back
    const b3 = await bundle(join(base, "v3"), "3.0.0");
    let first = true;
    await assert.rejects(install({ ...o, bundleDir: b3, makeLink: (target, link, type) => { if (first) { first = false; throw eperm("symlink"); } symlinkSync(target, link, type); } }), /EPERM/);
    usable("2.0.0");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
test("installer (Windows): installing the same version again from the installed btwin.exe changes nothing, and a failed folder rename starts the stopped tray app again", { skip: !win && "runs on Windows" }, async () => {
  const { memoryPathAdapter } = await import(pathToFileURL(join(root, "packaging", "installer", "install.mjs")).href);
  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-self-"));
  try {
    const b = await bundle(base, "1.0.0", { menubar: false });
    mkdirSync(join(b, "menubar"), { recursive: true });
    writeFileSync(join(b, "menubar", "wwt-lite-menubar.exe"), "exe");
    await writeBundleManifest(b, { version: "1.0.0", platform: process.platform, arch: process.arch });
    const installRoot = join(base, "inst", "BrowserTwin");
    const v = join(installRoot, "1.0.0");
    const started = [];
    const killed = [];
    const logs = [];
    let running = [];
    const o = {
      platform: "win32", bundleDir: b, installRoot, dataRoot: join(base, "data", "BrowserTwin"), home: join(base, "home"), setup: "no", skillTargets: "none",
      pathMode: "user", pathAdapter: memoryPathAdapter(), createShortcut: () => {}, log: (m) => logs.push(m), listProfileProcesses: () => [], allowSelf: true, sleep: async () => {},
      listProcesses: () => running, killProcess: (pid) => { killed.push(pid); running = running.filter((p) => p.pid !== pid); }, startProcess: (file) => started.push(file),
      selfPid: 900, listProcessTree: () => [{ pid: 800, ppid: 1, exe: join(v, "btwin.exe") }, { pid: 900, ppid: 800, exe: "C:\\t\\node.exe" }],
    };
    await install({ ...o, listProcessTree: () => [] });
    const tray = { pid: 4242, exe: join(v, "menubar", "wwt-lite-menubar.exe") };
    running = [tray];
    await assert.rejects(install({ ...o, restartMenubar: true }), /cannot install 1\.0\.0 again over itself: btwin\.exe \(800\).*Nothing was changed/s);
    assert.deepEqual(killed, [], "nothing was stopped");
    assert.ok(existsSync(join(v, "menubar", "wwt-lite-menubar.exe")));
    // something else holds the folder: the rename fails after the tray app was stopped; it starts again, the folder stays
    running = [tray];
    const eperm = () => { throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" }); };
    await assert.rejects(install({ ...o, listProcessTree: () => [], renameDir: eperm }), /cannot replace .*\(EPERM\).*Nothing was installed/s);
    assert.deepEqual(killed, [4242]);
    assert.deepEqual(started, [tray.exe]);
    assert.ok(logs.some((m) => m.includes("the install did not go through")));
    assert.ok(existsSync(join(v, "menubar", "wwt-lite-menubar.exe")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
test("installer (Windows): the login item is moved only when it belongs to this install", async () => {
  const { refreshLoginItem } = await import(pathToFileURL(join(root, "packaging", "installer", "install.mjs")).href);
  const reg = (init) => { const m = new Map(Object.entries(init)); return { m, get: (n) => m.get(n), set: (n, v) => m.set(n, v), remove: (n) => m.delete(n) }; };
  const o = { platform: "win32", installRoot: "C:\\Temp\\t1\\Programs\\BrowserTwin", legacyInstallRoot: "C:\\Temp\\t1\\Programs\\wwt-lite", log: () => {}, tempDir: "C:\\Users\\u\\AppData\\Local\\Temp", exists: () => true };
  const trayExe = "C:\\Temp\\t1\\Programs\\BrowserTwin\\current\\menubar\\wwt-lite-menubar.exe";
  const real = "\"C:\\Users\\u\\AppData\\Local\\Programs\\BrowserTwin\\current\\menubar\\wwt-lite-menubar.exe\"";
  // the real install's login item, while a test install runs in another folder: untouched
  let r = reg({ BrowserTwin: real });
  // the result: whether the login item starts this install's tray app (then an upgrade starts a closed tray app)
  assert.equal(refreshLoginItem({ ...o, registry: r }, { trayExe }), false);
  assert.equal(r.m.get("BrowserTwin"), real);
  // this install's own item (an older version folder): moved to the new path
  r = reg({ BrowserTwin: "\"c:\\temp\\t1\\programs\\browsertwin\\0.9.0\\menubar\\wwt-lite-menubar.exe\"" });
  assert.equal(refreshLoginItem({ ...o, registry: r }, { trayExe }), true);
  assert.equal(r.m.get("BrowserTwin"), `"${trayExe}"`);
  assert.equal(refreshLoginItem({ ...o, registry: r }, { trayExe }), true, "already pointing here: still on");
  // the 0.1.0-beta.1 item of the folder this install moved from: moved and renamed
  r = reg({ "wwt-lite": "\"C:\\Temp\\t1\\Programs\\wwt-lite\\current\\menubar\\wwt-lite-menubar.exe\"" });
  refreshLoginItem({ ...o, registry: r }, { trayExe });
  assert.equal(r.m.get("BrowserTwin"), `"${trayExe}"`);
  assert.equal(r.m.has("wwt-lite"), false);
  // off stays off
  r = reg({});
  assert.equal(refreshLoginItem({ ...o, registry: r }, { trayExe }), false);
  assert.equal(r.m.size, 0);
});
test("installer (Windows): a stale login item (a temp tray copy, a program that is gone) is pointed at the installed tray app; a test install in the temp folder never takes it", async () => {
  const { refreshLoginItem } = await import(pathToFileURL(join(root, "packaging", "installer", "install.mjs")).href);
  const reg = (init) => { const m = new Map(Object.entries(init)); return { m, get: (n) => m.get(n), set: (n, v) => m.set(n, v), remove: (n) => m.delete(n) }; };
  const temp = "C:\\Users\\u\\AppData\\Local\\Temp";
  const instRoot = "C:\\Users\\u\\AppData\\Local\\Programs\\BrowserTwin";
  const trayExe = `${instRoot}\\current\\menubar\\wwt-lite-menubar.exe`;
  const o = { platform: "win32", installRoot: instRoot, legacyInstallRoot: "C:\\Users\\u\\AppData\\Local\\Programs\\wwt-lite", log: () => {}, tempDir: temp, exists: () => true };
  // a value that pointed at a tray copy an old test started from the temp folder (still there or not)
  let r = reg({ BrowserTwin: `"${temp}\\wwt19-menubar-before.exe"` });
  refreshLoginItem({ ...o, registry: r }, { trayExe });
  assert.equal(r.m.get("BrowserTwin"), `"${trayExe}"`);
  r = reg({ BrowserTwin: `"${temp}\\wwt19-menubar-before.exe"` });
  refreshLoginItem({ ...o, registry: r, exists: () => false }, { trayExe });
  assert.equal(r.m.get("BrowserTwin"), `"${trayExe}"`);
  // a program that is gone (outside the temp folder)
  r = reg({ BrowserTwin: '"D:\\old\\wwt-lite-menubar.exe"' });
  refreshLoginItem({ ...o, registry: r, exists: () => false }, { trayExe });
  assert.equal(r.m.get("BrowserTwin"), `"${trayExe}"`);
  // a development build that is there: left alone
  r = reg({ BrowserTwin: '"C:\\repo\\apps\\menubar\\target\\release\\wwt-lite-menubar.exe"' });
  refreshLoginItem({ ...o, registry: r }, { trayExe });
  assert.equal(r.m.get("BrowserTwin"), '"C:\\repo\\apps\\menubar\\target\\release\\wwt-lite-menubar.exe"');
  // a test install in the temp folder: a stale item is not its to take (the real install's next update fixes it)
  const testRoot = `${temp}\\wwt-oneline-x\\Programs\\BrowserTwin`;
  r = reg({ BrowserTwin: `"${temp}\\wwt19-menubar-before.exe"` });
  refreshLoginItem({ ...o, installRoot: testRoot, legacyInstallRoot: undefined, registry: r, exists: () => false }, { trayExe: `${testRoot}\\current\\menubar\\wwt-lite-menubar.exe` });
  assert.equal(r.m.get("BrowserTwin"), `"${temp}\\wwt19-menubar-before.exe"`);
  // off stays off
  r = reg({});
  refreshLoginItem({ ...o, registry: r }, { trayExe });
  assert.equal(r.m.size, 0);
});
// The uninstaller of 0.1.0-beta.1 deletes the whole macOS folder, profiles included. install.sh
// runs the INSTALLED uninstaller, so it must refuse that old one and pass --purge / --yes to a new one.
test("install.sh --uninstall refuses the 0.1.0-beta.1 uninstaller and passes --purge / --yes on", { skip: win && "POSIX shell script" }, () => {
  const base = mkdtempSync(join(tmpdir(), "btwin-oneline-un-"));
  try {
    const home = join(base, "home");
    const inst = join(base, "BrowserTwin");
    const cur = join(inst, "current");
    mkdirSync(join(cur, "node"), { recursive: true });
    mkdirSync(join(cur, "install"), { recursive: true });
    mkdirSync(join(inst, "profiles", "default"), { recursive: true });
    writeFileSync(join(inst, "profiles", "default", "Cookies"), "signed in");
    mkdirSync(home);
    const argsFile = join(base, "args.txt");
    // stand-in for the installed node: records its arguments, removes nothing
    writeFileSync(join(cur, "node", "node"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\n`, { mode: 0o755 });
    writeFileSync(join(cur, "install", "tree.mjs"), "");
    const env = { PATH: process.env.PATH, HOME: home, TMPDIR: base, BTWIN_INSTALL_ROOT: inst, BTWIN_INSTALL_HOME: home, BTWIN_DATA_ROOT: inst };
    const run = (...a) => spawnSync("sh", [join(root, "packaging", "oneline", "install.sh"), ...a], { env, encoding: "utf8" });

    writeFileSync(join(cur, "install", "install.mjs"), "// 0.1.0-beta.1: removes every child of the install root\n");
    const old = run("--uninstall");
    assert.notEqual(old.status, 0);
    assert.match(old.stderr + old.stdout, /too old to uninstall safely.*Nothing was removed/s);
    assert.equal(existsSync(argsFile), false, "the old uninstaller never ran");
    assert.equal(readFileSync(join(inst, "profiles", "default", "Cookies"), "utf8"), "signed in");

    writeFileSync(join(cur, "install", "install.mjs"), "// has isProgramEntry\n");
    const ok = run("--uninstall", "--purge", "--yes");
    assert.equal(ok.status, 0, ok.stderr);
    const args = readFileSync(argsFile, "utf8").trim().split("\n");
    assert.equal(args[1], "uninstall");
    assert.ok(args.includes("--purge") && args.includes("--yes"), args.join(" "));

    const bad = run("--purge");
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr + bad.stdout, /--purge only goes with --uninstall/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// install.sh (rendered with a throwaway key) against a local release folder: the offline route and every refusal
test("install.sh checks the SHA256SUMS signature, the checksum and the code signature; a local folder works as BASE", { skip: process.platform !== "darwin" && "install.sh runs on macOS only (Linux is refused by design)" }, async () => {
  const { renderInstallSh } = await import("../render-oneline.mjs");
  const { signSums } = await import("../release-keys.mjs");
  const base = mkdtempSync(join(tmpdir(), "btwin-sh-sig-"));
  try {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
    const pub = publicKey.export({ format: "pem", type: "spki" }).toString();
    const otherKey = generateKeyPairSync("rsa", { modulusLength: 3072 }).privateKey;
    const script = join(base, "install.sh");
    writeFileSync(script, renderInstallSh(readFileSync(join(root, "packaging", "oneline", "install.sh"), "utf8"), { keys: [{ pem: pub }], macTeamId: "5E7ZV4VT98" }));
    const unrendered = join(root, "packaging", "oneline", "install.sh");
    // a bundle whose node is a small launcher of this Node (so the real installer runs)
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const src = join(base, "src");
    const b = join(src, "btwin-9.9.9-mac-" + arch);
    mkdirSync(join(b, "node"), { recursive: true });
    mkdirSync(join(b, "install"), { recursive: true });
    mkdirSync(join(b, "skills", "btwin"), { recursive: true });
    writeFileSync(join(b, "node", "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(b, "btwin"), "#!/bin/sh\necho btwin 9.9.9\n", { mode: 0o755 });
    writeFileSync(join(b, "skills", "btwin", "SKILL.md"), "skill\n");
    for (const f of ["install.mjs", "tree.mjs"]) writeFileSync(join(b, "install", f), readFileSync(join(root, "packaging", "installer", f)));
    await writeBundleManifest(b, { version: "9.9.9", platform: "darwin", arch: process.arch });
    const rel = join(base, "release");
    mkdirSync(rel);
    const name = `btwin-mac-${arch}.tar.gz`;
    assert.equal(spawnSync("tar", ["-czf", join(rel, name), "-C", src, `btwin-9.9.9-mac-${arch}`]).status, 0);
    const sums = `${createHash("sha256").update(readFileSync(join(rel, name))).digest("hex")}  ${name}\n`;
    writeFileSync(join(rel, "SHA256SUMS"), sums);
    const sign = (key = privateKey, text = sums) => writeFileSync(join(rel, "SHA256SUMS.sig"), signSums(Buffer.from(text), key));
    const inst = join(base, "inst", "BrowserTwin");
    const env = (extra = {}) => ({ PATH: process.env.PATH, HOME: join(base, "home"), TMPDIR: base, BTWIN_INSTALL_ROOT: inst, BTWIN_INSTALL_HOME: join(base, "home"), BTWIN_DATA_ROOT: join(base, "data", "BrowserTwin"), BTWIN_NO_MENUBAR: "1", ...extra });
    mkdirSync(join(base, "home"));
    const run = (args, extra, sh = script) => {
      const r = spawnSync("sh", [sh, ...args], { env: env(extra), encoding: "utf8" });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    const installed = () => existsSync(join(inst, "install.json"));
    const unsignedApp = { BTWIN_ALLOW_UNSIGNED: "macos-team" }; // the test bundle has no Apple signature

    let r = run(["--base", rel], unsignedApp);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /not signed \(no SHA256SUMS\.sig\)/);
    sign(otherKey);
    r = run(["--base", rel], unsignedApp);
    assert.match(r.out, /does not verify with a BrowserTwin release key/);
    sign(privateKey, `${"0".repeat(64)}  ${name}\n`); // signature of other content
    r = run(["--base", rel], unsignedApp);
    assert.match(r.out, /does not verify/);
    sign();
    r = run(["--base", rel], unsignedApp, unrendered);
    assert.match(r.out, /has no release signing key yet/);
    // signed SHA256SUMS, but the code signature check is on: the unsigned bundle is refused
    r = run(["--base", rel], {});
    assert.match(r.out, /signature ok/);
    assert.match(r.out, /no valid code signature|signed by team/);
    assert.equal(installed(), false, "nothing installed after any refusal");
    // a changed archive under a valid signature
    const good = readFileSync(join(rel, name));
    writeFileSync(join(rel, name), Buffer.concat([good, Buffer.from([0])]));
    r = run(["--base", rel], unsignedApp);
    assert.match(r.out, /checksum mismatch/);
    writeFileSync(join(rel, name), good);
    assert.equal(installed(), false);
    // good: a folder path, then a file:// URL
    r = run(["--base", rel], unsignedApp);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /signature ok \(key [0-9a-f]{16}\)/);
    assert.ok(installed());
    r = run(["--base", pathToFileURL(rel).href], unsignedApp);
    assert.equal(r.status, 0, r.out);
    // http with user info is never loopback
    r = run(["--base", "http://localhost:x@evil.example/rel"], unsignedApp);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /must not contain user info/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("upgrade: an unsigned, not newer release (0.1.0-beta.1 as latest) is 'up to date'; anything newer still needs the signature", async () => {
  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-unsigned-"));
  const rel = join(base, "rel");
  mkdirSync(rel);
  const write = (version, versionSha) => {
    writeFileSync(join(rel, "VERSION"), `${version}\n`);
    writeFileSync(join(rel, "wwt-lite-win-x64.zip"), "old zip");
    const z = createHash("sha256").update("old zip").digest("hex");
    writeFileSync(join(rel, "SHA256SUMS"), `${versionSha ?? createHash("sha256").update(`${version}\n`).digest("hex")}  VERSION\n${z}  wwt-lite-win-x64.zip\n`);
  };
  const installRoot = join(base, "BrowserTwin");
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(join(installRoot, "install.json"), JSON.stringify({ version: "0.1.0-beta.2", updateBase: rel }));
  let ran = false;
  const out = { stdout: "", stderr: "" };
  const io = { stdout: (t) => (out.stdout += t), stderr: (t) => (out.stderr += t) };
  const opts = { platform: { platform: "win32", env: { PATH: process.env.PATH }, homedir: base, username: "t" }, installRoot, arch: "x64", runInstaller: () => ((ran = true), { status: 0, output: "" }), restartDaemon: async () => "no daemon", releaseKeys: [generateKeyPairSync("rsa", { modulusLength: 3072 }).publicKey.export({ format: "pem", type: "spki" }).toString()] };
  write("0.1.0-beta.1");
  assert.equal(await runUpgrade([], io, opts), 0);
  assert.match(out.stdout, /Already up to date \(installed 0\.1\.0-beta\.2, available 0\.1\.0-beta\.1; that release is not signed/);
  assert.equal(await runUpgrade(["--check"], io, opts), 0);
  // --force, a newer version, or a VERSION that does not match SHA256SUMS: the signature is required
  out.stderr = "";
  assert.equal(await runUpgrade(["--force"], io, opts), 1);
  assert.match(out.stderr, /not signed/);
  write("0.2.0");
  out.stderr = "";
  assert.equal(await runUpgrade([], io, opts), 1);
  assert.match(out.stderr, /not signed/);
  write("0.1.0-beta.1", "0".repeat(64));
  out.stderr = "";
  assert.equal(await runUpgrade([], io, opts), 1);
  assert.match(out.stderr, /not signed/);
  assert.equal(ran, false);
  rmSync(base, { recursive: true, force: true });
});
