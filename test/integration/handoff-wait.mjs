/**
 * Hand-off with a message, and going on by itself once the person gives control back.
 *
 *  1. `task.handOff({ message, wait })`: the message is kept on the space and painted in the page layer (screenshot);
 *     the person gives control back with the bar's button → the waiting script goes on by itself.
 *  2. `task.handOff()` with no message: the default text (screenshot); the person leaves the sign-in page → the
 *     "you left the sign-in page" line (screenshot); the app gives control back → a background `btwin wait-control`
 *     exits 0.
 *  The agent never takes control back in any of these.
 *
 *   node test/integration/handoff-wait.mjs [--shots <dir>] [--out file.json]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const { withRealBrowserLock, realBrowserLockPath, defaultDataRoot } = await import(pathToFileURL(join(root, "test/lib/realbrowser-lock.mjs")).href);
// The lock is shared with every other session: take its path before WWT_DATA_ROOT points at this run's folder.
const LOCK_PATH = realBrowserLockPath(defaultDataRoot(process.env));
const { runWwt } = await import(pathToFileURL(join(here, "lib/wwt.mjs")).href);
const dataRoot = mkdtempSync(join(tmpdir(), "wwt-handoff-wait-"));
process.env.WWT_DATA_ROOT = dataRoot;
const { composeDaemon } = await import(pathToFileURL(join(root, "packages/daemon/dist/compose/daemon.js")).href);
const { readDaemonConfig } = await import(pathToFileURL(join(root, "packages/daemon/dist/compose/config.js")).href);
const opt = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const SHOTS = opt("shots", join(here, "results", "handoff-wait-shots"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const page = (title) => `<!doctype html><meta charset=utf-8><title>${title}</title><body style="margin:0;font:15px sans-serif;background:#f4f6f8">
<div style="padding:40px"><h1>${title}</h1><p>A fixture page.</p><input placeholder="user name" style="font-size:16px;padding:6px"></div>`;
const srv = http.createServer((q, s) => (s.writeHead(200, { "content-type": "text/html; charset=utf-8" }), s.end(page(q.url.startsWith("/login") ? "Sign in" : "Home"))));
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;

const results = { at: new Date().toISOString(), failures: [], timings: {} };
const check = (ok, what, detail) => {
  if (!ok) results.failures.push({ what, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${ok || detail === undefined ? "" : " " + JSON.stringify(detail)}`);
};
const until = async (fn, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(100);
  }
  return false;
};

await withRealBrowserLock({ path: LOCK_PATH, owner: "handoff-wait", timeoutMs: 60 * 60_000 }, async () => {
  const serverName = `wwt-hw-${process.pid}`;
  const config = { ...readDaemonConfig([`--server-name=${serverName}`], process.env), windowSize: { width: 900, height: 700 }, chromeIdleMs: 0 };
  const d = await composeDaemon({ config, log: () => {} });
  const wwt = (args, o = {}) => runWwt([`--server-name=${serverName}`, ...args], { env: { ...process.env }, timeoutMs: 180_000, ...o });
  mkdirSync(SHOTS, { recursive: true });
  try {
    const setup = await wwt(["nodejs"], { stdin: `const t = await taskSpace("handoff-wait"); const p = t.page("p1"); await p.goto(${JSON.stringify(base + "/login")}); console.log("SPACE", t.spaceId);` });
    const spaceId = Number(/SPACE (\d+)/.exec(setup.stdout)?.[1]);
    if (!spaceId) throw new Error(setup.stdout + setup.stderr);
    const space = () => d.host.store.get(spaceId);
    const mux = d.chrome.get(config.profileId).mux;
    const controls = [];
    d.host.store.events.on("control", (e) => controls.push({ to: e.to, by: e.by, source: e.source }));
    const s = await mux.internalSession(space().activeTargetId);
    const shot = async (name) => {
      await sleep(700);
      const { data } = await s.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
    };
    const vp = (await s.send("Runtime.evaluate", { expression: "({ w: innerWidth, h: innerHeight })", returnByValue: true })).result.value;

    // 1. message + wait; the bar gives control back
    const MESSAGE = "은행 사이트에 로그인해 주세요.\n휴대폰으로 받은 인증번호도 입력해 주세요.";
    const waiting = wwt(["nodejs"], {
      stdin: `const t = await taskSpace(${spaceId}); const r = await t.handOff({ message: ${JSON.stringify(MESSAGE)}, wait: 120000 });
console.log("::resumed::" + JSON.stringify({ r, at: Date.now(), title: await (await t.pages())[0].title() }));`,
    });
    check(await until(() => space()?.ownership === "agentDelegatedToUser"), "handOff({ message, wait }) gives the person control");
    check(space()?.handOff?.message === MESSAGE, "the message is kept on the space as given", space()?.handOff);
    await shot("1-handoff-message");
    await sleep(1500);
    check(space()?.ownership === "agentDelegatedToUser", "the waiting script does not take control back");
    // the bar is centred at the bottom; click across it until its give-back button acts
    let gaveAt = 0;
    for (let x = vp.w / 2 - 60; x < vp.w / 2 + 330 && space().ownership !== "agent"; x += 12) {
      await mux.callNow("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: vp.h - 38 }, s.sessionId);
      await mux.callNow("Input.dispatchMouseEvent", { type: "mousePressed", x, y: vp.h - 38, button: "left", buttons: 1, clickCount: 1 }, s.sessionId);
      await mux.callNow("Input.dispatchMouseEvent", { type: "mouseReleased", x, y: vp.h - 38, button: "left", buttons: 0, clickCount: 1 }, s.sessionId);
      gaveAt = Date.now();
      await sleep(250);
    }
    check(space().ownership === "agent" && controls.at(-1)?.source === "window-button", "the bar's button gives control back (window-button)", controls.at(-1));
    const r1 = await waiting;
    const m1 = /::resumed::(.*)/.exec(r1.stdout);
    const res1 = m1 ? JSON.parse(m1[1]) : undefined;
    check(res1?.r?.control === "agent" && res1.title === "Sign in", "the waiting script went on by itself after the give-back", res1 ?? (r1.stdout + r1.stderr).slice(-600));
    if (res1) results.timings.resumeAfterGiveBackMs = res1.at - gaveAt;
    check(res1 && res1.at - gaveAt < 5000, `it went on within 5 s (${res1 ? res1.at - gaveAt : "?"} ms)`);
    check(/btwin: waiting for the person/.test(r1.stderr), "the waiting script said it is waiting", r1.stderr.slice(-300));
    check(space().handOff === undefined, "the message is gone once the agent has control");
    check(controls.filter((c) => c.to === "agent").every((c) => c.source !== "agent"), "the agent never took control back", controls);

    // 2. no message → default text; leaving the sign-in page; the app gives control back; `btwin wait-control`
    const h2 = await wwt(["nodejs"], { stdin: `const t = await taskSpace(${spaceId}); console.log(JSON.stringify(await t.handOff()));` });
    check(await until(() => space()?.ownership === "agentDelegatedToUser"), "handOff() without a message gives the person control", h2.stdout + h2.stderr);
    check(space()?.handOff?.message === "", "no message: the layer shows its default text", space()?.handOff);
    await shot("2-handoff-default");
    const waiter = wwt(["wait-control", String(spaceId), "--timeout", "2"]);
    await sleep(1500);
    // the person signs in and the site moves on to its home page
    await s.send("Page.navigate", { url: base + "/home" });
    await sleep(1200);
    await shot("3-left-sign-in");
    check(space()?.ownership === "agentDelegatedToUser", "leaving the sign-in page does not give control back by itself");
    const appAt = Date.now();
    await d.host.ownership.giveBack(spaceId, "app");
    const w = await waiter;
    results.timings.waitControlExitAfterGiveBackMs = Date.now() - appAt;
    check(w.code === 0 && /control/i.test(w.stdout + w.stderr), `btwin wait-control exits 0 once the app gives control back (${Date.now() - appAt} ms)`, { code: w.code, out: (w.stdout + w.stderr).slice(-400) });
    check(controls.filter((c) => c.to === "agent").every((c) => c.source !== "agent"), "still: the agent never took control back", controls);
    await s.detach?.();
  } finally {
    await d.close();
  }
}).catch((e) => results.failures.push({ what: "exception", detail: String(e?.stack ?? e) }));
srv.close();
const out = opt("out", join(here, "results", `handoff-wait-${results.at.replace(/[:.]/g, "-")}.json`));
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(results, null, 2));
// Removing the temporary data folder is not a check: on Windows Chrome can hold files in it for a few seconds after
// the daemon closed (EPERM). Try for up to about 10 s, then leave it with a warning (the checks above decide the result).
for (let i = 0; ; i++) {
  try { rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); break; } catch (e) {
    if (i >= 5) { console.log(`warning: could not remove ${dataRoot} (${e?.code ?? e}); left behind`); break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
console.log(`\nhandoff-wait: ${results.failures.length} failed checks → ${out}; shots in ${SHOTS}`);
process.exit(results.failures.length ? 1 : 0);
