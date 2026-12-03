/**
 * The engine with the product's own display off (`--no-display`), driven to the end
 * through the official channel only, the way an app that embeds the engine would: a real daemon and Chrome (own temp
 * data root and server name, 127.0.0.1 pages; a window opens, nothing is clicked on the screen, the mouse is not moved),
 * behind the real-browser lock.
 *
 *  1. display off: `bar.poll` says `display: false`; every layer state the daemon sends has no page bar and no
 *     hand-off card; no hand-off notification
 *  2. the agent hands off with a message (and waits) → the app sees it in `bar.poll` → the app gives back
 *     (`ownership.giveBack`) → the waiting script goes on by itself; the app's take over / stop work too
 *  3. (#6, the e2e case "Page action popup receipts") four fills and a select, the case's own steps, timed
 *     --rounds times with the change report on (default) and off: is the engine's report what makes them slow?
 *
 *   npm run build && node test/integration/embed-display-off.mjs [--rounds 20] [--out file.json]
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const imp = (p) => import(pathToFileURL(join(root, p)).href);
const { withRealBrowserLock, realBrowserLockPath, defaultDataRoot } = await imp("test/lib/realbrowser-lock.mjs");
// The lock is shared with every other session: take its path before WWT_DATA_ROOT points at this run's folder.
const LOCK_PATH = realBrowserLockPath(defaultDataRoot(process.env));
const { runWwt } = await imp("test/integration/lib/wwt.mjs");
const dataRoot = mkdtempSync(join(tmpdir(), "wwt-embed-off-"));
process.env.WWT_DATA_ROOT = dataRoot;
const { composeDaemon } = await imp("packages/daemon/dist/compose/daemon.js");
const { readDaemonConfig } = await imp("packages/daemon/dist/compose/config.js");
const { HostApiClient } = await imp("packages/hostapi-client/dist/index.js");
const opt = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const ROUNDS = Number(opt("rounds", 20));
const OUT = opt("out", undefined);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const srv = http.createServer((q, s) => (s.writeHead(200, { "content-type": "text/html; charset=utf-8" }), s.end(`<!doctype html><meta charset=utf-8><title>Home</title><body style="font:15px sans-serif"><h1>Home</h1><p>A fixture page.</p>`)));
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const results = { at: new Date().toISOString(), platform: process.platform, checks: [], timings: {} };
const check = (ok, what, detail) => {
  results.checks.push({ ok: !!ok, what, ...(ok ? {} : { detail }) });
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${ok || detail === undefined ? "" : " " + String(JSON.stringify(detail)).slice(0, 500)}`);
};
const until = async (fn, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(100);
  }
  return false;
};

/** The e2e case's own form and its timed steps (vendor/…/cases/page-action-latency.mjs), N rounds, report on or off. */
const fillScript = (spaceId, off) => `
${off ? 'process.env.WWT_ACTION_DIFF = "0";' : ""}
const t = await taskSpace(${spaceId});
const page = (await t.pages())[0];
const times = [];
for (let r = 0; r < ${ROUNDS}; r++) {
  await page.evaluate(() => {
    document.getElementById("action-latency-form")?.remove();
    const form = document.createElement("form");
    form.id = "action-latency-form";
    form.style.cssText = "position:fixed;left:20px;top:80px;width:360px;background:white;z-index:1000";
    form.innerHTML = ['<input id="al-name">', '<input id="al-email">', '<select id="al-country"><option value="">--</option><option value="us">US</option></select>', '<input type="checkbox" id="al-newsletter">', '<textarea id="al-message"></textarea>', '<input id="al-extra">'].join("");
    document.body.append(form);
  });
  const startedAt = Date.now();
  await page.fill("#al-name", "Ada");
  await page.fill("#al-email", "ada@example.com");
  await page.selectOption("#al-country", "us");
  await page.fill("#al-message", "hello");
  await page.fill("#al-extra", "x");
  times.push(Date.now() - startedAt);
}
console.log("::times::" + JSON.stringify(times));`;

await withRealBrowserLock({ path: LOCK_PATH, owner: "embed display off", timeoutMs: 60 * 60_000 }, async () => {
  const serverName = `wwt-embed-off-${process.pid}`;
  const config = { ...readDaemonConfig([`--server-name=${serverName}`, "--no-display"], process.env), windowSize: { width: 900, height: 700 }, chromeIdleMs: 0 };
  check(config.display === false, "--no-display turns the product's display off");
  const d = await composeDaemon({ config, log: () => {} });
  const wwt = (args, o = {}) => runWwt([`--server-name=${serverName}`, ...args], { env: { ...process.env }, timeoutMs: 300_000, ...o });
  let app;
  try {
    const setup = await wwt(["nodejs"], { stdin: `const t = await taskSpace("embed display off"); const p = t.page("p1"); await p.goto(${JSON.stringify(base + "/")}); console.log("SPACE", t.spaceId);` });
    const spaceId = Number(/SPACE (\d+)/.exec(setup.stdout)?.[1]);
    if (!spaceId) throw new Error(setup.stdout + setup.stderr);
    const space = () => d.host.store.get(spaceId);
    // what the daemon sends to the page layer and the notifications it raises, from now on
    const bridge = d.ui.get(config.profileId)?.bridge;
    const layerStates = [];
    const notes = [];
    if (bridge) {
      const layer = bridge.layer.bind(bridge);
      bridge.layer = (t, st) => (layerStates.push(st), layer(t, st));
      const notify = bridge.notify.bind(bridge);
      bridge.notify = (...a) => (notes.push(a), notify(...a));
    }
    check(!!bridge, "the extension is up (the page layer is drawn)");

    // the app, connected the way an embedding app is (its own server name; no window of its own)
    app = await HostApiClient.connect({ serverName, launch: false });
    await app.call("spaces.subscribe", {});
    const poll0 = await app.call("bar.poll", {});
    check(poll0.display === false, "bar.poll says display: false", Object.keys(poll0));

    // 2. hand-off with a message; the agent waits
    const MESSAGE = "휴대폰으로 받은 번호를 넣어 주세요";
    const waiting = wwt(["nodejs"], { stdin: `const t = await taskSpace(${spaceId}); const r = await t.handOff({ message: ${JSON.stringify(MESSAGE)}, wait: 120000 }); console.log("::resumed::" + JSON.stringify({ r, at: Date.now() }));` });
    let seen;
    const t0 = Date.now();
    let seq = poll0.seq;
    while (!seen && Date.now() - t0 < 20_000) {
      const r = await app.call("bar.poll", { seq, waitMs: 3000 });
      seq = r.seq;
      seen = r.spaces.find((s) => s.id === spaceId && s.ownership === "agentDelegatedToUser" && s.handOff?.message === MESSAGE);
    }
    check(!!seen, "the app sees the hand-off and its message in bar.poll", seen);
    await sleep(1500);
    check(space()?.ownership === "agentDelegatedToUser", "the waiting script does not take control back");
    const handoffLayers = layerStates.filter((s) => s.mode === "user");
    check(handoffLayers.length > 0 && handoffLayers.every((s) => s.bar === false && !("handoff" in s)), "display off: the layer gets no bar and no hand-off card", handoffLayers.slice(-2));
    check(layerStates.every((s) => s.bar !== true), "display off: no layer state ever asks for the page bar", layerStates.filter((s) => s.bar === true).slice(0, 2));
    check(notes.length === 0, "display off: no hand-off notification", notes);
    const gaveAt = Date.now();
    const back = await app.call("ownership.giveBack", { spaceId, bar: true });
    check(back.ownership === "agent", "the app gives control back (ownership.giveBack)", back);
    const r1 = await waiting;
    const m1 = /::resumed::(.*)/.exec(r1.stdout);
    const res1 = m1 ? JSON.parse(m1[1]) : undefined;
    check(res1?.r?.control === "agent", "the waiting script went on by itself after the app's give-back", res1 ?? (r1.stdout + r1.stderr).slice(-600));
    if (res1) results.timings.resumeAfterGiveBackMs = res1.at - gaveAt;
    check(space()?.handOff === undefined, "the message is gone once the agent has control");
    await app.call("control.ack", { spaceId });
    const take = await app.call("ownership.takeOver", { spaceId, bar: true });
    check(take.ownership === "agentDelegatedToUser", "the app's take over", take);
    await app.call("ownership.giveBack", { spaceId, bar: true });
    const stop = await app.call("task.stop", { spaceId });
    check(stop.ownership === "agentDelegatedToUser", "the app's stop", stop);
    await app.call("ownership.giveBack", { spaceId, bar: true });

    // 3. the popup receipts case's timed fills, report on and off (alternating, twice each)
    const runs = { on: [], off: [] };
    for (const off of [false, true, false, true]) {
      const r = await wwt(["nodejs"], { stdin: fillScript(spaceId, off) });
      const m = /::times::(.*)/.exec(r.stdout);
      if (!m) {
        check(false, `fill rounds (${off ? "off" : "on"})`, (r.stdout + r.stderr).slice(-600));
        continue;
      }
      runs[off ? "off" : "on"].push(...JSON.parse(m[1]));
    }
    const q = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))];
    for (const k of ["on", "off"]) if (runs[k].length) results.timings[`fills_${k}`] = { n: runs[k].length, p50: q(runs[k], 0.5), p95: q(runs[k], 0.95), max: Math.max(...runs[k]), over250: runs[k].filter((x) => x >= 250).length };
    console.log("fills (ms)", JSON.stringify(results.timings));
    check(runs.on.length > 0 && runs.off.length > 0, "fill rounds ran with the report on and off");
  } catch (e) {
    check(false, "run", String(e?.stack ?? e));
  } finally {
    app?.close?.();
    await d.close().catch(() => {});
    srv.close();
    await sleep(800);
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(dataRoot, { recursive: true, force: true });
        break;
      } catch {
        await sleep(500);
      }
    }
  }
});
const failed = results.checks.filter((c) => !c.ok);
console.log(`${results.checks.length - failed.length}/${results.checks.length} passed`);
if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);
