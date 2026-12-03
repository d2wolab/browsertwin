import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { writeBundleManifest } from "../manifest.mjs";

const root = join(import.meta.dirname, "..", "..", "..");
const { runUpgrade, compareVersions, parseLatestJson, installerFailure } = await import(pathToFileURL(join(root, "packages", "cli", "dist", "upgrade.js")).href);
const win = process.platform === "win32";
const platform = { platform: process.platform, env: { ...process.env, SystemRoot: process.env.SystemRoot }, homedir: "", username: "t" };
// a bundle folder and latest.json carry no signature: development sources, only with BTWIN_ALLOW_UNSIGNED=1
const devPlatform = { ...platform, env: { ...platform.env, BTWIN_ALLOW_UNSIGNED: "1" } };

async function makeBundle(base, version) {
  const dir = join(base, `bundle-${version}`);
  mkdirSync(join(dir, "install"), { recursive: true });
  mkdirSync(join(dir, "node"), { recursive: true });
  mkdirSync(join(dir, "skills", "btwin"), { recursive: true });
  writeFileSync(join(dir, "node", win ? "node.exe" : "node"), "stub");
  writeFileSync(join(dir, "skills", "btwin", "SKILL.md"), `skill ${version}\n`);
  for (const f of ["install.mjs", "tree.mjs"]) writeFileSync(join(dir, "install", f), readFileSync(join(root, "packaging", "installer", f)));
  await writeBundleManifest(dir, { version, platform: process.platform, arch: process.arch });
  return dir;
}

function io() {
  const out = { stdout: "", stderr: "" };
  return { out, io: { stdout: (t) => (out.stdout += t), stderr: (t) => (out.stderr += t) } };
}

// run the bundle's installer with the current Node instead of the stub node binary
const runInstaller = (_bin, args) => {
  const r = spawnSync(process.execPath, [...args, "--home", args.home ?? mkdtempSync(join(tmpdir(), "wwt-up-home-")), "--skill-targets", "none"], { encoding: "utf8" });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
};

test("version compare and latest.json validation", () => {
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareVersions("1.10.0", "1.9.9"), 1);
  assert.equal(compareVersions("1.0.0-rc1", "1.0.0"), -1);
  // pre-release identifiers by semver rules (beta.10 compared as text was below beta.9)
  assert.equal(compareVersions("0.1.0-beta.10", "0.1.0-beta.9"), 1);
  assert.equal(compareVersions("0.1.0-beta.9", "0.1.0-beta.10"), -1);
  assert.equal(compareVersions("0.1.0-beta.5", "0.1.0-beta.5"), 0);
  assert.equal(compareVersions("0.1.0-beta.6", "0.1.0-beta.5.1"), 1);
  assert.equal(compareVersions("0.1.0-beta.5.1", "0.1.0-beta.5"), 1);
  assert.equal(compareVersions("0.1.0-beta.11", "0.1.0-beta.2"), 1);
  assert.equal(compareVersions("0.1.0-alpha.1", "0.1.0-beta.1"), -1);
  assert.equal(compareVersions("0.1.0-beta", "0.1.0-beta.1"), -1);
  assert.equal(compareVersions("1.0.0-1", "1.0.0-alpha"), -1);
  assert.equal(compareVersions("0.1.0-beta.10", "0.1.0"), -1);
  assert.equal(compareVersions("0.2.0-beta.1", "0.1.0-beta.10"), 1);
  assert.equal(compareVersions("1.0.0+build.2", "1.0.0+build.1"), 0);
  assert.throws(() => parseLatestJson(JSON.stringify({ schema: 1, version: "1.0.0", releases: [{ platform: "win32", arch: "x64", url: "https://example.com/a.zip" }] })), /local relative path/);
  assert.throws(() => parseLatestJson(JSON.stringify({ schema: 1, version: "1.0.0", releases: [{ platform: "win32", arch: "x64", url: "../a.zip" }] })), /stay below/);
});

test("default source is the releases repository; non-https network sources are refused", async () => {
  // no source: the default BASE (latest release of the releases repository); fetch is stubbed, no network
  const a = io();
  const seen = [];
  const fetch = async (url) => (seen.push(url), new Response("", { status: 404 }));
  assert.equal(await runUpgrade([], a.io, { platform: { ...platform, env: {} }, installRoot: mkdtempSync(join(tmpdir(), "wwt-up-none-")), fetch }), 1);
  assert.equal(seen[0], "https://github.com/d2wolab/browsertwin/releases/latest/download/SHA256SUMS");
  assert.match(a.out.stderr, /HTTP 404/);
  const b = io();
  // https download locations are supported (see oneline.test.mjs); plain http only to loopback
  assert.equal(await runUpgrade(["--from", "http://example.com/rel"], b.io, { platform }), 1);
  assert.match(b.out.stderr, /must be https/);
});

test("a recorded update source that is an old test folder: skipped when it holds no release, forgotten with --reset-source, never set by --from", async () => {
  const base = mkdtempSync(join(tmpdir(), "wwt-up-source-"));
  try {
    const installRoot = join(base, "inst", "BrowserTwin");
    mkdirSync(installRoot, { recursive: true });
    const stateFile = join(installRoot, "install.json");
    const seen = [];
    const fetch = async (url) => (seen.push(url), new Response("", { status: 404 }));
    const opts = { platform: { ...platform, env: {} }, installRoot, fetch };
    const official = "https://github.com/d2wolab/browsertwin/releases/latest/download/SHA256SUMS";
    // install.json kept `C:\btwin-test` from a one-line install against a test folder. Gone or empty: the
    // official releases are used, and the note says how to forget it
    const testFolder = join(base, "btwin-test");
    writeFileSync(stateFile, JSON.stringify({ version: "1.0.0", updateBase: testFolder, menubar: "yes" }));
    const a = io();
    assert.equal(await runUpgrade(["--check"], a.io, opts), 1);
    assert.equal(seen.at(-1), official);
    assert.match(a.out.stdout, /holds no release any more; using the official releases/);
    // a folder that still holds a release is used (offline PCs, a share), and named every time
    mkdirSync(testFolder);
    writeFileSync(join(testFolder, "SHA256SUMS"), "");
    const b = io();
    seen.length = 0;
    await runUpgrade(["--check"], b.io, opts);
    assert.deepEqual(seen, [], "a local folder is read, not fetched");
    assert.match(b.out.stdout, new RegExp(`Update source: .*btwin-test \\(recorded at install; \`btwin upgrade --reset-source\``));
    // --reset-source: forgotten (everything else in install.json kept), the official releases from now on
    const c = io();
    assert.equal(await runUpgrade(["--reset-source", "--check"], c.io, opts), 1);
    assert.match(c.out.stdout, /Update source reset to the official releases \(was .*btwin-test\)/);
    assert.equal(seen.at(-1), official);
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(st.updateBase, null);
    assert.equal(st.version, "1.0.0");
    assert.equal(st.menubar, "yes");
    const d = io();
    await runUpgrade(["--check"], d.io, opts);
    assert.doesNotMatch(d.out.stdout, /Update source/, "the official releases are not announced");
    assert.equal(seen.at(-1), official);
    // the old releases repository (recorded by 0.1.0-beta.7 / beta.8 one-line installs): the official one instead
    writeFileSync(stateFile, JSON.stringify({ version: "1.0.0", updateBase: "https://github.com/d2wolab/wwt-lite-releases/releases/latest/download/" }));
    const old = io();
    await runUpgrade(["--check"], old.io, opts);
    assert.equal(seen.at(-1), official);
    assert.doesNotMatch(old.out.stdout, /Update source/);
    // a URL (a mirror) is used as it is
    writeFileSync(stateFile, JSON.stringify({ version: "1.0.0", updateBase: "https://mirror.example/btwin" }));
    await runUpgrade(["--check"], io().io, opts);
    assert.equal(seen.at(-1), "https://mirror.example/btwin/SHA256SUMS");
    // --from is used once and not remembered (the installer is not given --update-base)
    const v1 = await makeBundle(base, "1.1.0");
    writeFileSync(stateFile, JSON.stringify({ version: "1.0.0", updateBase: null }));
    let args = null;
    const e = io();
    assert.equal(await runUpgrade(["--from", v1], e.io, { ...opts, platform: devPlatform, restartDaemon: async () => "", runInstaller: (_b, a) => ((args = a), { status: 0, output: "" }) }), 0, e.out.stderr);
    assert.ok(args && !args.includes("--update-base"), String(args));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("upgrade from a bundle folder installs it, is idempotent, and restarts the daemon via the hook", async () => {
  const base = mkdtempSync(join(tmpdir(), "wwt-up-test-"));
  try {
    const installRoot = join(base, "inst", "BrowserTwin");
    const dataRoot = join(base, "data", "BrowserTwin");
    const home = join(base, "home");
    mkdirSync(home, { recursive: true });
    const v1 = await makeBundle(base, "1.0.0");
    const v2 = await makeBundle(base, "1.1.0");
    const hooks = { platform: devPlatform, installRoot, dataRoot, restartDaemon: async () => "daemon hook called", runInstaller: (bin, args) => runInstaller(bin, Object.assign(args, { home })) };
    const refused = io();
    assert.equal(await runUpgrade(["--from", v1], refused.io, { ...hooks, platform }), 1, "an unsigned folder without BTWIN_ALLOW_UNSIGNED");
    assert.match(refused.out.stderr, /not a release folder/);
    const first = io();
    assert.equal(await runUpgrade(["--from", v1], first.io, hooks), 0, first.out.stderr);
    assert.equal(JSON.parse(readFileSync(join(installRoot, "install.json"), "utf8")).version, "1.0.0");
    const same = io();
    assert.equal(await runUpgrade(["--from", v1], same.io, hooks), 0);
    assert.match(same.out.stdout, /Already up to date/);
    const up = io();
    assert.equal(await runUpgrade(["--from", v2], up.io, hooks), 0, up.out.stderr);
    assert.match(up.out.stdout, /Installed 1\.1\.0 \(was 1\.0\.0\)/);
    assert.match(up.out.stdout, /daemon hook called/);
    assert.ok(existsSync(join(installRoot, "1.0.0")), "previous version kept for rollback");
    assert.equal(JSON.parse(readFileSync(join(installRoot, "install.json"), "utf8")).version, "1.1.0");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("latest.json with an archive: checksum is enforced", async () => {
  const base = mkdtempSync(join(tmpdir(), "wwt-up-test-"));
  try {
    const bundle = await makeBundle(base, "2.0.0");
    const tar = win ? join(process.env.SystemRoot ?? "C:\Windows", "System32", "tar.exe") : "tar";
    const archive = join(base, "btwin-2.0.0.tar.gz");
    const r = spawnSync(tar, ["-czf", archive, "-C", base, "bundle-2.0.0"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
    const latest = (sha256) => join(base, `latest-${sha256.slice(0, 4)}.json`);
    const write = (sha256) => {
      const f = latest(sha256);
      writeFileSync(f, JSON.stringify({ schema: 1, version: "2.0.0", releases: [{ platform: process.platform, arch: process.arch, url: "btwin-2.0.0.tar.gz", sha256 }] }));
      return f;
    };
    const installRoot = join(base, "inst", "BrowserTwin");
    const home = join(base, "home");
    mkdirSync(home, { recursive: true });
    const hooks = { platform: devPlatform, installRoot, dataRoot: join(base, "data", "BrowserTwin"), restartDaemon: async () => "ok", runInstaller: (bin, args) => runInstaller(bin, Object.assign(args, { home })) };
    const bad = io();
    assert.equal(await runUpgrade(["--from", write("0".repeat(64))], bad.io, hooks), 1);
    assert.match(bad.out.stderr, /checksum mismatch/);
    assert.equal(existsSync(installRoot), false, "nothing installed after a bad checksum");
    const good = io();
    assert.equal(await runUpgrade(["--from", write(sha)], good.io, hooks), 0, good.out.stderr);
    assert.ok(existsSync(join(installRoot, "2.0.0", "wwt-bundle.json")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("0.1.0-beta.6 is a new version for a 0.1.0-beta.5 install: installed, then up to date", async () => {
  // every build was called 0.1.0-beta.5, so installs could not be told apart by name
  const { PRODUCT_VERSION } = await import(pathToFileURL(join(root, "packages", "cli", "dist", "version.js")).href);
  assert.equal(PRODUCT_VERSION, JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version);
  assert.equal(compareVersions(PRODUCT_VERSION, "0.1.0-beta.5"), 1, "this build is newer than every beta.5 install");
  assert.equal(compareVersions("0.1.0-beta.6", "0.1.0-beta.5"), 1);
  assert.equal(compareVersions("0.1.0-beta.5", "0.1.0-beta.6"), -1);
  const base = mkdtempSync(join(tmpdir(), "wwt-up-b6-"));
  try {
    const installRoot = join(base, "inst", "BrowserTwin");
    const home = join(base, "home");
    mkdirSync(home, { recursive: true });
    const b5 = await makeBundle(base, "0.1.0-beta.5");
    const b6 = await makeBundle(base, "0.1.0-beta.6");
    const hooks = { platform: devPlatform, installRoot, dataRoot: join(base, "data", "BrowserTwin"), restartDaemon: async () => "daemon restarted", runInstaller: (bin, args) => runInstaller(bin, Object.assign(args, { home })) };
    const first = io();
    assert.equal(await runUpgrade(["--from", b5], first.io, hooks), 0, first.out.stderr);
    const up = io();
    assert.equal(await runUpgrade(["--from", b6], up.io, hooks), 0, up.out.stderr);
    assert.match(up.out.stdout, /Installed 0\.1\.0-beta\.6 \(was 0\.1\.0-beta\.5\)/);
    assert.equal(JSON.parse(readFileSync(join(installRoot, "install.json"), "utf8")).version, "0.1.0-beta.6");
    assert.ok(existsSync(join(installRoot, "0.1.0-beta.5")), "beta.5 kept for rollback");
    const again = io();
    assert.equal(await runUpgrade(["--from", b6], again.io, hooks), 0);
    assert.match(again.out.stdout, /Already up to date/);
    // an older bundle is not installed over the newer one without --force
    const older = io();
    await runUpgrade(["--from", b5], older.io, hooks);
    assert.equal(JSON.parse(readFileSync(join(installRoot, "install.json"), "utf8")).version, "0.1.0-beta.6");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a failed install shows its reason on the first line", async () => {
  const output = "kept C:\\x\\wwt-lite: C:\\x\\BrowserTwin already exists (not merged)\ninstall failed: cannot install 0.1.0-beta.5 again over itself: btwin.exe (800) started this install\n";
  assert.equal(installerFailure(output).split("\n")[0], "cannot install 0.1.0-beta.5 again over itself: btwin.exe (800) started this install");
  assert.match(installerFailure(output), /kept .*not merged/, "the progress lines stay, after the reason");
  assert.equal(installerFailure("odd failure\n"), "odd failure");
  const base = mkdtempSync(join(tmpdir(), "wwt-up-fail-"));
  try {
    const v1 = await makeBundle(base, "1.0.0");
    const out = io();
    const hooks = { platform: devPlatform, installRoot: join(base, "inst", "BrowserTwin"), dataRoot: join(base, "data", "BrowserTwin"), restartDaemon: async () => "ok", runInstaller: () => ({ status: 1, output }) };
    assert.equal(await runUpgrade(["--from", v1], out.io, hooks), 1);
    // the first line of the error (a development source prints its WARNING line before it)
    assert.equal(out.out.stderr.split("\n").find((l) => l.startsWith("btwin upgrade: ")), "btwin upgrade: installer failed: cannot install 0.1.0-beta.5 again over itself: btwin.exe (800) started this install");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
