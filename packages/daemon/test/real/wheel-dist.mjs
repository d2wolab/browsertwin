// Wheel events a page receives from the SDK through the composed daemon, per wheel mode
// (WWT_WHEEL_MODE=human | jump). Local pages only; takes the real-browser lock.
//
//   WWT_CHROME_PATH=… xvfb-run -a node packages/daemon/test/real/wheel-dist.mjs [--mode human|jump] [--reps 2] [--out file.json]
//
// Per action: wheel events (deltaY values, gaps), scroll events with no wheel event in the
// previous 100 ms ("jump" scrolls show up here), time, and the final document scrollY.
// Actions: mouse.wheel(600), mouse.wheel(2000), click on a button 4,500 px down (SDK auto-scroll),
// and the same click on a page where a scrollable cross-origin iframe passes under the pointer.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..", "..");
const argv = process.argv.slice(2);
const flag = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
const MODE = flag("mode") || process.env.WWT_WHEEL_MODE || "human";
const REPS = Number(flag("reps") || 2);
process.env.WWT_WHEEL_MODE = MODE;
const dataRoot = mkdtempSync(join(tmpdir(), "wwt-wheel-"));
process.env.WWT_DATA_ROOT = dataRoot;

const { withRealBrowserLock } = await import(pathToFileURL(join(repo, "test", "lib", "realbrowser-lock.mjs")).href);
const { CLI_BIN } = await import(pathToFileURL(join(repo, "test", "integration", "lib", "wwt.mjs")).href);
const { composeDaemon } = await import(pathToFileURL(join(repo, "packages", "daemon", "dist", "compose", "daemon.js")).href);
const { readDaemonConfig } = await import(pathToFileURL(join(repo, "packages", "daemon", "dist", "compose", "config.js")).href);

const RECORDER = `<script>
window.__w = []; window.__s = []; let lastWheel = -1e9;
addEventListener("wheel", (e) => { window.__w.push([Math.round(e.timeStamp), e.deltaY, e.deltaMode]); lastWheel = e.timeStamp; }, { capture: true, passive: true });
addEventListener("scroll", (e) => { window.__s.push([Math.round(e.timeStamp), Math.round(scrollY), e.timeStamp - lastWheel > 100 ? 1 : 0]); }, { capture: true, passive: true });
</script>`;
const page = (iframeSrc) => `<!doctype html><meta charset=utf-8><title>wheel</title>${RECORDER}
<style>body{margin:0;font:16px sans-serif} .sp{height:${iframeSrc ? 700 : 4500}px;background:linear-gradient(#fff,#eef)}</style>
<div class=sp></div>
${iframeSrc ? `<iframe src="${iframeSrc}" style="display:block;width:100%;height:220px;border:0"></iframe><div style="height:3600px;background:#f7f7ff"></div>` : ""}
<button id=far style="font-size:20px">far</button><div style="height:600px"></div>`;
const FRAME = `<!doctype html><meta charset=utf-8><body style="margin:0"><div style="height:3000px;background:linear-gradient(#ffe,#fdd)">frame</div>`;

const ACTIONS = [
  ["wheel600", (b) => `await page.goto(${JSON.stringify(b + "/plain")}); await pause(600); await reset(); const t0 = Date.now(); await page.mouse.move(400, 300); await page.mouse.wheel(0, 600); await pause(700); return Date.now() - t0;`],
  ["wheel2000", (b) => `await page.goto(${JSON.stringify(b + "/plain")}); await pause(600); await reset(); const t0 = Date.now(); await page.mouse.move(400, 300); await page.mouse.wheel(0, 2000); await pause(700); return Date.now() - t0;`],
  ["clickFar", (b) => `await page.goto(${JSON.stringify(b + "/plain")}); await pause(600); await reset(); const t0 = Date.now(); await page.click("#far"); const dt = Date.now() - t0; await pause(700); return dt;`],
  ["clickFarIframe", (b) => `await page.goto(${JSON.stringify(b + "/iframe")}); await pause(900); await reset(); const t0 = Date.now(); await page.click("#far"); const dt = Date.now() - t0; await pause(700); return dt;`],
];

const AGENT = (base) => `
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const task = await taskSpace("wheel");
const page = task.page("p1");
const reset = async () => { await page.evaluate(() => { window.__w = []; window.__s = []; }); };
const out = {};
for (let rep = 0; rep < ${REPS}; rep++) {
${ACTIONS.map(([name, body]) => `  {
    let ms, err;
    try { ms = await (async () => { ${body(base)} })(); } catch (e) { err = String(e && e.message || e).slice(0, 160); }
    const rec = await page.evaluate(() => ({ w: window.__w, s: window.__s, y: Math.round(scrollY) }));
    (out[${JSON.stringify(name)}] ||= []).push({ ms, err, ...rec });
  }`).join("\n")}
}
console.log("@@RESULT " + JSON.stringify(out));
`;

let result;
await withRealBrowserLock({ owner: "wheel-dist", timeoutMs: 30 * 60_000 }, async () => {
  const mk = (handler) => http.createServer(handler);
  const fsrv = mk((q, s) => (s.writeHead(200, { "content-type": "text/html; charset=utf-8" }), s.end(FRAME)));
  await new Promise((r) => fsrv.listen(0, "127.0.0.1", r));
  const frameUrl = `http://localhost:${fsrv.address().port}/frame`; // other origin than 127.0.0.1
  const srv = mk((q, s) => {
    s.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    s.end(q.url.startsWith("/iframe") ? page(frameUrl) : page(""));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const serverName = `wwt-wheel-${process.pid}`;
  const config = { ...readDaemonConfig([`--server-name=${serverName}`], process.env), windowSize: { width: 800, height: 600 }, chromeIdleMs: 0 };
  const d = await composeDaemon({ config, log: () => {} });
  try {
    const child = spawn(process.execPath, [CLI_BIN, `--server-name=${serverName}`, "nodejs"], { stdio: ["pipe", "pipe", "inherit"] });
    child.stdin.end(AGENT(base));
    let buf = "";
    child.stdout.on("data", (b) => {
      buf += b;
      const i = buf.indexOf("@@RESULT ");
      const j = buf.indexOf("\n", i);
      if (i >= 0 && j > i) result = JSON.parse(buf.slice(i + 9, j));
    });
    await new Promise((r) => child.on("close", r));
  } finally {
    await d.close();
    srv.close();
    fsrv.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

if (!result) {
  console.error("no result");
  process.exit(1);
}
/**
 * How scrolls line up with wheels: px moved per `scroll` event (scrollY step), the largest step,
 * steps per wheel event, and for scrolls with no wheel in the previous 100 ms their step and the
 * time since the last wheel. A "jump" shows as one wheel then a scroll step of several hundred px.
 */
function scrollVsWheel(r) {
  const steps = [];
  let prevY = null;
  for (const [t, y, nw] of r.s) {
    const dy = prevY === null ? null : y - prevY;
    prevY = y;
    if (dy === null || dy === 0) continue;
    const before = r.w.filter((w) => w[0] <= t);
    const lastW = before.at(-1);
    steps.push({ dy, sinceWheel: lastW ? t - lastW[0] : null, nw });
  }
  const abs = steps.map((x) => Math.abs(x.dy)).sort((a, b) => a - b);
  const bucket = (v) => (v <= 100 ? "≤100" : v <= 200 ? "101-200" : v <= 400 ? "201-400" : ">400");
  const hist = {};
  for (const v of abs) hist[bucket(v)] = (hist[bucket(v)] || 0) + 1;
  return {
    scrollStepMax: abs.at(-1) ?? 0,
    scrollStepP50: abs[Math.floor(abs.length / 2)] ?? 0,
    scrollSteps: hist,
    withoutWheel: steps.filter((x) => x.nw).map((x) => ({ dy: x.dy, msSinceWheel: x.sinceWheel === null ? null : Math.round(x.sinceWheel) })),
  };
}

const summary = {};
for (const [name, runs] of Object.entries(result)) {
  summary[name] = runs.map((r) => {
    const d = r.w.map((x) => x[1]);
    const gaps = r.w.slice(1).map((x, i) => x[0] - r.w[i][0]).sort((a, b) => a - b);
    const hist = {};
    for (const v of d) hist[Math.round(v * 10) / 10] = (hist[Math.round(v * 10) / 10] || 0) + 1;
    return {
      ms: r.ms, err: r.err, scrollY: r.y, wheels: d.length, deltaY: hist,
      maxAbs: Math.max(0, ...d.map(Math.abs)), gapMin: gaps[0], gapP50: gaps[Math.floor(gaps.length / 2)], gapMax: gaps.at(-1),
      scrollsWithoutWheel: r.s.filter((x) => x[2]).length, scrolls: r.s.length,
      ...scrollVsWheel(r),
    };
  });
}
console.log(JSON.stringify({ mode: MODE, chrome: process.env.WWT_CHROME_PATH ? "WWT_CHROME_PATH" : "default", summary }, null, 1));
if (flag("out")) writeFileSync(flag("out"), JSON.stringify({ mode: MODE, raw: result, summary }, null, 1));
