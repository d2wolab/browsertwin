import test from "node:test";
import assert from "node:assert/strict";
import { CdpOverlayController, CursorTrail, layoutScale, METRICS_REFRESH_MS, cursorPath, cursorQuad, viewportQuad, STATE_COLORS, STATE_HEX, BAR_HEIGHTS, PRESSED_COLOR, PACKAGE_NAME } from "../dist/index.js";
import { FakeAgentInputLog } from "@wwt/protocol/testing";

class FakeSession {
  constructor() {
    this.log = [];
    this.listeners = new Set();
  }
  async send(method, params) {
    this.log.push({ method, params });
    if (method === "Page.getLayoutMetrics") {
      const k = this.dpr ?? 1;
      const [w, h] = this.size ?? [800, 600];
      return { cssVisualViewport: { clientWidth: w, clientHeight: h }, cssLayoutViewport: { clientWidth: w, clientHeight: h }, layoutViewport: { clientWidth: w * k, clientHeight: h * k } };
    }
    return {};
  }
  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(ev) {
    for (const l of this.listeners) l(ev);
  }
  methods() {
    return this.log.map((l) => l.method);
  }
  last(method) {
    return [...this.log].reverse().find((l) => l.method === method);
  }
}

function setup(timing = { stepMs: 2, maxMs: 20, holdMs: 30, followDelayMs: 10, hintGlideAfterMs: 15, idlePollMs: 5, minPressMs: 10 }, inputLog, clock) {
  const sessions = new Map();
  const spaces = new Map([[1, ["T1", "T2"]]]);
  const badges = [];
  const host = {
    async session(t) {
      if (!sessions.has(t)) sessions.set(t, new FakeSession());
      return sessions.get(t);
    },
    tabsOf: (s) => spaces.get(s) ?? [],
    onSpaceState: (s, st, text) => void badges.push([s, st, text]),
    inputLog,
  };
  return { ov: new CdpOverlayController(host, timing, clock), sessions, spaces, badges };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("overlay: package loads", () => assert.equal(PACKAGE_NAME, "@wwt/overlay"));

test("overlay: geometry", () => {
  assert.deepEqual(viewportQuad(10, 20), [0, 0, 10, 0, 10, 20, 0, 20]);
  const q = cursorQuad(5, 6);
  assert.equal(q[0], 5);
  assert.equal(q[1], 6);
  assert.equal(q.length, 8);
  const p = cursorPath({ x: 0, y: 0 }, { x: 300, y: 0 }, { stepMs: 16, maxMs: 300 });
  assert.ok(p.length >= 2 && p.length <= 19);
  assert.deepEqual(p.at(-1), { x: 300, y: 0 });
  assert.deepEqual(cursorPath(undefined, { x: 1, y: 2 }, { stepMs: 16, maxMs: 300 }), [{ x: 1, y: 2 }]);
  assert.deepEqual(cursorPath({ x: 1, y: 2 }, { x: 1, y: 2 }, { stepMs: 16, maxMs: 300 }), [{ x: 1, y: 2 }]);
});

test("overlay: agent state draws bar + border on every tab of the Space, no page DOM/Runtime", async () => {
  const { ov, sessions, badges } = setup();
  await ov.setSpaceState(1, "agent", "working");
  for (const t of ["T1", "T2"]) {
    const s = sessions.get(t);
    const m = s.methods();
    assert.ok(m.includes("Overlay.enable") && m.includes("DOM.enable"));
    assert.ok(!m.some((x) => x.startsWith("Runtime.") || x.startsWith("DOM.set") || x === "DOM.getDocument"), m.join());
    assert.deepEqual(s.last("Overlay.setShowHinge").params.hingeConfig.contentColor, STATE_COLORS.agent);
    const hq = s.last("Overlay.highlightQuad").params;
    assert.deepEqual(hq.quad, viewportQuad(800, 600));
    assert.deepEqual(hq.outlineColor, STATE_COLORS.agent);
  }
  assert.deepEqual(badges, [[1, "agent", "working"]]);
});

test("overlay: delegated uses its own colour, user clears", async () => {
  const { ov, sessions } = setup();
  await ov.setSpaceState(1, "delegated");
  assert.deepEqual(sessions.get("T1").last("Overlay.highlightQuad").params.outlineColor, STATE_COLORS.delegated);
  await ov.setSpaceState(1, "user");
  const m = sessions.get("T1").methods();
  assert.equal(m.at(-2), "Overlay.hideHighlight");
  assert.deepEqual(sessions.get("T1").log.at(-1), { method: "Overlay.setShowHinge", params: {} });
});

test("overlay: idle Space never opens a session", async () => {
  const { ov, sessions } = setup();
  await ov.setSpaceState(1, "idle");
  assert.equal(sessions.size, 0);
});

test("overlay: suspend hides, restore redraws (screenshot path)", async () => {
  const { ov, sessions } = setup();
  await ov.setSpaceState(1, "agent");
  const restore = await ov.suspend("T1");
  const s = sessions.get("T1");
  assert.deepEqual(s.log.slice(-2).map((l) => l.method), ["Overlay.hideHighlight", "Overlay.setShowHinge"]);
  await restore();
  await restore(); // idempotent
  assert.equal(s.log.at(-1).method, "Overlay.highlightQuad");
});

test("overlay: redraws after main-frame navigation and resize, not subframe", async () => {
  const { ov, sessions } = setup();
  await ov.setSpaceState(1, "agent");
  const s = sessions.get("T1");
  const n0 = s.log.length;
  s.emit({ method: "Page.frameNavigated", params: { frame: { id: "sub", parentId: "main" } } });
  await sleep(10);
  assert.equal(s.log.length, n0);
  s.emit({ method: "Page.frameNavigated", params: { frame: { id: "main" } } });
  await sleep(10);
  const after = s.log.slice(n0).map((l) => l.method);
  assert.deepEqual(after, ["Page.getLayoutMetrics", "Overlay.setShowHinge", "Overlay.highlightQuad"]);
  s.emit({ method: "Page.frameResized" });
  await sleep(10);
  assert.ok(s.log.slice(n0 + 3).some((l) => l.method === "Page.getLayoutMetrics"));
});

// 36-blue-frame. Chrome keeps an Overlay drawing across a window resize and a same-document navigation (only a full
// navigation clears it), so these events must not make the controller
// think nothing is drawn.
const lastHighlightCmd = (s) => [...s.log].reverse().find((l) => l.method === "Overlay.highlightQuad" || l.method === "Overlay.hideHighlight")?.method;
const lastHingeCmd = (s) => s.last("Overlay.setShowHinge")?.params;

for (const ev of [{ method: "Page.frameResized" }, { method: "Page.navigatedWithinDocument" }, { method: "Page.loadEventFired" }, { method: "Page.domContentEventFired" }]) {
  test(`overlay: frame turned off right after ${ev.method} is still hidden (old-size outline stayed)`, async () => {
    const { ov, sessions } = setup();
    await ov.setSpaceState(1, "agent");
    const s = sessions.get("T1");
    assert.equal(lastHighlightCmd(s), "Overlay.highlightQuad");
    s.emit(ev); // redraw starts (frame still on)…
    ov.setFrame("T1", false); // …and the layer answers "shows" while it runs
    await sleep(15);
    assert.equal(lastHighlightCmd(s), "Overlay.hideHighlight");
    assert.deepEqual(lastHingeCmd(s), {});
  });
}

test("overlay: an event while the frame is off sends the hide again (Chrome may still show it)", async () => {
  const { ov, sessions } = setup();
  await ov.setSpaceState(1, "agent");
  ov.setFrame("T1", false);
  await sleep(5);
  const s = sessions.get("T1");
  const n = s.log.length;
  s.emit({ method: "Page.navigatedWithinDocument" });
  await sleep(5);
  const after = s.log.slice(n).map((l) => l.method);
  assert.ok(after.includes("Overlay.hideHighlight"), after.join());
  assert.ok(!after.includes("Overlay.highlightQuad"), after.join());
});

test("overlay: forget hides what the tab showed; a new state of the same tab starts from 'unknown'", async () => {
  const { ov, sessions, spaces } = setup();
  await ov.setSpaceState(1, "agent");
  const s = sessions.get("T1");
  ov.forget("T1");
  await sleep(5);
  assert.equal(lastHighlightCmd(s), "Overlay.hideHighlight");
  assert.deepEqual(lastHingeCmd(s), {});
  // Seen again on the same (still attached) session, with the frame off: the hide is sent, not skipped.
  ov.setFrameDefault(false);
  spaces.set(1, ["T2"]);
  await ov.setSpaceState(1, "agent");
  const s2 = sessions.get("T2");
  await s2.send("Overlay.highlightQuad", { quad: [0, 0, 1, 0, 1, 1, 0, 1] }); // left by an earlier owner
  ov.forget("T2");
  spaces.set(1, ["T2"]);
  await ov.setSpaceState(1, "agent");
  await sleep(5);
  assert.equal(lastHighlightCmd(s2), "Overlay.hideHighlight");
});

test("overlay: setFrameDefault(false) (rich) draws no frame until setFrame(true); the fallback follows a resize", async () => {
  const { ov, sessions } = setup();
  ov.setLayerCursor(true);
  ov.setFrameDefault(false);
  await ov.setSpaceState(1, "agent");
  const s = sessions.get("T1");
  assert.ok(!s.methods().includes("Overlay.highlightQuad"), "no outline");
  assert.ok(!s.log.some((l) => l.method === "Overlay.setShowHinge" && l.params?.hingeConfig), "no top bar");
  ov.setFrame("T1", true); // the layer cannot show here
  await sleep(5);
  assert.deepEqual(s.last("Overlay.highlightQuad").params.quad, viewportQuad(800, 600));
  s.size = [1200, 900];
  s.emit({ method: "Page.frameResized" });
  await sleep(10);
  assert.deepEqual(s.last("Overlay.highlightQuad").params.quad, viewportQuad(1200, 900));
  ov.dispose();
});

test("overlay: onNavigated reports main-frame navigations with their URL, not subframes or same-document ones", async () => {
  const { ov, sessions } = setup();
  const seen = [];
  const off = ov.onNavigated((t, url) => seen.push([t, url]));
  await ov.setSpaceState(1, "agent");
  const s = sessions.get("T1");
  s.emit({ method: "Page.frameNavigated", params: { frame: { id: "sub", parentId: "main", url: "https://ads.example/" } } });
  s.emit({ method: "Page.navigatedWithinDocument", params: { url: "https://a.example/#b" } });
  s.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: "chrome://newtab/" } } });
  assert.deepEqual(seen, [["T1", "chrome://newtab/"]]);
  off();
  s.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: "https://a.example/" } } });
  assert.equal(seen.length, 1);
  ov.dispose();
});

test("overlay: forget stops drawing for the tab", async () => {
  const { ov, sessions } = setup();
  await ov.setSpaceState(1, "agent");
  ov.forget("T1");
  const s = sessions.get("T1");
  await sleep(5); // the hide of what it showed (see the 36-blue-frame test above)
  const n = s.log.length;
  s.emit({ method: "Page.loadEventFired" });
  await sleep(10);
  assert.equal(s.log.length, n);
  assert.equal(ov.stateOf("T1"), undefined);
});

test("overlay: drawing errors are swallowed and recorded", async () => {
  const host = {
    async session() {
      throw new Error("target gone");
    },
    tabsOf: () => ["X"],
  };
  const ov = new CdpOverlayController(host);
  await ov.setSpaceState(1, "agent");
  assert.ok(ov.errors.some((e) => e.includes("target gone")));
});

test("overlay: CursorTrail interpolates, holds at ends, tracks the button", () => {
  const tr = new CursorTrail();
  tr.add({ t: 100, x: 0, y: 0 });
  tr.add({ t: 200, x: 100, y: 50 });
  tr.add({ t: 150, x: 50, y: 0 }); // out of order → inserted
  assert.deepEqual(tr.sample(50), { x: 0, y: 0, pressed: false, moving: false });
  assert.deepEqual(tr.sample(125), { x: 25, y: 0, pressed: false, moving: true });
  assert.deepEqual(tr.sample(175), { x: 75, y: 25, pressed: false, moving: true });
  assert.deepEqual(tr.sample(300), { x: 100, y: 50, pressed: false, moving: false });
  tr.add({ t: 210, x: 100, y: 50, pressed: true });
  tr.add({ t: 290, x: 100, y: 50, pressed: false });
  assert.equal(tr.sample(250).pressed, true);
  assert.equal(tr.sample(295).pressed, false);
  tr.prune(260);
  assert.equal(tr.sample(260).pressed, true, "button state survives pruning");
  const g = new CursorTrail();
  g.glide({ x: 100, y: 0 }, 1000, { maxMs: 300, pxPerMs: 2, stepMs: 16 }, { x: 0, y: 0 });
  assert.ok(g.size >= 3);
  assert.deepEqual(g.sample(5000), { x: 100, y: 0, pressed: false, moving: false });
});

/**
 * Deterministic clock: time moves only in advance(); due timers run in order and
 * async draw chains are drained with event-loop turns (setImmediate), never by
 * waiting on wall-clock time — so CPU load cannot change the outcome.
 */
class FakeClock {
  constructor(t = 1_000_000) {
    this.t = t;
    this.timers = [];
  }
  now() {
    return this.t;
  }
  setTimeout(fn, ms) {
    const h = { at: this.t + Math.max(0, ms), fn };
    this.timers.push(h);
    return h;
  }
  clearTimeout(h) {
    this.timers = this.timers.filter((x) => x !== h);
  }
  async drain() {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }
  async advance(ms) {
    const end = this.t + ms;
    for (;;) {
      await this.drain();
      const due = this.timers.filter((h) => h.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = end;
    await this.drain();
  }
}

const cursorQuads = (s) => s.log.filter((l) => l.method === "Overlay.highlightQuad" && l.params.quad[2] - l.params.quad[0] < 40);

test("overlay: moveCursor returns before any cursor frame (the SDK awaits it before input)", async () => {
  const clock = new FakeClock();
  const { ov, sessions } = setup({ stepMs: 16, maxMs: 300, holdMs: 1500, followDelayMs: 30, hintGlideAfterMs: 120, idlePollMs: 50, minPressMs: 120 }, undefined, clock);
  await ov.setSpaceState(1, "agent");
  await ov.moveCursor("T1", 10, 10);
  await ov.moveCursor("T1", 700, 500);
  // Both calls resolved while the fake clock stood still: nothing waited for an animation frame.
  assert.equal(cursorQuads(sessions.get("T1")).length, 0);
  await clock.advance(1000);
  assert.ok(cursorQuads(sessions.get("T1")).length > 0, "drawn later by the frame loop");
  ov.dispose();
});

test("overlay: cursor follows the AgentInputLog path at frame rate, pressed arrow on click", async () => {
  const clock = new FakeClock();
  const log = new FakeAgentInputLog();
  const { ov, sessions } = setup({ stepMs: 4, maxMs: 40, holdMs: 60, followDelayMs: 20, hintGlideAfterMs: 50, idlePollMs: 4, minPressMs: 20 }, log, clock);
  await ov.setSpaceState(1, "agent");
  await ov.moveCursor("T1", 100, 100); // SDK hint
  for (let i = 0; i <= 10; i++) {
    log.append({ targetId: "T1", kind: "mouse", type: "mouseMoved", x: 10 * i, y: 100, sentAt: clock.now(), synthesized: true });
    await clock.advance(6);
  }
  log.append({ targetId: "T1", kind: "mouse", type: "mousePressed", x: 100, y: 100, sentAt: clock.now(), synthesized: false });
  await clock.advance(30);
  log.append({ targetId: "T1", kind: "mouse", type: "mouseReleased", x: 100, y: 100, sentAt: clock.now(), synthesized: true });
  await clock.advance(60);
  const s = sessions.get("T1");
  const cursors = cursorQuads(s);
  const xs = cursors.map((l) => l.params.quad[0]);
  assert.ok(cursors.length >= 8, `drew ${cursors.length} frames`);
  assert.ok(new Set(xs).size >= 6, "intermediate positions, not a jump");
  for (let i = 1; i < xs.length; i++) assert.ok(xs[i] >= xs[i - 1], "monotonic along the path");
  assert.equal(xs[0] < 50, true, "starts at the beginning of the logged path, not at the hinted target");
  assert.ok(cursors.some((l) => JSON.stringify(l.params.color) === JSON.stringify(PRESSED_COLOR)), "pressed arrow shown");
  assert.equal(JSON.stringify(cursors.at(-1).params.color) === JSON.stringify(PRESSED_COLOR), false, "released afterwards");
  await clock.advance(200);
  assert.deepEqual(s.last("Overlay.highlightQuad").params.quad, viewportQuad(800, 600), "border back after hold");
  ov.dispose();
});

test("overlay: no log movement after a hint → glide to the hinted point", async () => {
  const clock = new FakeClock();
  const { ov, sessions } = setup({ stepMs: 4, maxMs: 40, holdMs: 200, followDelayMs: 10, hintGlideAfterMs: 15, idlePollMs: 4, minPressMs: 10 }, new FakeAgentInputLog(), clock);
  await ov.setSpaceState(1, "agent");
  await ov.moveCursor("T1", 10, 10);
  await clock.advance(40);
  await ov.moveCursor("T1", 210, 110);
  await clock.advance(120);
  const s = sessions.get("T1");
  const q = s.last("Overlay.highlightQuad").params.quad;
  assert.deepEqual([q[0], q[1]], [210, 110], "ends exactly on the hinted point");
  const pts = cursorQuads(s).map((l) => [l.params.quad[0], l.params.quad[1]]);
  const afterSecond = pts.slice(pts.findIndex(([x]) => x > 10));
  assert.ok(afterSecond.length >= 4, `glide in ${afterSecond.length} frames`);
  ov.dispose();
});

test("overlay: the glide's last frame is drawn even when the loop stops right after it", async () => {
  // Regression: the final position must be painted although the next frame finds nothing moving.
  for (const step of [3, 4, 7, 16]) {
    const clock = new FakeClock();
    const { ov, sessions } = setup({ stepMs: step, maxMs: 40, holdMs: 500, followDelayMs: 10, hintGlideAfterMs: 15, idlePollMs: step, minPressMs: 10 }, new FakeAgentInputLog(), clock);
    await ov.setSpaceState(1, "agent");
    await ov.moveCursor("T1", 0, 0);
    await clock.advance(50);
    await ov.moveCursor("T1", 333, 77);
    await clock.advance(200);
    const q = sessions.get("T1").last("Overlay.highlightQuad").params.quad;
    assert.deepEqual([q[0], q[1]], [333, 77], `stepMs ${step}`);
    ov.dispose();
  }
});

test("overlay: cursor hidden while the user has control", async () => {
  const clock = new FakeClock();
  const log = new FakeAgentInputLog();
  const { ov, sessions } = setup(undefined, log, clock);
  await ov.setSpaceState(1, "agent");
  await ov.moveCursor("T1", 50, 50);
  await ov.setSpaceState(1, "delegated");
  await clock.advance(40);
  const s = sessions.get("T1");
  const n = s.log.length;
  log.append({ targetId: "T1", kind: "mouse", type: "mouseMoved", x: 300, y: 300, sentAt: clock.now(), synthesized: true });
  await ov.moveCursor("T1", 300, 300);
  await clock.advance(40);
  const after = s.log.slice(n).filter((l) => l.method === "Overlay.highlightQuad");
  assert.ok(after.every((l) => l.params.quad[2] - l.params.quad[0] > 40), "no cursor while delegated");
  ov.dispose();
});

test("overlay: a visible arrow is re-sent periodically (self-heals a highlight Chrome dropped)", async () => {
  const clock = new FakeClock();
  const log = new FakeAgentInputLog();
  const { ov, sessions } = setup({ stepMs: 16, maxMs: 300, holdMs: 1500, followDelayMs: 30, hintGlideAfterMs: 120, idlePollMs: 50, minPressMs: 120, cursorRefreshMs: 250 }, log, clock);
  await ov.setSpaceState(1, "agent");
  log.append({ targetId: "T1", kind: "mouse", type: "mouseMoved", x: 40, y: 40, sentAt: clock.now(), synthesized: true });
  await ov.moveCursor("T1", 40, 40);
  await clock.advance(200);
  const s = sessions.get("T1");
  const n = cursorQuads(s).length;
  await clock.advance(1000); // still within the hold, cursor not moving
  const resent = cursorQuads(s).length - n;
  assert.ok(resent >= 3 && resent <= 5, `re-sent ${resent} times in 1 s`);
  await clock.advance(1500); // hold over → border, and no more arrow refreshes
  const m = cursorQuads(s).length;
  await clock.advance(1000);
  assert.equal(cursorQuads(s).length, m);
  assert.deepEqual(s.last("Overlay.highlightQuad").params.quad, viewportQuad(800, 600));
  ov.dispose();
});

test("overlay: setFrame(false) drops bar and outline but keeps the cursor (rich layer tabs)", async () => {
  const clock = new FakeClock();
  const log = new FakeAgentInputLog();
  const { ov, sessions } = setup(undefined, log, clock);
  await ov.setSpaceState(1, "agent");
  ov.setFrame("T1", false);
  await clock.advance(20);
  const s = sessions.get("T1");
  assert.deepEqual(s.log.slice(-2).map((l) => l.method), ["Overlay.setShowHinge", "Overlay.hideHighlight"]);
  assert.deepEqual(s.log.at(-2).params, {});
  log.append({ targetId: "T1", kind: "mouse", type: "mouseMoved", x: 60, y: 60, sentAt: clock.now(), synthesized: true });
  await ov.moveCursor("T1", 60, 60);
  await clock.advance(60);
  assert.ok(cursorQuads(s).length > 0, "cursor still drawn");
  assert.equal(s.log.filter((l) => l.method === "Overlay.highlightQuad" && l.params.quad[2] - l.params.quad[0] > 40).length, 1, "no outline after the first paint");
  ov.setFrame("T1", true);
  await clock.advance(200);
  assert.ok(s.log.some((l, i) => i > 3 && l.method === "Overlay.setShowHinge" && l.params.hingeConfig), "bar back");
  ov.dispose();
});

test("overlay: top bar is thick while the agent is in control, thin while it waits for the user", async () => {
  const { ov, sessions } = setup();
  await ov.setSpaceState(1, "agent");
  assert.equal(sessions.get("T1").last("Overlay.setShowHinge").params.hingeConfig.rect.height, BAR_HEIGHTS.agent);
  await ov.setSpaceState(1, "delegated");
  assert.equal(sessions.get("T1").last("Overlay.setShowHinge").params.hingeConfig.rect.height, BAR_HEIGHTS.delegated);
  assert.ok(BAR_HEIGHTS.agent > BAR_HEIGHTS.delegated);
});

test("overlay: state colours are the neon palette's representative colours and keep ≥ 3:1 on white and black", async () => {
  const { EFFECT, contrast } = await import("../../extension/scripts/palette.mjs");
  for (const k of ["agent", "delegated"]) {
    const c = STATE_COLORS[k];
    assert.deepEqual([c.r, c.g, c.b], EFFECT.overlay[k], k);
    assert.equal(STATE_HEX[k].toLowerCase(), "#" + EFFECT.overlay[k].map((v) => v.toString(16).padStart(2, "0")).join(""));
    assert.ok(contrast([c.r, c.g, c.b], [255, 255, 255]) >= 3 && contrast([c.r, c.g, c.b], [0, 0, 0]) >= 3, k);
  }
});

test("overlay: layoutScale is device / CSS layout width, 1 when unknown or absurd", () => {
  assert.equal(layoutScale({ layoutViewport: { clientWidth: 2560 }, cssLayoutViewport: { clientWidth: 1280 } }), 2);
  assert.equal(layoutScale({ layoutViewport: { clientWidth: 1280 }, cssLayoutViewport: { clientWidth: 1280 } }), 1);
  assert.equal(layoutScale({ cssLayoutViewport: { clientWidth: 1280 } }), 1);
  assert.equal(layoutScale(undefined), 1);
  assert.equal(layoutScale({ layoutViewport: { clientWidth: 100000 }, cssLayoutViewport: { clientWidth: 10 } }), 1);
});

test("overlay: on a 2x display quads are sent divided by the scale, re-measured after the window moves", async () => {
  const clock = new FakeClock();
  const log = new FakeAgentInputLog();
  const { ov, sessions } = setup(undefined, log, clock);
  await ov.setSpaceState(1, "agent");
  const s = sessions.get("T1");
  assert.deepEqual(s.last("Overlay.highlightQuad").params.quad, viewportQuad(800, 600), "1x: unchanged");
  s.dpr = 2; // window dragged to a Retina display: same CSS size, scale 2
  await clock.advance(METRICS_REFRESH_MS + 20);
  log.append({ targetId: "T1", kind: "mouse", type: "mouseMoved", x: 400, y: 300, sentAt: clock.now(), synthesized: true });
  await ov.moveCursor("T1", 400, 300);
  await clock.advance(80);
  const q = cursorQuads(s).at(-1).params.quad;
  assert.deepEqual([q[0], q[1]], [200, 150], "tip sent at CSS / 2 (Chrome draws it at CSS 400,300)");
});

test("overlay: setLayerCursor(true) (rich) skips the arrow where the in-page layer shows, keeps it elsewhere", async () => {
  const clock = new FakeClock();
  const log = new FakeAgentInputLog();
  const { ov, sessions } = setup(undefined, log, clock);
  ov.setLayerCursor(true);
  await ov.setSpaceState(1, "agent");
  ov.setFrame("T1", false); // layer shows on T1; T2 is a page the layer cannot reach (frame stays on)
  await clock.advance(20);
  for (let i = 0; i < 5; i++) {
    for (const t of ["T1", "T2"]) log.append({ targetId: t, kind: "mouse", type: "mouseMoved", x: 60 + i, y: 60, sentAt: clock.now(), synthesized: true });
    await ov.moveCursor("T1", 60 + i, 60);
    await clock.advance(6);
  }
  await clock.advance(60);
  assert.equal(cursorQuads(sessions.get("T1")).length, 0, "no Overlay arrow on the layer tab");
  assert.ok(cursorQuads(sessions.get("T2")).length > 0, "arrow still drawn where the layer is missing");
  // Quiet style again: the arrow comes back on every tab.
  ov.setLayerCursor(false);
  log.append({ targetId: "T1", kind: "mouse", type: "mouseMoved", x: 90, y: 90, sentAt: clock.now(), synthesized: true });
  await ov.moveCursor("T1", 90, 90);
  await clock.advance(60);
  assert.ok(cursorQuads(sessions.get("T1")).length > 0, "arrow drawn with setLayerCursor(false)");
  ov.dispose();
});

test("overlay: moveCursor returns at once with setLayerCursor(true)", async () => {
  const clock = new FakeClock();
  const { ov } = setup(undefined, undefined, clock);
  ov.setLayerCursor(true);
  await ov.setSpaceState(1, "agent");
  ov.setFrame("T1", false);
  let done = false;
  await ov.moveCursor("T1", 10, 10).then(() => (done = true));
  assert.equal(done, true);
  ov.dispose();
});
