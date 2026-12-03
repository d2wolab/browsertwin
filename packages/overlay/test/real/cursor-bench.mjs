// Measures the virtual cursor on real Chrome. Not part of `npm test`.
//   node packages/overlay/test/real/cursor-bench.mjs [label] [clicks]
// Drives clicks the way the SDK does: `await overlay.moveCursor(x, y)`
// (animationHighlightMouseToPosition), then mouseMoved/mousePressed/mouseReleased
// through the real InputHumanizer (which writes the AgentInputLog).
// Reports:
//   - overlay updates: count, rate, interval distribution, CDP round trip of each draw
//   - screencast frame intervals during motion (what a viewer actually sees change)
//   - cursor jump: largest step between two consecutive drawn positions
//   - lag: distance between drawn cursor and the real mouse position at draw time
//   - click duration with vs without the overlay (input delay caused by the cursor)
// Takes the real-browser lock. Window is small, on screen, behind other windows.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { withRealBrowserLock } from "../../../../test/lib/realbrowser-lock.mjs";
const { CdpOverlayController } = await import(process.env.OVERLAY_MODULE ? pathToFileURL(process.env.OVERLAY_MODULE).href : "../../dist/index.js");
import { InputHumanizer, RingAgentInputLog } from "../../../daemon/dist/input/index.js";
import { launchPipeChrome, openWindow } from "../../../extension/test/lib/pipe-chrome.mjs";

const label = process.argv[2] ?? "run";
const CLICKS = Number(process.argv[3] ?? 12);
const PAGE = `<!doctype html><body style="margin:0;background:#fafafa"><div style="padding:40px;font:16px sans-serif">cursor bench</div></body>`;

const q = (arr, p) => {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const fmt = (arr) => `n=${arr.length} p50=${q(arr, 50)?.toFixed(1)} p90=${q(arr, 90)?.toFixed(1)} p99=${q(arr, 99)?.toFixed(1)} max=${Math.max(...arr).toFixed(1)}`;

async function run(c, { withOverlay }) {
  const win = await openWindow(c, "http://127.0.0.1:8794/", { left: 80, top: 80, width: 900, height: 700 });
  await sleep(800);
  const { sessionId: S } = await c.send("Target.attachToTarget", { targetId: win.targetId, flatten: true });
  const log = new RingAgentInputLog();
  const hum = new InputHumanizer({ log });
  const rawSend = async (method, params, sessionId) => {
    try {
      return { result: await c.send(method, params, sessionId) };
    } catch (e) {
      return { error: { code: e.code ?? -32000, message: e.message } };
    }
  };
  // Mouse position truth: every mouseMoved/pressed the humanizer sends.
  const draws = []; // {t, x, y, rtt}
  let lastPressed = false;
  let overlay;
  if (withOverlay) {
    const sessions = new Map();
    overlay = new CdpOverlayController({
      async session(t) {
        if (!sessions.has(t)) {
          const { sessionId } = await c.send("Target.attachToTarget", { targetId: t, flatten: true });
          const ls = new Set();
          c.on((m) => m.sessionId === sessionId && m.id === undefined && ls.forEach((l) => l(m)));
          sessions.set(t, {
            sessionId,
            send: async (method, params) => {
              const t0 = performance.now();
              const r = await c.send(method, params, sessionId);
              if (method === "Overlay.highlightQuad" && params?.quad && params.quad[2] - params.quad[0] < 40) { const pressed = params.color?.r === 224 && params.color?.g === 49; lastPressed = pressed; draws.push({ t: t0, x: params.quad[0], y: params.quad[1], rtt: performance.now() - t0, pressed }); }
              return r;
            },
            onEvent: (l) => (ls.add(l), () => ls.delete(l)),
          });
        }
        return sessions.get(t);
      },
      tabsOf: () => [win.targetId],
      inputLog: log,
    }, process.env.FOLLOW_DELAY ? { followDelayMs: Number(process.env.FOLLOW_DELAY) } : {});
    await overlay.setSpaceState(1, "agent");
  }
  // Screencast on a separate session: frame timestamps = visible updates.
  const { sessionId: SC } = await c.send("Target.attachToTarget", { targetId: win.targetId, flatten: true });
  const frames = [];
  const off = c.on((m) => {
    if (m.sessionId === SC && m.method === "Page.screencastFrame") {
      frames.push(performance.now());
      if (process.env.SAVE_FRAMES && withOverlay && frames.length <= 120) {
        fs.mkdirSync(process.env.SAVE_FRAMES, { recursive: true });
        fs.writeFileSync(path.join(process.env.SAVE_FRAMES, `f${String(frames.length).padStart(3, "0")}-${Math.round(frames.at(-1))}${lastPressed ? "-pressed" : ""}.jpg`), Buffer.from(m.params.data, "base64"));
      }
      void c.send("Page.screencastFrameAck", { sessionId: m.params.sessionId }, SC).catch(() => {});
    }
  });
  await c.send("Page.startScreencast", process.env.SAVE_FRAMES ? { format: "jpeg", quality: 70, maxWidth: 900, maxHeight: 700, everyNthFrame: 1 } : { format: "jpeg", quality: 30, maxWidth: 450, maxHeight: 350, everyNthFrame: 1 }, SC);
  await sleep(500);
  const moves = []; // truth: {t, x, y}
  const origDispatch = rawSend;
  const send = async (method, params, sessionId) => {
    if (method === "Input.dispatchMouseEvent") moves.push({ t: performance.now(), x: params.x, y: params.y, type: params.type });
    return origDispatch(method, params, sessionId);
  };
  const clickDur = [];
  const motion = []; // [start, end] of each gesture
  const moving = []; // [first mouseMoved, last mouseMoved] of each gesture (real mouse moving)
  let rnd = 7;
  const rand = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < CLICKS; i++) {
    const x = Math.round(60 + rand() * 760);
    const y = Math.round(60 + rand() * 520);
    const t0 = performance.now();
    if (overlay) await overlay.moveCursor(win.targetId, x, y); // SDK awaits showAgentMousePosition
    await hum.dispatch({ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x, y }, targetId: win.targetId, sessionId: S }, send);
    await hum.dispatch({ method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, targetId: win.targetId, sessionId: S }, send);
    await hum.dispatch({ method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, targetId: win.targetId, sessionId: S }, send);
    const t1 = performance.now();
    const gm = moves.filter((m) => m.t >= t0 && m.type === "mouseMoved");
    if (gm.length > 1) moving.push([gm[0].t, gm[gm.length - 1].t]);
    clickDur.push(t1 - t0);
    motion.push([t0, t1]);
    await sleep(250 + rand() * 250);
  }
  await sleep(400);
  await c.send("Page.stopScreencast", {}, SC);
  off();
  const inMotion = (t) => motion.some(([a, b]) => t >= a && t <= b + 100);
  const frameGaps = [];
  for (let i = 1; i < frames.length; i++) if (inMotion(frames[i]) && inMotion(frames[i - 1])) frameGaps.push(frames[i] - frames[i - 1]);
  // Visible movement: the cursor may replay the path a little later (follow delay), so the
  // window is shifted by up to 80 ms. A gap counts only if the real mouse was moving.
  const shift = Number(process.env.FOLLOW_MS ?? 60);
  const inMoving = (t) => moving.some(([a, b]) => t >= a + shift && t <= b + shift);
  const movingGaps = [];
  for (let i = 1; i < draws.length; i++) if (inMoving(draws[i].t) && inMoving(draws[i - 1].t)) movingGaps.push(draws[i].t - draws[i - 1].t);
  const scMoving = [];
  for (let i = 1; i < frames.length; i++) if (inMoving(frames[i]) && inMoving(frames[i - 1])) scMoving.push(frames[i] - frames[i - 1]);
  const movingMs = moving.reduce((a, [s2, e]) => a + (e - s2), 0);
  const movingRate = (draws.filter((d) => inMoving(d.t)).length / movingMs) * 1000;
  const drawGaps = [];
  const jumps = [];
  for (let i = 1; i < draws.length; i++) {
    if (inMotion(draws[i].t) && inMotion(draws[i - 1].t)) {
      drawGaps.push(draws[i].t - draws[i - 1].t);
      jumps.push(Math.hypot(draws[i].x - draws[i - 1].x, draws[i].y - draws[i - 1].y));
    }
  }
  const truthAt = (t) => {
    let p = moves[0];
    for (const m of moves) if (m.t <= t) p = m;
    return p;
  };
  const lag = draws.filter((d) => inMotion(d.t)).map((d) => {
    const m = truthAt(d.t);
    return m ? Math.hypot(d.x - m.x, d.y - m.y) : 0;
  });
  const motionMs = motion.reduce((a, [s, e]) => a + (e - s), 0);
  await c.send("Target.closeTarget", { targetId: win.targetId }).catch(() => {});
  return {
    clickDur,
    frames: frameGaps,
    movingGaps,
    scMoving,
    pressedDraws: draws.filter((d) => d.pressed).length,
    movingRate,
    draws: drawGaps,
    rtt: draws.map((d) => d.rtt),
    jumps,
    lag,
    drawRate: (draws.filter((d) => inMotion(d.t)).length / motionMs) * 1000,
    frameRate: (frames.filter(inMotion).length / motionMs) * 1000,
    overlayErrors: overlay?.errors ?? [],
  };
}

const srv = http.createServer((q2, s) => {
  s.writeHead(200, { "content-type": "text/html" });
  s.end(PAGE);
});
await new Promise((r) => srv.listen(8794, "127.0.0.1", r));
try {
  await withRealBrowserLock({ owner: "[wwt] cursor-bench", timeoutMs: 20 * 60_000 }, async () => {
    const c = await launchPipeChrome({ label: "wwt8-cur" });
    try {
      const base1 = await run(c, { withOverlay: false });
      const ov = await run(c, { withOverlay: true });
      const base2 = await run(c, { withOverlay: false });
      const base = { ...base1, clickDur: base1.clickDur.map((d, i) => (d + base2.clickDur[i]) / 2), frameRate: (base1.frameRate + base2.frameRate) / 2 };
      const extra = ov.clickDur.map((d, i) => d - base.clickDur[i]);
      console.log(`== cursor bench [${label}] (${CLICKS} clicks, Chrome ${c.version.product})`);
      console.log(`click duration without overlay ms: ${fmt(base.clickDur)}`);
      console.log(`click duration with overlay    ms: ${fmt(ov.clickDur)}`);
      console.log(`extra delay per click          ms: p50=${q(extra, 50).toFixed(1)} p90=${q(extra, 90).toFixed(1)}`);
      console.log(`cursor draws while the real mouse moves: ${ov.movingRate.toFixed(1)}/s, interval ms ${fmt(ov.movingGaps)}`);
      console.log(`cursor draws during motion: ${ov.drawRate.toFixed(1)}/s, interval ms ${fmt(ov.draws)}`);
      console.log(`screencast frames while the real mouse moves: interval ms ${fmt(ov.scMoving)}`);
      console.log(`pressed-arrow draws: ${ov.pressedDraws} for ${CLICKS} clicks`);
      console.log(`click duration p50 difference ms: ${(q(ov.clickDur, 50) - q(base.clickDur, 50)).toFixed(1)} (p90 ${(q(ov.clickDur, 90) - q(base.clickDur, 90)).toFixed(1)})`);
      console.log(`draw round trip ms: ${fmt(ov.rtt)}`);
      console.log(`screencast frames during motion: ${ov.frameRate.toFixed(1)}/s, interval ms ${fmt(ov.frames)} (no overlay: ${base.frameRate.toFixed(1)}/s)`);
      console.log(`cursor jump between draws px: ${fmt(ov.jumps)}`);
      console.log(`cursor vs real mouse lag px: ${fmt(ov.lag)}`);
      if (ov.overlayErrors.length) console.log("overlay errors:", ov.overlayErrors.slice(0, 3));
    } finally {
      await c.close();
    }
  });
} finally {
  srv.close();
}
