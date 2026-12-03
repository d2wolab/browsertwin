import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { writeBundleManifest } from "../manifest.mjs";

const installerUrl = pathToFileURL(join(import.meta.dirname, "..", "..", "..", "packaging", "installer", "install.mjs")).href;
const { install, uninstall, memoryPathAdapter } = await import(installerUrl);

const win = process.platform === "win32";

async function fixture() {
  const base = mkdtempSync(join(tmpdir(), "wwt-inst-test-"));
  const bundle = join(base, "bundle");
  mkdirSync(join(bundle, "skills", "btwin"), { recursive: true });
  writeFileSync(join(bundle, "skills", "btwin", "SKILL.md"), "skill\n");
  writeFileSync(join(bundle, win ? "btwin.exe" : "btwin"), "cli");
  await writeBundleManifest(bundle, { version: "1.2.3", platform: process.platform, arch: process.arch });
  const roots = { installRoot: join(base, "inst", "BrowserTwin"), dataRoot: join(base, "data", "BrowserTwin"), home: join(base, "home") };
  mkdirSync(roots.home, { recursive: true });
  const log = [];
  const common = { bundleDir: bundle, ...roots, log: (m) => log.push(m), allowSelf: true, listProcesses: () => [], listProfileProcesses: () => [] };
  return { base, bundle, roots, log, common, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test("install lays out version folder, current link, skill, state; uninstall removes them", async () => {
  const f = await fixture();
  try {
    const pathAdapter = memoryPathAdapter();
    const state = await install({ ...f.common, pathMode: "user", pathAdapter, setup: "no", skillTargets: "agents" });
    assert.equal(state.version, "1.2.3");
    assert.ok(existsSync(join(f.roots.installRoot, "1.2.3", "wwt-bundle.json")));
    assert.ok(lstatSync(join(f.roots.installRoot, "current")).isSymbolicLink());
    assert.ok(existsSync(join(f.roots.home, ".agents", "skills", "btwin", "SKILL.md")));
    if (win) assert.deepEqual(pathAdapter.entries, [join(f.roots.installRoot, "current")]);
    else assert.ok(lstatSync(join(f.roots.home, ".local", "bin", "btwin")).isSymbolicLink());
    // data that must survive a "keep" uninstall
    mkdirSync(join(f.roots.dataRoot, "profiles", "default"), { recursive: true });
    mkdirSync(join(f.roots.dataRoot, "run"), { recursive: true });
    writeFileSync(join(f.roots.dataRoot, "config.json"), JSON.stringify({ retention: "keep" }));
    const r = await uninstall({ ...f.common, pathMode: "user", pathAdapter });
    assert.equal(r.retention, "keep");
    assert.equal(existsSync(f.roots.installRoot), false);
    assert.equal(existsSync(join(f.roots.home, ".agents", "skills", "btwin")), false);
    assert.deepEqual(pathAdapter.entries, []);
    assert.ok(existsSync(join(f.roots.dataRoot, "profiles", "default")), "profile kept");
    assert.equal(existsSync(join(f.roots.dataRoot, "run")), false, "run files removed");
  } finally {
    f.cleanup();
  }
});

test("deleteOnUninstall removes profiles and the data root only when confirmed", async () => {
  const f = await fixture();
  try {
    await install({ ...f.common, setup: "no", skillTargets: "none" });
    mkdirSync(join(f.roots.dataRoot, "profiles", "default", "deep"), { recursive: true });
    writeFileSync(join(f.roots.dataRoot, "config.json"), JSON.stringify({ retention: "deleteOnUninstall" }));
    // not confirmed (no terminal, no --yes): kept, and the result says how to delete them
    const kept = await uninstall(f.common);
    assert.ok(existsSync(join(f.roots.dataRoot, "profiles", "default", "deep")));
    assert.equal(kept.purged, false);
    assert.match(kept.warnings.join("\n"), /not deleted \(not confirmed\).*--purge --yes/);
    await install({ ...f.common, setup: "no", skillTargets: "none" });
    const r = await uninstall({ ...f.common, yes: true });
    assert.equal(r.purged, true);
    assert.equal(existsSync(f.roots.dataRoot), false);
  } finally {
    f.cleanup();
  }
});

test("a junction/symlink inside the roots is removed as a link; its outside target survives", async () => {
  const f = await fixture();
  try {
    await install({ ...f.common, setup: "no", skillTargets: "none" });
    const outside = join(f.base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "canary.txt"), "keep me");
    symlinkSync(outside, join(f.roots.installRoot, "1.2.3", "evil"), win ? "junction" : "dir");
    mkdirSync(join(f.roots.dataRoot, "profiles"), { recursive: true });
    symlinkSync(outside, join(f.roots.dataRoot, "profiles", "linked"), win ? "junction" : "dir");
    writeFileSync(join(f.roots.dataRoot, "config.json"), JSON.stringify({ retention: "deleteOnUninstall" }));
    await uninstall({ ...f.common, yes: true });
    assert.equal(readFileSync(join(outside, "canary.txt"), "utf8"), "keep me");
    assert.equal(existsSync(f.roots.installRoot), false);
    assert.equal(existsSync(f.roots.dataRoot), false);
  } finally {
    f.cleanup();
  }
});

test("refuses roots with the wrong name, a link as root, and foreign skill folders stay", async () => {
  const f = await fixture();
  try {
    await assert.rejects(install({ ...f.common, installRoot: join(f.base, "inst", "other"), setup: "no", skillTargets: "none" }), /must be named BrowserTwin/);
    await install({ ...f.common, setup: "no", skillTargets: "none" });
    const foreign = join(f.roots.home, ".agents", "skills", "btwin");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "mine.txt"), "x");
    await uninstall(f.common);
    assert.ok(existsSync(join(foreign, "mine.txt")), "foreign skill folder untouched");
    // root as link
    const real = join(f.base, "real", "BrowserTwin");
    mkdirSync(real, { recursive: true });
    mkdirSync(join(f.base, "lnk"));
    symlinkSync(real, join(f.base, "lnk", "BrowserTwin"), win ? "junction" : "dir");
    await assert.rejects(uninstall({ ...f.common, installRoot: join(f.base, "lnk", "BrowserTwin") }), /link/);
    assert.ok(existsSync(real));
  } finally {
    f.cleanup();
  }
});

test("bundle integrity: a changed file is refused", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.bundle, win ? "btwin.exe" : "btwin"), "tampered");
    await assert.rejects(install({ ...f.common, setup: "no", skillTargets: "none" }), /hash mismatch/);
  } finally {
    f.cleanup();
  }
});

test("processes inside the install root are stopped before removal", async () => {
  const f = await fixture();
  try {
    await install({ ...f.common, setup: "no", skillTargets: "none" });
    const killed = [];
    await uninstall({ ...f.common, listProcesses: () => [{ pid: 999999, exe: join(f.roots.installRoot, "current", "wwt-browserd") }], killProcess: (pid) => killed.push(pid) });
    assert.deepEqual(killed, [999999]);
  } finally {
    f.cleanup();
  }
});

test("installer flow: in-place registration and leave-program-files uninstall", async () => {
  const f = await fixture();
  try {
    // an installer (Inno/pkg) already put the files into <install>/<version>
    const { cpSync } = await import("node:fs");
    const versionDir = join(f.roots.installRoot, "1.2.3");
    cpSync(f.bundle, versionDir, { recursive: true });
    const state = await install({ ...f.common, bundleDir: versionDir, setup: "no", skillTargets: "agents" });
    assert.equal(state.version, "1.2.3");
    assert.ok(lstatSync(join(f.roots.installRoot, "current")).isSymbolicLink());
    await uninstall({ ...f.common, leaveProgramFiles: true });
    assert.equal(existsSync(join(f.roots.installRoot, "current")), false, "link removed");
    assert.ok(existsSync(join(versionDir, "wwt-bundle.json")), "version folder left for the installer to delete");
    assert.equal(existsSync(join(f.roots.home, ".agents", "skills", "btwin")), false);
  } finally {
    f.cleanup();
  }
});

test("macOS: a bundle with the menu bar app gets a ~/Applications link that uninstall removes", { skip: process.platform !== "darwin" }, async () => {
  const f = await fixture();
  try {
    mkdirSync(join(f.bundle, "menubar", "BrowserTwin.app", "Contents"), { recursive: true });
    writeFileSync(join(f.bundle, "menubar", "BrowserTwin.app", "Contents", "Info.plist"), "plist");
    await writeBundleManifest(f.bundle, { version: "1.2.3", platform: process.platform, arch: process.arch });
    const state = await install({ ...f.common, setup: "no", skillTargets: "none" });
    const link = join(f.roots.home, "Applications", "BrowserTwin.app");
    assert.equal(state.appLink, link);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.ok(existsSync(join(link, "Contents", "Info.plist")));
    await uninstall(f.common);
    assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined);
  } finally {
    f.cleanup();
  }
});

test("macOS: a bundle without the menu bar app makes no ~/Applications link", { skip: process.platform !== "darwin" }, async () => {
  const f = await fixture();
  try {
    const state = await install({ ...f.common, setup: "no", skillTargets: "none" });
    assert.equal(state.appLink, undefined);
    assert.equal(existsSync(join(f.roots.home, "Applications")), false);
    await uninstall(f.common);
  } finally {
    f.cleanup();
  }
});

/* ------------------------- move of a 0.1.0-beta.1 install ------------------------- */

const { launchAgentPlist } = await import(installerUrl);

/** A 0.1.0-beta.1 layout: `wwt-lite` folders, `wwt-browser` command and skill, signed-in profile. */
function legacyInstall(f, { sameRoot }) {
  const oldInstall = join(f.base, "as", "wwt-lite");
  const oldData = sameRoot ? oldInstall : join(f.base, "local", "wwt-lite");
  const ver = join(oldInstall, "0.1.0-beta.1");
  mkdirSync(join(ver, "menubar", "wwt-lite.app"), { recursive: true });
  writeFileSync(join(ver, win ? "wwt-browser.exe" : "wwt-browser"), "old cli");
  writeFileSync(join(ver, "wwt-bundle.json"), "{}"); // every installed version folder is a bundle
  symlinkSync(ver, join(oldInstall, "current"), win ? "junction" : "dir");
  mkdirSync(join(oldData, "profiles", "default"), { recursive: true });
  writeFileSync(join(oldData, "profiles", "default", "Cookies"), "signed in");
  writeFileSync(join(oldData, "config.json"), JSON.stringify({ retention: "keep" }));
  const skill = join(f.roots.home, ".agents", "skills", "wwt-browser");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "old skill");
  writeFileSync(join(skill, ".wwt-installed"), "{}");
  const bin = join(f.roots.home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  if (!win) symlinkSync(join(oldInstall, "current", "wwt-browser"), join(bin, "wwt-browser"));
  mkdirSync(join(f.roots.home, "Applications"), { recursive: true });
  if (!win) symlinkSync(join(oldInstall, "current", "menubar", "wwt-lite.app"), join(f.roots.home, "Applications", "wwt-lite.app"));
  const agents = join(f.roots.home, "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "com.d2wolab.wwt-lite.menubar.plist"), launchAgentPlist(["/usr/bin/open", "-a", join(ver, "menubar", "wwt-lite.app")]));
  writeFileSync(
    join(oldInstall, "install.json"),
    JSON.stringify({ product: "wwt-lite", version: "0.1.0-beta.1", installRoot: oldInstall, binLink: join(bin, "wwt-browser"), skillDirs: [skill], menubar: "yes", updateBase: "https://example.invalid/base", skillTargets: "agents" }),
  );
  return { oldInstall, oldData, skill, agents };
}

test("move from 0.1.0-beta.1 (one folder, as on macOS): profiles, links, skill, login item; started like the old upgrade", { skip: process.platform !== "darwin" && "macOS layout (Linux is not an install target)" }, async () => {
  const f = await fixture();
  try {
    const old = legacyInstall(f, { sameRoot: true });
    mkdirSync(join(f.bundle, "menubar", "BrowserTwin.app", "Contents"), { recursive: true });
    writeFileSync(join(f.bundle, "menubar", "BrowserTwin.app", "Contents", "Info.plist"), "plist");
    await writeBundleManifest(f.bundle, { version: "1.2.3", platform: process.platform, arch: process.arch });
    const killed = [];
    const listed = [{ pid: 424242, exe: join(old.oldInstall, "0.1.0-beta.1", "node", "node") }, { pid: process.ppid, exe: join(old.oldInstall, "current", "wwt-browser") }];
    const state = await install({
      ...f.common,
      installRoot: old.oldInstall, // what 0.1.0-beta.1's `upgrade` passes
      dataRoot: old.oldData,
      skillTargets: undefined,
      setup: "no",
      listProcesses: () => listed.filter((p) => !killed.includes(p.pid)),
      killProcess: (pid) => killed.push(pid),
      sleep: async () => {},
    });
    const root = join(f.base, "as", "BrowserTwin");
    assert.deepEqual(killed, [424242], "the old daemon is stopped; the process that started us is not");
    assert.equal(existsSync(old.oldInstall), false, "old folder renamed");
    assert.equal(readFileSync(join(root, "profiles", "default", "Cookies"), "utf8"), "signed in", "sign-ins move with the folder");
    assert.equal(state.installRoot, root);
    assert.deepEqual(state.migratedFrom, { installRoot: old.oldInstall, dataRoot: old.oldData });
    assert.equal(state.updateBase, "https://example.invalid/base", "choices of the old install are kept");
    assert.equal(JSON.parse(readFileSync(join(root, "install.json"), "utf8")).product, "BrowserTwin");
    assert.ok(existsSync(join(root, "0.1.0-beta.1")), "the old version folder stays for rollback");
    assert.equal(existsSync(old.skill), false, "old skill removed");
    assert.ok(existsSync(join(f.roots.home, ".agents", "skills", "btwin", "SKILL.md")), "new skill");
    if (!win) {
      for (const n of ["btwin", "wwt-browser"]) {
        const link = join(f.roots.home, ".local", "bin", n);
        assert.ok(lstatSync(link).isSymbolicLink(), n);
        assert.equal(readFileSync(link, "utf8"), "cli", `${n} runs the new CLI`);
      }
      assert.equal(existsNoFollowT(join(f.roots.home, "Applications", "wwt-lite.app")), false, "old app link removed");
      assert.equal(existsSync(join(old.agents, "com.d2wolab.wwt-lite.menubar.plist")), false, "old login item removed");
      const plist = readFileSync(join(old.agents, "com.d2wolab.browsertwin.menubar.plist"), "utf8");
      assert.doesNotMatch(plist, /wwt-lite/);
      assert.match(plist, /<string>com\.d2wolab\.browsertwin\.menubar<\/string>/, "new label");
      assert.match(plist, /<string>[^<]*Applications\/BrowserTwin\.app<\/string>/, "login item opens the new app");
      assert.ok(lstatSync(join(f.roots.home, "Applications", "BrowserTwin.app")).isSymbolicLink());
    }
    // uninstall afterwards removes both command names and the new skill, keeps the profile
    await uninstall({ ...f.common, installRoot: root, dataRoot: root });
    assert.equal(existsNoFollowT(join(f.roots.home, ".local", "bin", "wwt-browser")), false);
    assert.equal(existsNoFollowT(join(f.roots.home, ".local", "bin", "btwin")), false);
    assert.equal(readFileSync(join(root, "profiles", "default", "Cookies"), "utf8"), "signed in", "sign-ins survive the uninstall");
    assert.equal(existsSync(join(root, "0.1.0-beta.1")), false, "program files removed");
  } finally {
    f.cleanup();
  }
});

test("move from 0.1.0-beta.1 (separate folders, as on Windows): data renamed, program files moved, nothing merged", async () => {
  const f = await fixture();
  try {
    const old = legacyInstall(f, { sameRoot: false });
    const state = await install({ ...f.common, installRoot: old.oldInstall, dataRoot: old.oldData, skillTargets: "agents", setup: "no", sleep: async () => {} });
    assert.equal(readFileSync(join(f.base, "local", "BrowserTwin", "profiles", "default", "Cookies"), "utf8"), "signed in");
    assert.equal(existsSync(old.oldData), false);
    assert.equal(existsSync(old.oldInstall), false, "program folder moved (nothing held it)");
    assert.equal(state.installRoot, join(f.base, "as", "BrowserTwin"));
    assert.equal(state.legacyInstallRoot, undefined);

    // a second install finds nothing to move
    const again = await install({ ...f.common, installRoot: join(f.base, "as", "BrowserTwin"), dataRoot: join(f.base, "local", "BrowserTwin"), setup: "no", sleep: async () => {} });
    assert.deepEqual(again.migratedFrom, state.migratedFrom, "recorded once, kept");
  } finally {
    f.cleanup();
  }
});

test("move from 0.1.0-beta.1: an existing new data root is never merged; a failed install moves the data back", async () => {
  const f = await fixture();
  try {
    const old = legacyInstall(f, { sameRoot: false });
    const newData = join(f.base, "local", "BrowserTwin");
    mkdirSync(newData, { recursive: true });
    await install({ ...f.common, installRoot: old.oldInstall, dataRoot: old.oldData, skillTargets: "none", setup: "no", sleep: async () => {} });
    assert.ok(existsSync(join(old.oldData, "profiles", "default", "Cookies")), "old data left in place");
    assert.equal(existsSync(join(newData, "profiles")), false);
  } finally {
    f.cleanup();
  }
  const g = await fixture();
  try {
    const old = legacyInstall(g, { sameRoot: false });
    await assert.rejects(install({ ...g.common, installRoot: old.oldInstall, dataRoot: old.oldData, skillTargets: "nope", setup: "no", sleep: async () => {} }), /unknown skill target/);
    assert.equal(readFileSync(join(old.oldData, "profiles", "default", "Cookies"), "utf8"), "signed in", "moved back");
    assert.equal(existsSync(join(g.base, "local", "BrowserTwin")), false);
  } finally {
    g.cleanup();
  }
});

test("uninstall of a 0.1.0-beta.1 install that was never moved works where it is", async () => {
  const f = await fixture();
  try {
    const old = legacyInstall(f, { sameRoot: false });
    const r = await uninstall({ ...f.common, installRoot: join(f.base, "as", "BrowserTwin"), dataRoot: join(f.base, "local", "BrowserTwin") });
    assert.equal(existsSync(old.oldInstall), false);
    assert.ok(existsSync(join(old.oldData, "profiles", "default", "Cookies")), "profile kept (retention keep)");
    assert.equal(existsSync(old.skill), false);
    if (!win) assert.equal(existsNoFollowT(join(f.roots.home, ".local", "bin", "wwt-browser")), false);
    assert.equal(r.retention, "keep");
  } finally {
    f.cleanup();
  }
});

/* ------------- one folder for program and data (macOS): uninstall keeps the data ------------- */

async function sharedRootInstall(f) {
  const root = join(f.base, "as", "BrowserTwin");
  const common = { ...f.common, installRoot: root, dataRoot: root };
  await install({ ...common, setup: "no", skillTargets: "none" });
  mkdirSync(join(root, "profiles", "default"), { recursive: true });
  writeFileSync(join(root, "profiles", "default", "Cookies"), "signed in");
  mkdirSync(join(root, "logs"), { recursive: true });
  writeFileSync(join(root, "logs", "daemon.log"), "log");
  mkdirSync(join(root, "run"), { recursive: true });
  writeFileSync(join(root, "config.json"), JSON.stringify({ retention: "keep" }));
  mkdirSync(join(root, ".stage-1-2"), { recursive: true }); // a staging leftover
  return { root, common };
}

test("one folder (macOS): uninstall removes only program entries; profiles, settings, logs stay", async () => {
  const f = await fixture();
  try {
    const { root, common } = await sharedRootInstall(f);
    const r = await uninstall(common);
    assert.equal(readFileSync(join(root, "profiles", "default", "Cookies"), "utf8"), "signed in");
    assert.ok(existsSync(join(root, "config.json")), "settings kept");
    assert.ok(existsSync(join(root, "logs", "daemon.log")), "logs kept");
    for (const gone of ["1.2.3", "current", "install.json", ".stage-1-2", "run"]) assert.equal(existsNoFollowT(join(root, gone)), false, `${gone} removed`);
    assert.equal(r.purged, false);
    assert.deepEqual(r.warnings, []);
    // a later install finds the profile again
    await install({ ...common, setup: "no", skillTargets: "none" });
    assert.equal(readFileSync(join(root, "profiles", "default", "Cookies"), "utf8"), "signed in");
  } finally {
    f.cleanup();
  }
});

test("one folder (macOS): --purge deletes the folder only when confirmed", async () => {
  const f = await fixture();
  try {
    const { root, common } = await sharedRootInstall(f);
    const asked = [];
    // refused at the prompt: kept
    const r1 = await uninstall({ ...common, purge: true, confirm: async (dir) => (asked.push(dir), false) });
    assert.deepEqual(asked, [root]);
    assert.equal(r1.purged, false);
    assert.equal(readFileSync(join(root, "profiles", "default", "Cookies"), "utf8"), "signed in");
    // no prompt available and no --yes: kept
    await install({ ...common, setup: "no", skillTargets: "none" });
    const r2 = await uninstall({ ...common, purge: true });
    assert.equal(r2.purged, false);
    assert.ok(existsSync(join(root, "profiles", "default", "Cookies")));
    // confirmed: everything goes
    await install({ ...common, setup: "no", skillTargets: "none" });
    const r3 = await uninstall({ ...common, purge: true, confirm: async () => true });
    assert.equal(r3.purged, true);
    assert.equal(existsSync(root), false);
  } finally {
    f.cleanup();
  }
});

test("one folder (macOS): a folder that only holds our data is never taken for a program entry", async () => {
  const f = await fixture();
  try {
    const { root, common } = await sharedRootInstall(f);
    // a profile folder named like a version, a link named like a version: not bundles, kept
    mkdirSync(join(root, "9.9.9"), { recursive: true });
    writeFileSync(join(root, "9.9.9", "note.txt"), "user data");
    await uninstall(common);
    assert.ok(existsSync(join(root, "9.9.9", "note.txt")));
  } finally {
    f.cleanup();
  }
});

function existsNoFollowT(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// verify-install left daemons running: ps shows the resolved path (/private/var/...) while the
// install root was given through a link (/var/...), so the uninstall never matched them.
test("processes inside the install root are found when the root is given through a link", { skip: process.platform !== "darwin" && "macOS only (Windows: no POSIX links; Linux is not an install target)" }, async () => {
  const { listProcessesInside } = await import(installerUrl);
  const { spawn } = await import("node:child_process");
  const { copyFileSync, chmodSync, realpathSync } = await import("node:fs");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "wwt-inst-link-")));
  try {
    const real = join(base, "real", "BrowserTwin");
    mkdirSync(join(real, "1.2.3"), { recursive: true });
    // a copy of this Node (a copy of a system binary such as /bin/sleep is killed at start on macOS)
    const exe = join(real, "1.2.3", "node");
    copyFileSync(process.execPath, exe);
    chmodSync(exe, 0o755);
    symlinkSync(join(base, "real"), join(base, "alias"));
    const child = spawn(exe, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    let exited = null;
    child.on("exit", (code, sig) => (exited = sig ?? code));
    try {
      // started: wait until ps shows it (up to 10 s)
      const until = Date.now() + 10_000;
      while (exited === null && Date.now() < until && !listProcessesInside(real).some((p) => p.pid === child.pid)) await new Promise((r) => setTimeout(r, 100));
      assert.equal(exited, null, "the test process is running");
      assert.ok(listProcessesInside(real).some((p) => p.pid === child.pid), "found through the real path");
      const viaLink = listProcessesInside(join(base, "alias", "BrowserTwin"));
      assert.ok(viaLink.some((p) => p.pid === child.pid), `found through the link: ${JSON.stringify(viaLink)}`);
    } finally {
      child.kill("SIGKILL");
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("bundle check: an empty file list, a path leaving the bundle and an unlisted file are refused", async () => {
  const { verifyBundle } = await import(installerUrl);
  const f = await fixture();
  try {
    const m = JSON.parse(readFileSync(join(f.bundle, "wwt-bundle.json"), "utf8"));
    verifyBundle(f.bundle); // as built: fine
    writeFileSync(join(f.bundle, "wwt-browser"), "made by the installer"); // the alias the installer replaces
    verifyBundle(f.bundle);
    writeFileSync(join(f.bundle, "extra.js"), "added next to a valid manifest");
    assert.throws(() => verifyBundle(f.bundle), /does not list: extra\.js/);
    rmSync(join(f.bundle, "extra.js"));
    writeFileSync(join(f.bundle, "wwt-bundle.json"), JSON.stringify({ ...m, files: [] }));
    assert.throws(() => verifyBundle(f.bundle), /lists no files/);
    writeFileSync(join(f.bundle, "wwt-bundle.json"), JSON.stringify({ ...m, files: [...m.files, { path: "../outside", sha256: "0".repeat(64) }] }));
    assert.throws(() => verifyBundle(f.bundle), /leaves the bundle/);
  } finally {
    f.cleanup();
  }
});

test("login item: an old (0.1.0-beta.1) entry moves to the new name and stays on; off stays off", async () => {
  const { refreshLoginItem } = await import(installerUrl);
  const base = mkdtempSync(join(tmpdir(), "wwt-login-item-"));
  try {
    const agents = join(base, "LaunchAgents");
    mkdirSync(agents);
    const o = { platform: "darwin", home: base, launchAgentsDir: agents, log: () => {} };
    // off (no entry): nothing is written
    refreshLoginItem(o, { appLink: "/Users/x/Applications/BrowserTwin.app" });
    assert.deepEqual(readdirSyncT(agents), []);
    // on under the old name: moved
    writeFileSync(join(agents, "com.d2wolab.wwt-lite.menubar.plist"), "old");
    refreshLoginItem(o, { appLink: "/Users/x/Applications/BrowserTwin.app" });
    assert.deepEqual(readdirSyncT(agents), ["com.d2wolab.browsertwin.menubar.plist"]);
    assert.match(readFileSync(join(agents, "com.d2wolab.browsertwin.menubar.plist"), "utf8"), /BrowserTwin\.app/);
    // Windows: the old Run value (of the folder this install moved from) moves to "BrowserTwin" with the new path; none stays none
    const values = new Map([["wwt-lite", '"C:\\p\\wwt-lite\\current\\menubar\\wwt-lite-menubar.exe"']]);
    const registry = { get: (n) => values.get(n), set: (n, v) => values.set(n, v), remove: (n) => values.delete(n) };
    const w = { platform: "win32", installRoot: "C:\\p\\BrowserTwin", legacyInstallRoot: "C:\\p\\wwt-lite", registry, log: () => {} };
    refreshLoginItem(w, { trayExe: "C:\\p\\BrowserTwin\\current\\menubar\\wwt-lite-menubar.exe" });
    assert.deepEqual([...values], [["BrowserTwin", '"C:\\p\\BrowserTwin\\current\\menubar\\wwt-lite-menubar.exe"']]);
    values.clear();
    refreshLoginItem(w, { trayExe: "C:\\p\\BrowserTwin\\current\\menubar\\wwt-lite-menubar.exe" });
    assert.equal(values.size, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function readdirSyncT(d) {
  return readdirSync(d).sort();
}

/* ------------------------- the test tools' lock folder ------------------------- */

/** An old `wwt-lite` folder (the lock's old place) that holds only the real-Chrome test lock. */
function lockOnlyFolder(dir) {
  mkdirSync(join(dir, "run"), { recursive: true });
  writeFileSync(join(dir, "run", "realbrowser.lock"), JSON.stringify({ owner: "a running test", pid: process.pid, token: "t" }));
  writeFileSync(join(dir, "run", "realbrowser.lock.reclaim"), "{}");
}

test("an old wwt-lite folder kept next to an existing BrowserTwin one gets no moving notice", async () => {
  const f = await fixture();
  try {
    const oldRoot = join(f.base, "kept", "wwt-lite");
    const newRoot = join(f.base, "kept", "BrowserTwin");
    mkdirSync(oldRoot, { recursive: true });
    writeFileSync(join(oldRoot, "install.json"), "{}");
    mkdirSync(newRoot, { recursive: true });
    await install({ ...f.common, installRoot: newRoot, dataRoot: newRoot, skillTargets: "none", setup: "no", sleep: async () => {} });
    assert.equal(f.log.some((m) => /moving the wwt-lite install/.test(m)), false, f.log.join("\n"));
    assert.ok(f.log.some((m) => m.startsWith(`kept ${oldRoot}`)), f.log.join("\n"));
  } finally {
    f.cleanup();
  }
});

test("a wwt-lite folder that only holds the test lock is not an install to move, and its lock stays", async () => {
  const f = await fixture();
  try {
    const oldRoot = join(f.base, "one", "wwt-lite");
    const newRoot = join(f.base, "one", "BrowserTwin");
    lockOnlyFolder(oldRoot);
    const state = await install({ ...f.common, installRoot: newRoot, dataRoot: newRoot, skillTargets: "none", setup: "no", sleep: async () => {} });
    assert.equal(state.migratedFrom, undefined, "nothing was moved");
    assert.ok(existsSync(join(oldRoot, "run", "realbrowser.lock")), "the lock file is where the test put it");
    assert.ok(existsSync(join(oldRoot, "run", "realbrowser.lock.reclaim")));
    assert.ok(existsSync(join(newRoot, "current")) || existsSync(join(newRoot, "1.2.3")), "the new install is there");
    assert.equal(f.log.some((m) => /moving the wwt-lite install/.test(m)), false, f.log.join("\n"));
  } finally {
    f.cleanup();
  }
});

test("the clean-up of the old program folder keeps a run folder that holds only a running test's lock", async () => {
  const f = await fixture();
  try {
    const old = legacyInstall(f, { sameRoot: false });
    lockOnlyFolder(old.oldInstall);
    writeFileSync(join(old.oldInstall, "leftover.txt"), "x");
    // the new program folder exists already, so the old one is not moved; the clean-up after the install removes it
    mkdirSync(join(f.base, "as", "BrowserTwin"), { recursive: true });
    await install({ ...f.common, installRoot: old.oldInstall, dataRoot: old.oldData, skillTargets: "none", setup: "no", sleep: async () => {} });
    assert.ok(existsSync(join(f.base, "local", "BrowserTwin", "profiles", "default", "Cookies")), "data moved as before");
    assert.ok(existsSync(join(old.oldInstall, "run", "realbrowser.lock")), "the lock file stays");
    assert.equal(existsSync(join(old.oldInstall, "leftover.txt")), false, "the rest of the old program folder is cleaned up");
    assert.equal(existsSync(join(old.oldInstall, "0.1.0-beta.1")), false);
    assert.ok(f.log.some((m) => /stays \(it holds only a test lock\)/.test(m)), f.log.join("\n"));
  } finally {
    f.cleanup();
  }
});
