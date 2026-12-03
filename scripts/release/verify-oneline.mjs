#!/usr/bin/env node
/**
 * End-to-end check of the one-line install against a local static server on
 * 127.0.0.1 that serves the release folder (`dist/release`: SHA256SUMS, archive, install.sh).
 * Everything is installed into a TEMPORARY root (fake home, install root, data root).
 *
 *   node scripts/release/verify-oneline.mjs [--release dist/release] [--keep-temp]
 *
 * SHA256SUMS is signed here with a THROWAWAY key (never a release key), trusted through
 * BTWIN_EXTRA_RELEASE_KEY; the Apple Team ID check runs only when the bundle was signed in this run
 * (WWT_MAC_APP_CERT set), else BTWIN_ALLOW_UNSIGNED=macos-team.
 *
 * Routes of the local server:
 *   /good/...      the release folder as built, with SHA256SUMS.sig
 *   /bad-sum/...   SHA256SUMS carries a wrong hash for the archive, the signature is the good one (refused: signature)
 *   /bad-file/...  same SHA256SUMS, but the archive has one extra byte (refused: checksum)
 *   /unsigned/...  no SHA256SUMS.sig (refused)
 *
 * Checks: install via `curl | sh`; layout (current, ~/.local/bin link, menu bar app link, install.json
 * with updateBase); re-run = update; `--no-menubar` removes the app link; `btwin upgrade` from
 * the recorded BASE with the same verification; `--no-skills` (kept across re-runs and upgrade); both
 * tampered and unsigned cases fail and install nothing; non-https BASE is refused;
 * `--uninstall` through the script leaves no traces.
 *
 * macOS only for now (install.ps1 is checked on Windows).
 *
 * @module
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs, repoRoot, target } from "./lib.mjs";
import { processesUnder, stopProcessesUnder } from "./procs.mjs";
import { signSums } from "./release-keys.mjs";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

/** Serves `dir` under /good, /bad-sum, /bad-file, /unsigned on 127.0.0.1; `sig` is SHA256SUMS.sig of the good SHA256SUMS. */
function serve(dir, sig) {
  const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8");
  const badSums = sums.replace(/^([0-9a-f]{64})(  (?:btwin|wwt-lite)-.*\.(?:tar\.gz|zip))$/gm, (_, h, rest) => `${h.slice(0, -1)}${h.endsWith("0") ? "1" : "0"}${rest}`);
  const server = createServer((req, res) => {
    const m = /^\/(good|bad-sum|bad-file|unsigned)\/([A-Za-z0-9._+-]+)$/.exec(new URL(req.url, "http://x").pathname);
    if (!m) return res.writeHead(404).end();
    const [, mode, name] = m;
    if (name === "SHA256SUMS") return res.writeHead(200, { "content-type": "text/plain" }).end(mode === "bad-sum" ? badSums : sums);
    if (name === "SHA256SUMS.sig") return mode === "unsigned" ? res.writeHead(404).end() : res.writeHead(200).end(sig);
    const file = join(dir, name);
    if (!existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/octet-stream" });
    const s = createReadStream(file);
    if (mode === "bad-file" && /\.(tar\.gz|zip)$/.test(name)) {
      s.on("end", () => res.end(Buffer.from([0])));
      s.pipe(res, { end: false });
    } else s.pipe(res);
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

function roots(base, name) {
  // the macOS layout: program and data in one folder (what install.sh uses by default)
  const installRoot = join(base, name, "inst", "BrowserTwin");
  const r = { home: join(base, name, "home"), installRoot, dataRoot: installRoot };
  mkdirSync(r.home, { recursive: true });
  mkdirSync(join(base, name, "inst"), { recursive: true });
  return r;
}

/** Trust settings for the throwaway key (set in main). */
const trustEnv = {};

function envFor(r, extra = {}) {
  const env = { ...process.env, WWT_INSTALL_ROOT: r.installRoot, WWT_INSTALL_HOME: r.home, WWT_DATA_ROOT: r.dataRoot, ...trustEnv, ...extra };
  for (const k of ["WWT_INSTALL_BASE", "WWT_NO_MENUBAR", "WWT_UPDATE_SOURCE", "WWT_DAEMON_BIN", "WWT_DAEMON_ENTRY", "WWT_ALLOW_UNSIGNED", "WWT_EXTRA_RELEASE_KEY"]) if (!(k in extra)) delete env[k];
  for (const k of ["BTWIN_ALLOW_UNSIGNED", "BTWIN_EXTRA_RELEASE_KEY"]) if (!(k in trustEnv) && !(k in extra)) delete env[k];
  return env;
}

/** Async spawn: the local server lives in this process, so spawnSync would deadlock it. */
function runAsync(cmd, args, opts = {}) {
  return new Promise((done) => {
    const c = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => c.kill("SIGKILL"), opts.timeout ?? 600_000);
    c.on("close", (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr });
    });
  });
}

/** `curl -fsSL <url>/install.sh | sh [-s -- args]` */
async function oneLine(scriptUrl, env, args = []) {
  const tail = args.length ? ` -s -- ${args.join(" ")}` : "";
  // detached: a new session without a terminal, so a --purge prompt never waits for typing here
  const r = await runAsync("/bin/sh", ["-c", `curl -fsSL "$WWT_SCRIPT_URL" | sh${tail}`], { env: { ...env, WWT_SCRIPT_URL: scriptUrl }, detached: true });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const isLink = (p) => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() === true;
const state = (r) => JSON.parse(readFileSync(join(r.installRoot, "install.json"), "utf8"));

async function main() {
  const a = parseArgs(process.argv.slice(2), ["keep-temp"]);
  const t = target();
  if (t.platform !== "darwin") {
    console.log("SKIP  verify-oneline runs install.sh on macOS; check install.ps1 on Windows by hand");
    return 0;
  }
  const release = resolve(a.release ?? join(repoRoot, "dist", "release"));
  for (const f of ["SHA256SUMS", "install.sh"]) if (!existsSync(join(release, f))) throw new Error(`${join(release, f)} missing: run node scripts/release/package.mjs first`);
  const sums = readFileSync(join(release, "SHA256SUMS"), "utf8");
  // install.sh takes btwin-…, else the 0.1.0-beta.1 name wwt-lite-…
  const archive = new RegExp(`^([0-9a-f]{64})  (btwin-mac-${t.arch}\\.tar\\.gz)$`, "m").exec(sums) ?? new RegExp(`^([0-9a-f]{64})  (wwt-lite-mac-${t.arch}\\.tar\\.gz)$`, "m").exec(sums);
  if (!archive) throw new Error(`SHA256SUMS has no btwin-mac-${t.arch}.tar.gz`);
  const version = readFileSync(join(release, "VERSION"), "utf8").trim();
  check("VERSION is listed in SHA256SUMS", new RegExp(`^${createHash("sha256").update(readFileSync(join(release, "VERSION"))).digest("hex")}  VERSION$`, "m").test(sums), version);
  check("SHA256SUMS matches the archive on disk", createHash("sha256").update(readFileSync(join(release, archive[2]))).digest("hex") === archive[1], archive[2]);
  const hasMenubar = spawnSync("tar", ["-tzf", join(release, archive[2])], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout.includes("/menubar/BrowserTwin.app/");

  const base = mkdtempSync(join(tmpdir(), "wwt-oneline-"));
  // throwaway signing key for this run (the public half is trusted through BTWIN_EXTRA_RELEASE_KEY)
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  const pubFile = join(base, "test-release-key.pub.pem");
  writeFileSync(pubFile, publicKey.export({ format: "pem", type: "spki" }));
  trustEnv.BTWIN_EXTRA_RELEASE_KEY = pubFile;
  if (!process.env.WWT_MAC_APP_CERT) trustEnv.BTWIN_ALLOW_UNSIGNED = "macos-team"; // unsigned local build
  const { server, url } = await serve(release, signSums(Buffer.from(sums), privateKey));
  console.log(`server ${url}  temp ${base}  version ${version}  menubar ${hasMenubar}`);
  try {
    // 1. fresh install
    const r = roots(base, "main");
    const good = `${url}/good`;
    let x = await oneLine(`${good}/install.sh`, envFor(r, { WWT_INSTALL_BASE: good }));
    check("curl | sh install exits 0", x.status === 0, x.status === 0 ? "" : x.out.trim().slice(-400));
    check("checksum verified before install", /checksum ok/.test(x.out));
    const cli = join(r.installRoot, "current", "btwin");
    check("version folder + current link", existsSync(join(r.installRoot, version, "wwt-bundle.json")) && isLink(join(r.installRoot, "current")));
    check("~/.local/bin/btwin and wwt-browser links (fake home)", isLink(join(r.home, ".local", "bin", "btwin")) && isLink(join(r.home, ".local", "bin", "wwt-browser")));
    check("entry skill in ~/.agents/skills (fake home)", existsSync(join(r.home, ".agents", "skills", "btwin", "SKILL.md")));
    if (hasMenubar) check("menu bar app installed by default", isLink(join(r.home, "Applications", "BrowserTwin.app")) && existsSync(join(r.home, "Applications", "BrowserTwin.app", "Contents", "Info.plist")));
    let st = existsSync(join(r.installRoot, "install.json")) ? state(r) : {};
    check("install.json records updateBase and menubar", st.updateBase === good && st.menubar === "yes", `${st.updateBase} ${st.menubar}`);
    const env = { ...process.env, WWT_DATA_ROOT: r.dataRoot };
    const ver = spawnSync(cli, ["--version"], { encoding: "utf8", env });
    check("installed CLI runs", ver.status === 0 && /btwin/.test(ver.stdout), (ver.stdout ?? "").split("\n")[0]);

    // 2. re-run = update path (same verification)
    x = await oneLine(`${good}/install.sh`, envFor(r, { WWT_INSTALL_BASE: good }));
    check("re-running the command works (update)", x.status === 0 && /checksum ok/.test(x.out) && existsSync(cli));

    // 3. opt-out
    x = await oneLine(`${good}/install.sh`, envFor(r, { WWT_INSTALL_BASE: good }), ["--no-menubar"]);
    st = state(r);
    check("--no-menubar: exits 0, no app link, no menubar folder", x.status === 0 && !existsSync(join(r.home, "Applications", "BrowserTwin.app")) && !lstatSync(join(r.home, "Applications", "BrowserTwin.app"), { throwIfNoEntry: false }) && !existsSync(join(r.installRoot, "current", "menubar")) && st.menubar === "no", x.status === 0 ? "" : x.out.slice(-300));

    // 3b. skills opt-out: removes our skill folder, the choice is kept on a plain re-run
    x = await oneLine(`${good}/install.sh`, envFor(r, { WWT_INSTALL_BASE: good }), ["--no-skills"]);
    check("--no-skills: skill folder removed, choice recorded", x.status === 0 && !existsSync(join(r.home, ".agents", "skills", "btwin")) && state(r).skillTargets === "none", x.status === 0 ? "" : x.out.slice(-300));
    x = await oneLine(`${good}/install.sh`, envFor(r, { WWT_INSTALL_BASE: good }));
    check("plain re-run keeps --no-skills and --no-menubar", x.status === 0 && !existsSync(join(r.home, ".agents", "skills", "btwin")) && state(r).menubar === "no");

    // 4. btwin upgrade from the recorded BASE (same SHA256SUMS check), keeps the opt-out
    const upEnv = { ...envFor(r), WWT_INSTALL_ROOT: r.installRoot, WWT_INSTALL_HOME: r.home };
    const server1 = `verify-oneline-${process.pid}`;
    let u = await runAsync(cli, [`--server-name=${server1}`, "upgrade", "--force"], { env: upEnv });
    check("`btwin upgrade --force` from updateBase", u.status === 0 && /Installed /.test(u.stdout), (u.stdout + u.stderr).trim().slice(-300));
    check("upgrade kept --no-menubar, --no-skills and updateBase", state(r).menubar === "no" && state(r).skillTargets === "none" && state(r).updateBase === good && !existsSync(join(r.home, "Applications", "BrowserTwin.app")));
    u = await runAsync(cli, [`--server-name=${server1}`, "upgrade"], { env: upEnv });
    check("`btwin upgrade` without --force: already up to date", u.status === 0 && /Already up to date/.test(u.stdout), u.stdout.trim());
    const before = statSync(join(r.installRoot, "install.json")).mtimeMs;
    u = await runAsync(cli, [`--server-name=${server1}`, "upgrade", "--force", "--from", `${url}/bad-sum`], { env: upEnv });
    check("upgrade with tampered SHA256SUMS fails (signature), nothing installed", u.status === 1 && /does not verify/.test(u.stderr) && statSync(join(r.installRoot, "install.json")).mtimeMs === before, u.stderr.trim().slice(0, 200));
    u = await runAsync(cli, [`--server-name=${server1}`, "upgrade", "--force", "--from", `${url}/unsigned`], { env: upEnv });
    check("upgrade from an unsigned SHA256SUMS fails, nothing installed", u.status === 1 && /not signed/.test(u.stderr) && statSync(join(r.installRoot, "install.json")).mtimeMs === before, u.stderr.trim().slice(0, 200));

    // 5. tampered: wrong checksum / changed archive -> exit 1, nothing installed
    for (const [mode, why] of [["bad-sum", /does not verify/], ["bad-file", /checksum mismatch/], ["unsigned", /not signed/]]) {
      const rb = roots(base, mode);
      const b = `${url}/${mode}`;
      x = await oneLine(`${b}/install.sh`, envFor(rb, { WWT_INSTALL_BASE: b }));
      check(`tampered (${mode}): exit 1 with ${why}`, x.status === 1 && why.test(x.out), x.out.trim().split("\n").slice(-4).join(" | "));
      check(`tampered (${mode}): nothing installed`, !existsSync(rb.installRoot) && readdirSync(rb.home).length === 0);
    }

    // 6. refused locations
    const rr = roots(base, "refused");
    x = await oneLine(`${good}/install.sh`, envFor(rr, { WWT_INSTALL_BASE: "http://example.invalid/wwt" }));
    check("non-https BASE refused", x.status === 1 && /must be an https/.test(x.out), x.out.trim());
    check("refused runs installed nothing", !existsSync(rr.installRoot));

    // 7. uninstall through the script (`| sh -s -- --uninstall`), nothing downloaded but the script.
    // Program and data share the folder (macOS): the signed-in profile must stay.
    const cookie = join(r.dataRoot, "profiles", "default", "Default", "Cookies");
    mkdirSync(dirname(cookie), { recursive: true });
    writeFileSync(cookie, "signed in");
    const un = await oneLine(`${good}/install.sh`, envFor(r, { WWT_INSTALL_BASE: good }), ["--uninstall"]);
    check("`sh -s -- --uninstall` exits 0", un.status === 0 && /was removed/.test(un.out), un.out.trim().slice(-300));
    check("uninstall keeps the signed-in profile (one folder)", existsSync(cookie) && readFileSync(cookie, "utf8") === "signed in");
    check("uninstall removed the program files", !existsSync(join(r.installRoot, version)) && !isLink(join(r.installRoot, "current")) && !existsSync(join(r.installRoot, "install.json")));
    // 7b. --purge without a terminal keeps it; --purge --yes deletes the whole folder
    x = await oneLine(`${good}/install.sh`, envFor(r, { WWT_INSTALL_BASE: good }));
    check("install again finds the profile", x.status === 0 && existsSync(cookie));
    x = await oneLine(`${good}/install.sh`, envFor(r, { WWT_INSTALL_BASE: good }), ["--uninstall", "--purge"]);
    check("--uninstall --purge with no terminal keeps the profile", x.status === 0 && existsSync(cookie), x.out.trim().slice(-200));
    x = await oneLine(`${good}/install.sh`, envFor(r, { WWT_INSTALL_BASE: good }));
    x = await oneLine(`${good}/install.sh`, envFor(r, { WWT_INSTALL_BASE: good }), ["--uninstall", "--purge", "--yes"]);
    check("--uninstall --purge --yes deletes profiles and the folder", x.status === 0 && !existsSync(r.installRoot), x.out.trim().slice(-200));
    const left = [];
    const walk = (d) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (lstatSync(p).isDirectory() && !isLink(p)) walk(p);
        else left.push(p);
      }
    };
    walk(r.home);
    check("no traces in the fake home; install root gone", left.length === 0 && !existsSync(r.installRoot), left.slice(0, 3).join(", "));
    // `btwin upgrade` started a daemon; the uninstalls stop it. Nothing may keep running.
    const running = processesUnder(base);
    check("no process left running from the temp folder", running.length === 0, running.map((p) => p.pid).join(" "));
  } finally {
    server.close();
    const stopped = await stopProcessesUnder(base);
    if (stopped.length) console.log(`note: stopped ${stopped.length} leftover process(es) of ${base}`);
    if (!a.keepTemp) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.log(`kept ${base}`);
  }
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  return failed.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = await main();
