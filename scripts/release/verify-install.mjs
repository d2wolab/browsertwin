#!/usr/bin/env node
/**
 * End-to-end check of install → use → uninstall in a TEMPORARY root (fake home, fake install
 * root, fake data root). Nothing outside the temp folder is touched: no PATH or registry
 * change, no real agent skill folder, no real data root.
 *
 *   node scripts/release/verify-install.mjs [--bundle <dir>] [--rebuild] [--keep-temp]
 *        [--with-chrome] [--daemon dev|real] [--script "<js>"] [--retention keep|deleteOnUninstall|both]
 *        [--with-menubar]
 *
 * For each retention mode:
 *  1. install with the bundle's own Node (`node/node install/install.mjs install ...`);
 *  2. check layout (version folder, `current`, skill folders, state file);
 *  3. `wwt-browser nodejs` with a script on stdin (starts the daemon through `wwt-browserd`);
 *  4. uninstall through the installed copy (it re-launches itself from a temp copy), which also
 *     stops the daemon processes that live inside the install root;
 *  5. check that no program traces are left, and that profiles survive only for `keep`.
 *
 * `--installer <file>` (a real Inno Setup / pkg installer) is NOT run here: running it changes
 * the registry/PATH.
 *
 * @module
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildBundle } from "./build-bundle.mjs";
import { findBrandViolations } from "./brand.mjs";
import { buildRoot, parseArgs, productVersion, target } from "./lib.mjs";
import { processesUnder, stopProcessesUnder } from "./procs.mjs";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, ...opts });
}

/** Counts files and links (empty folders such as ~/.agents/skills are left alone on purpose). */
function walkCount(dir) {
  let n = 0;
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (lstatSync(p).isDirectory() && !lstatSync(p).isSymbolicLink()) walk(p);
      else n += 1;
    }
  };
  if (existsSync(dir)) walk(dir);
  return n;
}

async function waitForResult(file, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (existsSync(file)) {
      try {
        const r = JSON.parse(readFileSync(file, "utf8"));
        if (!r.ok) console.log(`  uninstall error: ${r.error}`);
        return r.ok === true;
      } catch {
        /* still being written */
      }
    }
    await new Promise((res) => setTimeout(res, 300));
  }
  return false;
}

async function cycle(bundleDir, retention, args, { oneFolder = false } = {}) {
  const t = target();
  const base = mkdtempSync(join(tmpdir(), "wwt-verify-"));
  const installRoot = join(base, "install", "BrowserTwin");
  // oneFolder: the macOS layout, program and data in one folder (the uninstall must keep the data)
  const dataRoot = oneFolder ? installRoot : join(base, "data", "BrowserTwin");
  const home = join(base, "home");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(base, "install"), { recursive: true });
  console.log(`\n== retention=${retention}${oneFolder ? ", one folder" : ""} (temp root ${base})`);
  const bundledNode = join(bundleDir, "node", t.node);
  const roots = ["--install-root", installRoot, "--data-root", dataRoot, "--home", home];
  const serverName = `verify-${process.pid}-${Date.now().toString(36)}`.toLowerCase();
  let ok = true;
  try {
    // 1. install (bundled Node runs the installer: the path users have without any tool)
    const inst = run(bundledNode, [join(bundleDir, "install", "install.mjs"), "install", ...roots, "--setup", "no", "--skill-targets", "agents,claude"]);
    ok = check("install exits 0", inst.status === 0, inst.status === 0 ? "" : inst.stderr || inst.stdout) && ok;
    if (inst.status !== 0) return false;

    // 2. layout
    const version = productVersion();
    const cli = join(installRoot, "current", t.cli);
    ok = check("version folder installed", existsSync(join(installRoot, version, "wwt-bundle.json"))) && ok;
    ok = check("current link points to it", lstatSync(join(installRoot, "current")).isSymbolicLink() && existsSync(cli)) && ok;
    ok = check("skill installed (agents)", existsSync(join(home, ".agents", "skills", "btwin", "SKILL.md"))) && ok;
    ok = check("skill installed (claude)", existsSync(join(home, ".claude", "skills", "btwin", "SKILL.md"))) && ok;
    ok = check("install.json written", existsSync(join(installRoot, "install.json"))) && ok;
    // menu bar app (bundles built with --with-menubar, macOS)
    const appLink = join(home, "Applications", "BrowserTwin.app");
    const hasMenubar = t.platform === "darwin" && existsSync(join(bundleDir, "menubar", "BrowserTwin.app"));
    if (hasMenubar) {
      ok = check("menu bar app linked in ~/Applications", lstatSync(appLink, { throwIfNoEntry: false })?.isSymbolicLink() === true && existsSync(join(appLink, "Contents", "Info.plist"))) && ok;
      const env0 = { ...process.env, WWT_DATA_ROOT: dataRoot };
      for (const k of ["WWT_DAEMON_BIN", "WWT_DAEMON_ENTRY", "WWT_MENUBAR_CLI"]) delete env0[k];
      const pr = run(join(appLink, "Contents", "MacOS", "wwt-lite-menubar"), ["--print-state"], { env: env0 });
      let st;
      try {
        st = JSON.parse(pr.stdout);
      } catch {
        st = undefined;
      }
      const real = (p) => (p ? realpathSync(p) : "");
      ok = check("menu bar app finds the installed CLI and daemon", !!st && real(st.cli?.command).startsWith(realpathSync(installRoot)) && real(st.daemonProgram?.command).startsWith(realpathSync(installRoot)), st ? `${st.cli?.command} | ${st.daemon?.state}` : (pr.stderr || pr.stdout).slice(0, 160)) && ok;
    }

    // 3. use: script on stdin
    const env = { ...process.env, WWT_DATA_ROOT: dataRoot };
    delete env.WWT_DAEMON_BIN;
    delete env.WWT_DAEMON_ENTRY;
    const script = args.script ?? "console.log('wwt-verify:' + (typeof taskSpace) + ':' + (1 + 1));";
    const ver = run(cli, ["--version"], { env });
    ok = check("installed CLI runs (--version)", ver.status === 0 && /btwin/.test(ver.stdout), ver.stdout.split("\n")[0]) && ok;
    const sk = run(cli, ["skill"], { env });
    ok = check("`skill` prints the rendered guide", sk.status === 0 && /btwin usage guide/.test(sk.stdout) && /end of guide/.test(sk.stdout) && /btwin nodejs/.test(sk.stdout) && findBrandViolations(sk.stdout).length === 0, sk.stdout.split("\n")[0]) && ok;
    let r = run(cli, [`--server-name=${serverName}`, "nodejs"], { env, input: script, timeout: 60_000 });
    if (r.status !== 0) r = run(cli, [`--server-name=${serverName}`, "nodejs"], { env, input: script, timeout: 60_000 }); // cold start under load: one retry
    ok = check("`nodejs` runs a stdin script", r.status === 0 && /wwt-verify:/.test(r.stdout + r.stderr), `${(r.stdout + r.stderr).trim().slice(0, 120)} (exit ${r.status})`) && ok;

    if (args.chromeScript) {
      // real Chrome from the installed location: temp profile (inside the temp data root), small window, lock held by the caller
      const cenv = { ...env, WWT_WINDOW_SIZE: "640x400" };
      const c = run(cli, [`--server-name=${serverName}`, "nodejs"], { env: cenv, input: args.chromeScript, timeout: 120_000 });
      ok = check("installed bundle drives real Chrome (temp profile)", c.status === 0 && /chrome:true/.test(c.stdout + c.stderr), `${(c.stdout + c.stderr).trim().slice(0, 160)} (exit ${c.status})`) && ok;
    }

    // seed user data
    mkdirSync(join(dataRoot, "profiles", "verify-profile", "Default"), { recursive: true });
    writeFileSync(join(dataRoot, "profiles", "verify-profile", "Default", "marker.txt"), "x");
    writeFileSync(join(dataRoot, "config.json"), JSON.stringify({ retention }));

    // 4. uninstall through the installed copy
    const installedNode = join(installRoot, "current", "node", t.node);
    // deleteOnUninstall deletes only when confirmed; no terminal here, so --yes confirms it
    const confirm = retention === "deleteOnUninstall" ? ["--yes"] : [];
    const un = run(installedNode, [join(installRoot, "current", "install", "install.mjs"), "uninstall", ...roots, ...confirm], { timeout: 120_000 });
    ok = check("uninstall started", un.status === 0, un.status === 0 ? "" : un.stderr || un.stdout) && ok;
    const resultFile = /result: (.+)/.exec(un.stdout)?.[1]?.trim();
    ok = check("background uninstall finished ok", resultFile ? await waitForResult(resultFile) : false) && ok;

    // 5. traces
    if (oneFolder) {
      const left = existsSync(installRoot) ? readdirSync(installRoot).sort() : [];
      ok = check("program files gone, data left (one folder)", !existsSync(join(installRoot, version)) && !existsSync(join(installRoot, "current")) && !existsSync(join(installRoot, "install.json")), left.join(", ")) && ok;
    } else ok = check("install root is gone", !existsSync(installRoot)) && ok;
    ok = check("skill folders are gone", !existsSync(join(home, ".agents", "skills", "btwin")) && !existsSync(join(home, ".claude", "skills", "btwin"))) && ok;
    if (retention === "keep") {
      ok = check("profile kept", existsSync(join(dataRoot, "profiles", "verify-profile", "Default", "marker.txt"))) && ok;
      ok = check("run files removed", !existsSync(join(dataRoot, "run"))) && ok;
    } else {
      ok = check("profile and data root removed", !existsSync(dataRoot)) && ok;
    }
    ok = check("nothing else left in the fake home", walkCount(home) === 0, `${walkCount(home)} files`) && ok;
    // the uninstall stops the daemon of the install (and its Chrome); nothing may keep running
    const left = processesUnder(base);
    ok = check("no process left running from the temp folder", left.length === 0, left.map((p) => p.pid).join(" ")) && ok;
  } finally {
    const stopped = await stopProcessesUnder(base);
    if (stopped.length) console.log(`note: stopped ${stopped.length} leftover process(es) of ${base}`);
    if (!args.keepTemp) {
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (e) {
        console.log(`note: could not remove temp ${base}: ${e.message}`);
      }
    } else console.log(`kept ${base}`);
  }
  return ok;
}

async function main() {
  const a = parseArgs(process.argv.slice(2), ["rebuild", "keep-temp", "with-chrome", "with-menubar"]);
  if (a.installer) {
    console.log(`SKIP  --installer ${a.installer}: running a real installer changes PATH/registry; needs user approval`);
  }
  let bundleDir = a.bundle;
  if (!bundleDir) {
    const t = target();
    const candidate = join(buildRoot, "package", t.bundleName(productVersion()));
    if (a.rebuild || !existsSync(join(candidate, "wwt-bundle.json"))) {
      bundleDir = (await buildBundle({ daemon: a.daemon, withMenubar: a.withMenubar === true })).dir;
    } else bundleDir = candidate;
  }
  console.log(`bundle: ${bundleDir}`);
  const chromeScript = a.withChrome
    ? 'const t = await taskSpace("wwt-verify"); const p = t.page("p1"); await p.goto("data:text/html,<title>wwt-ok</title><h1>wwt-ok</h1>"); const s = await p.snapshot(); console.log("chrome:" + String(s).includes("wwt-ok")); await t.finish({ keep: [] });'
    : undefined;
  const modes = a.retention && a.retention !== "both" ? [a.retention] : ["keep", "deleteOnUninstall"];
  for (const m of modes) {
    if (chromeScript && m === modes[0]) {
      const { withRealBrowserLock } = await import("../../test/lib/realbrowser-lock.mjs");
      await withRealBrowserLock({ owner: "verify-install", timeoutMs: 30 * 60_000 }, () => cycle(bundleDir, m, { ...a, chromeScript }));
    } else await cycle(bundleDir, m, a);
  }
  // macOS keeps program and data in one folder: an uninstall there must keep the profiles
  if (process.platform === "darwin" && modes.includes("keep")) await cycle(bundleDir, "keep", a, { oneFolder: true });
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main();
