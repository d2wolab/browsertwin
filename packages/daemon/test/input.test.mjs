// InputHumanizer and RingAgentInputLog (names start with "input").
import test from "node:test";
import assert from "node:assert/strict";

import { InputHumanizer, RingAgentInputLog, DEFAULT_HUMANIZER_TIMING } from "../dist/input/index.js";

/** Virtual clock: sleep advances time at once. */
function virtualClock(start = 1_700_000_000_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    advance: (ms) => {
      t += ms;
    },
  };
}

/** Recording sender; `latency` ms per command on the virtual clock. */
function recorder(clock, { latency = 1, fail } = {}) {
  const sent = [];
  const send = async (method, params, sessionId) => {
    const at = clock.now();
    clock.advance(latency);
    if (method === "Page.getLayoutMetrics") return { result: { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } } };
    sent.push({ method, params, sessionId, at });
    if (fail && fail(method, params, sent.length)) return { error: { code: -32000, message: "boom" } };
    return { result: {} };
  };
  return { sent, send };
}

function setup(opts = {}) {
  const clock = virtualClock();
  const log = new RingAgentInputLog();
  const timers = [];
  const h = new InputHumanizer({
    log,
    clock,
    mode: opts.mode ?? "human",
    wheelMode: opts.wheelMode ?? "human", // the wheel-tick tests below pin human; fast and jump have their own
    random: opts.random,
    timing: opts.timing,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cancelled: false, cancel() { t.cancelled = true; } };
      timers.push(t);
      return t;
    },
  });
  const rec = recorder(clock, opts);
  const dispatch = (method, params, targetId = "T1") => h.dispatch({ method, params, sessionId: "S-" + targetId, targetId }, rec.send);
  return { clock, log, h, ...rec, dispatch, timers };
}

const mouse = (type, x, y, extra = {}) => ["Input.dispatchMouseEvent", { type, x, y, ...extra }];

test("input: mouseMoved far away becomes an 18–28 point Bézier trajectory ending exactly on target", async () => {
  const { dispatch, sent, log } = setup();
  await dispatch(...mouse("mouseMoved", 10, 10, { button: "none", buttons: 0 }));
  sent.length = 0;
  const reply = await dispatch(...mouse("mouseMoved", 480.5, 325.25, { button: "none", buttons: 0 }));
  assert.deepEqual(reply, { result: {} });
  assert.ok(sent.length >= 18 && sent.length <= 28, `points ${sent.length}`);
  const last = sent.at(-1).params;
  assert.equal(last.x, 480.5);
  assert.equal(last.y, 325.25);
  for (let i = 1; i < sent.length; i++) {
    const gap = sent[i].at - sent[i - 1].at;
    assert.ok(gap >= 8 - 1e-9 && gap <= 22 + 1, `gap ${gap}`);
  }
  for (const s of sent) assert.equal(s.params.type, "mouseMoved");
  // No force while no button is held.
  assert.ok(sent.every((s) => s.params.force === undefined));
  const recs = log.query("T1", 0).slice(-sent.length);
  assert.equal(recs.length, sent.length);
  assert.ok(recs.slice(0, -1).every((r) => r.synthesized === true));
  assert.equal(recs.at(-1).synthesized, false);
  assert.ok(recs.every((r) => r.kind === "mouse" && typeof r.ackAt === "number" && r.ackAt >= r.sentAt));
});

test("input: moving to the current position sends exactly one event", async () => {
  const { dispatch, sent } = setup();
  await dispatch(...mouse("mouseMoved", 100, 100));
  sent.length = 0;
  await dispatch(...mouse("mouseMoved", 100, 100));
  assert.equal(sent.length, 1);
});

test("input: click = trajectory + press (force 0.5) + release 60–120 ms later", async () => {
  for (let run = 0; run < 20; run++) {
    const { dispatch, sent } = setup();
    await dispatch(...mouse("mouseMoved", 480, 325, { button: "none", buttons: 0 }));
    await dispatch(...mouse("mousePressed", 480, 325, { button: "left", buttons: 1, clickCount: 1 }));
    await dispatch(...mouse("mouseReleased", 480, 325, { button: "left", buttons: 0, clickCount: 1 }));
    const moves = sent.filter((s) => s.params.type === "mouseMoved");
    assert.ok(moves.length >= 15, `moves before press ${moves.length}`);
    const press = sent.find((s) => s.params.type === "mousePressed");
    const release = sent.find((s) => s.params.type === "mouseReleased");
    assert.equal(press.params.force, 0.5);
    assert.equal(press.params.buttons, 1);
    assert.equal(release.params.force, undefined);
    const hold = release.at - press.at;
    assert.ok(hold >= 60 && hold <= 121, `hold ${hold}`);
  }
});

test("input: press without prior move moves there first; drag keeps buttons:1 and force", async () => {
  const { dispatch, sent } = setup();
  await dispatch(...mouse("mousePressed", 200, 200, { button: "left", buttons: 1 }));
  const firstPress = sent.findIndex((s) => s.params.type === "mousePressed");
  assert.ok(firstPress >= 18, "trajectory before press");
  assert.ok(sent.slice(0, firstPress).every((s) => s.params.buttons === 0));
  sent.length = 0;
  await dispatch(...mouse("mouseMoved", 400, 260, { button: "left", buttons: 1 }));
  assert.equal(sent.length, 1, "pressed move is sent 1:1");
  assert.ok(sent.every((s) => s.params.buttons === 1 && s.params.force === 0.5));
  sent.length = 0;
  await dispatch(...mouse("mouseReleased", 400, 260, { button: "left", buttons: 0 }));
  assert.equal(sent.length, 1);
});

test("input: drag/canvas — pressed moves are sent 1:1 (no synthesized points), 8–22 ms apart, force 0.5", async () => {
  const { dispatch, sent, log } = setup();
  await dispatch(...mouse("mouseMoved", 100, 100));
  await dispatch(...mouse("mousePressed", 100, 100, { button: "left", buttons: 1 }));
  sent.length = 0;
  const poly = [[300, 100], [300, 300], [100, 300]];
  for (const [x, y] of poly) await dispatch(...mouse("mouseMoved", x, y, { button: "left", buttons: 1 }));
  assert.deepEqual(sent.map((s) => [s.params.x, s.params.y]), poly);
  assert.ok(sent.every((s) => s.params.force === 0.5 && s.params.buttons === 1));
  for (let i = 1; i < sent.length; i++) {
    const gap = sent[i].at - sent[i - 1].at;
    assert.ok(gap >= 8 && gap <= 23, `gap ${gap}`);
  }
  // A release elsewhere while pressed: one straight move, then the release.
  sent.length = 0;
  await dispatch(...mouse("mouseReleased", 150, 320, { button: "left", buttons: 0 }));
  assert.deepEqual(sent.map((s) => s.params.type), ["mouseMoved", "mouseReleased"]);
  assert.ok(log.query("T1", 0).filter((r) => r.type === "mouseMoved" && r.synthesized).length > 0, "pre-press trajectory was synthesized");
});

test("input: double click waits between release and next press", async () => {
  const { dispatch, sent } = setup();
  await dispatch(...mouse("mouseMoved", 50, 50));
  for (const c of [1, 2]) {
    await dispatch(...mouse("mousePressed", 50, 50, { button: "left", buttons: 1, clickCount: c }));
    await dispatch(...mouse("mouseReleased", 50, 50, { button: "left", buttons: 0, clickCount: c }));
  }
  const r1 = sent.filter((s) => s.params.type === "mouseReleased")[0];
  const p2 = sent.filter((s) => s.params.type === "mousePressed")[1];
  assert.ok(p2.at - r1.at >= DEFAULT_HUMANIZER_TIMING.repressMs[0]);
});

test("input: typing — key hold 30–90 ms, up→next down 50–170 ms, mean down→down ≥ 80 ms", async () => {
  const { dispatch, sent, log } = setup();
  for (const ch of "hello world") {
    await dispatch("Input.dispatchKeyEvent", { type: "keyDown", key: ch, code: "Key" + ch.toUpperCase(), text: ch });
    await dispatch("Input.dispatchKeyEvent", { type: "keyUp", key: ch, code: "Key" + ch.toUpperCase() });
  }
  const downs = sent.filter((s) => s.params.type === "keyDown");
  const ups = sent.filter((s) => s.params.type === "keyUp");
  for (let i = 0; i < downs.length; i++) {
    const hold = ups[i].at - downs[i].at;
    assert.ok(hold >= 30 && hold <= 91, `hold ${hold}`);
    if (i > 0) {
      const gap = downs[i].at - ups[i - 1].at;
      assert.ok(gap >= 50 && gap <= 171, `gap ${gap}`);
    }
  }
  const intervals = downs.slice(1).map((d, i) => d.at - downs[i].at);
  const mean = intervals.reduce((a, b) => a + b, 0) / intervals.length;
  assert.ok(mean >= 80, `mean ${mean}`);
  assert.ok(log.query("T1", 0).every((r) => r.kind === "key" && r.synthesized === false && r.key));
});

test("input: modifier chord — Shift down, A down shortly after, ups in order", async () => {
  const { dispatch, sent } = setup();
  await dispatch("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Shift", code: "ShiftLeft" });
  await dispatch("Input.dispatchKeyEvent", { type: "keyDown", key: "A", code: "KeyA", text: "A" });
  await dispatch("Input.dispatchKeyEvent", { type: "keyUp", key: "A", code: "KeyA" });
  await dispatch("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft" });
  const [sd, ad, au, su] = sent;
  assert.ok(ad.at - sd.at >= 20 && ad.at - sd.at <= 61);
  assert.ok(au.at - ad.at >= 30);
  assert.ok(su.at - au.at >= 15);
});

test("input: insertText — one character waits 50–170 ms after the previous key, several go at once", async () => {
  const { dispatch, sent, log } = setup();
  await dispatch("Input.insertText", { text: "한" });
  await dispatch("Input.insertText", { text: "글" });
  const gap = sent[1].at - sent[0].at;
  assert.ok(gap >= 50 && gap <= 171, `gap ${gap}`);
  const before = sent.length;
  const t0 = sent.at(-1).at;
  await dispatch("Input.insertText", { text: "long pasted text" });
  assert.equal(sent.length, before + 1);
  assert.ok(sent.at(-1).at - t0 <= 2, "multi-char insertText is not delayed");
  assert.ok(log.query("T1", 0).every((r) => r.kind === "text" && r.type === "insertText"));
});

test("input: wheel 600 in one request → six ticks of 100, burst gaps 16–40 ms, ≤ 800 ms", async () => {
  const { dispatch, sent, clock } = setup();
  await dispatch(...mouse("mouseMoved", 300, 300));
  sent.length = 0;
  // First wheel tick after an earlier one: start from a known wheel time.
  const t0 = clock.now();
  await dispatch(...mouse("mouseWheel", 300, 300, { deltaX: 0, deltaY: 600 }));
  const t1 = clock.now();
  assert.equal(sent.length, 6);
  assert.ok(sent.every((s) => s.params.deltaY === 100 && s.params.deltaX === 0));
  for (let i = 1; i < sent.length; i++) {
    const gap = sent[i].at - sent[i - 1].at;
    assert.ok(gap >= 16 && gap <= 41, `gap ${gap}`);
  }
  assert.ok(t1 - t0 <= 800, `duration ${t1 - t0}`);
});

/** SDK scroll-motion.ts easing for one motion; returns per-step deltas. */
function sdkMotion(total) {
  const steps = Math.abs(total) <= 120 ? 1 : Math.min(12, Math.ceil(Math.abs(total) / 80));
  const out = [];
  let emitted = 0;
  for (let s = 1; s <= steps; s++) {
    const p = s / steps;
    const cum = s === steps ? total : total * p * p * (3 - 2 * p);
    out.push(cum - emitted);
    emitted = cum;
  }
  return out;
}

test("input: long scroll — same-point steps stay short; multi-tick requests keep burst gaps", async () => {
  const { dispatch, sent, clock } = setup();
  await dispatch(...mouse("mouseMoved", 300, 300));
  sent.length = 0;
  const t0 = clock.now();
  const motions = [800, 800, 658]; // 2,258 px like the failing E2E case
  const firstTickOfMotion = [];
  for (const [m, total] of motions.entries()) {
    if (m > 0) clock.advance(300); // the SDK checks visibility between motions
    firstTickOfMotion.push(sent.length);
    for (const d of sdkMotion(total)) {
      await dispatch(...mouse("mouseWheel", 300, 300, { deltaX: 0, deltaY: d }));
      clock.advance(8); // SDK STEP_INTERVAL_MS
    }
  }
  const wheels = sent.filter((s) => s.params.type === "mouseWheel");
  assert.ok(wheels.every((s) => s.params.deltaY % 100 === 0 || s === wheels.at(-1)));
  for (let i = 1; i < wheels.length; i++) {
    const gap = wheels[i].at - wheels[i - 1].at;
    if (firstTickOfMotion.includes(i)) assert.ok(gap >= 30, `between motions ${gap}`);
    else assert.ok(gap >= 0 && gap <= 41, `inside motion ${gap} at ${i}`);
  }
  // Scroll time (excluding the 2×300 ms the SDK spends between motions) well under the old 2.9 s.
  assert.ok(clock.now() - t0 - 600 < 1200, `took ${clock.now() - t0 - 600} ms`);
});

test("input: wheel timing is configurable (timing option and WWT_INPUT_TIMING)", () => {
  const prev = process.env.WWT_INPUT_TIMING;
  process.env.WWT_INPUT_TIMING = JSON.stringify({ wheelBurstGapMs: [10, 30] });
  try {
    const h = new InputHumanizer({ log: new RingAgentInputLog(), timing: { wheelGapMs: [40, 100] } });
    assert.deepEqual(h.timing.wheelBurstGapMs, [10, 30]);
    assert.deepEqual(h.timing.wheelGapMs, [40, 100]);
  } finally {
    if (prev === undefined) delete process.env.WWT_INPUT_TIMING;
    else process.env.WWT_INPUT_TIMING = prev;
  }
});

test("input: huge wheel delta stays within 800 ms using bigger 100-multiple ticks", async () => {
  const { dispatch, sent, clock } = setup();
  await dispatch(...mouse("mouseMoved", 300, 300));
  await dispatch(...mouse("mouseWheel", 300, 300, { deltaY: 100 }));
  sent.length = 0;
  const t0 = clock.now();
  await dispatch(...mouse("mouseWheel", 300, 300, { deltaY: -5000 }));
  assert.ok(clock.now() - t0 <= 800, `duration ${clock.now() - t0}`);
  assert.ok(sent.length <= DEFAULT_HUMANIZER_TIMING.wheelMaxTicks);
  assert.ok(sent.every((s) => s.params.deltaY % 100 === 0));
  assert.equal(sent.reduce((a, s) => a + s.params.deltaY, 0), -5000);
});

test("input: SDK eased wheel steps are regrouped into 100-unit ticks; remainder flushed on idle", async () => {
  const { dispatch, sent, h, timers } = setup();
  await dispatch(...mouse("mouseMoved", 300, 300));
  sent.length = 0;
  // Same easing as the SDK's dispatchWheelMotion for deltaY 650.
  const total = 650;
  const steps = Math.min(12, Math.ceil(total / 80));
  let emitted = 0;
  for (let s = 1; s <= steps; s++) {
    const p = s / steps;
    const cum = s === steps ? total : total * p * p * (3 - 2 * p);
    const r = await dispatch(...mouse("mouseWheel", 300, 300, { deltaX: 0, deltaY: cum - emitted }));
    assert.ok(!r.error);
    emitted = cum;
  }
  assert.ok(sent.every((s) => s.params.deltaY === 100), JSON.stringify(sent.map((s) => s.params.deltaY)));
  assert.equal(sent.length, 6);
  assert.equal(h.hasPending("T1"), true);
  const timer = timers.filter((t) => !t.cancelled).at(-1);
  assert.ok(timer, "idle flush scheduled");
  timer.fn();
  await h.flush("T1");
  assert.equal(h.hasPending("T1"), false);
  assert.equal(sent.at(-1).params.deltaY, 50);
  assert.equal(sent.reduce((a, s) => a + s.params.deltaY, 0), 650);
});

test("input: a click after a wheel remainder flushes the remainder first", async () => {
  const { dispatch, sent } = setup();
  await dispatch(...mouse("mouseMoved", 300, 300));
  await dispatch(...mouse("mouseWheel", 300, 300, { deltaY: 140 }));
  sent.length = 0;
  await dispatch(...mouse("mousePressed", 300, 300, { button: "left", buttons: 1 }));
  assert.equal(sent[0].params.type, "mouseWheel");
  assert.equal(sent[0].params.deltaY, 40);
});

test("input: WWT_INPUT=direct mode passes commands 1:1 but still logs them", async () => {
  const { dispatch, sent, log } = setup({ mode: "direct" });
  await dispatch(...mouse("mouseMoved", 10, 10));
  await dispatch(...mouse("mousePressed", 400, 400, { button: "left", buttons: 1 }));
  await dispatch(...mouse("mouseWheel", 400, 400, { deltaY: 600 }));
  assert.equal(sent.length, 3);
  assert.equal(sent[1].params.force, undefined);
  assert.equal(log.query("T1", 0).length, 3);
});

test("input: env WWT_INPUT=direct selects direct mode", () => {
  const prev = process.env.WWT_INPUT;
  process.env.WWT_INPUT = "direct";
  try {
    assert.equal(new InputHumanizer({ log: new RingAgentInputLog() }).mode, "direct");
  } finally {
    if (prev === undefined) delete process.env.WWT_INPUT;
    else process.env.WWT_INPUT = prev;
  }
  assert.equal(new InputHumanizer({ log: new RingAgentInputLog() }).mode, process.env.WWT_INPUT === "direct" ? "direct" : "human");
});

test("input: an error in the middle of a trajectory is returned and stops the sequence", async () => {
  const { dispatch, sent } = setup({ fail: (m, p, n) => n === 5 });
  const r = await dispatch(...mouse("mousePressed", 500, 500, { button: "left", buttons: 1 }));
  assert.equal(r.error.message, "boom");
  assert.equal(sent.length, 5);
});

test("input: per-target serialization — same target in order, other targets independent", async () => {
  const { h, send, sent } = setup();
  const a = h.dispatch({ method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "a" }, sessionId: "SA", targetId: "A" }, send);
  const b = h.dispatch({ method: "Input.dispatchKeyEvent", params: { type: "keyUp", key: "a" }, sessionId: "SA", targetId: "A" }, send);
  const c = h.dispatch({ method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "z" }, sessionId: "SB", targetId: "B" }, send);
  await Promise.all([a, b, c]);
  const onA = sent.filter((s) => s.sessionId === "SA").map((s) => s.params.type);
  assert.deepEqual(onA, ["keyDown", "keyUp"]);
  assert.equal(sent.filter((s) => s.sessionId === "SB").length, 1);
  assert.ok(h.lastPosition("A") === undefined);
});

test("input: RingAgentInputLog keeps per-target order, caps size, queries by sentAt", () => {
  const log = new RingAgentInputLog({ perTarget: 5 });
  for (let i = 0; i < 8; i++) log.append({ targetId: "T", kind: "mouse", type: "mouseMoved", sentAt: 1000 + i, synthesized: true });
  log.append({ targetId: "U", kind: "key", type: "keyDown", sentAt: 5, synthesized: false });
  const all = log.query("T", 0);
  assert.equal(all.length, 5);
  assert.deepEqual(all.map((r) => r.sentAt), [1003, 1004, 1005, 1006, 1007]);
  assert.deepEqual(log.query("T", 1006).map((r) => r.sentAt), [1006, 1007]);
  assert.equal(log.query("nope", 0).length, 0);
  const r = all[0];
  log.ack(r, 2000);
  assert.equal(r.ackAt, 2000);
  log.forget("T");
  assert.equal(log.query("T", 0).length, 0);
});

test("input: shouldContinue gate stops a gesture between pieces with a user-control transport error", async () => {
  const { h, dispatch, sent, log } = setup();
  let allowed = 10;
  h.setShouldContinue(() => allowed-- > 0);
  const r = await dispatch(...mouse("mousePressed", 500, 500, { button: "left", buttons: 1 }));
  assert.equal(sent.length, 10);
  assert.equal(r.transportError.error_code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  assert.ok(r.error);
  assert.equal(log.query("T1", 0).length, 10, "only pieces actually sent are logged");
  assert.ok(!sent.some((s) => s.params.type === "mousePressed"));
  h.setShouldContinue(undefined);
});

test("input: releases (keyUp, mouseReleased) still go out after the user took over", async () => {
  // The SDK's keyUp/mouseReleased already passed the ownership ledger (which then thinks nothing is
  // pressed); if the gate dropped them while they waited for their hold time, the key/button stayed down.
  const { h, dispatch, sent } = setup();
  await dispatch("Input.dispatchKeyEvent", { type: "keyDown", key: "s", code: "KeyS", text: "s" });
  h.setShouldContinue(() => false); // the user takes over during the hold
  const up = await dispatch("Input.dispatchKeyEvent", { type: "keyUp", key: "s", code: "KeyS" });
  assert.ok(!up.error, "release is not refused");
  assert.equal(sent.filter((s) => s.method === "Input.dispatchKeyEvent").map((s) => s.params.type).join(","), "keyDown,keyUp");
  const down2 = await dispatch("Input.dispatchKeyEvent", { type: "keyDown", key: "t", code: "KeyT", text: "t" });
  assert.equal(down2.transportError?.error_code, "BTWIN_TASK_SPACE_USER_IN_CONTROL", "new presses are still gated");
  h.setShouldContinue(undefined);
  await dispatch(...mouse("mousePressed", 100, 100, { button: "left", buttons: 1, clickCount: 1 }));
  sent.length = 0;
  h.setShouldContinue(() => false);
  // a drag release far away: the trajectory is cut, but the button is released where the pointer is
  const rel = await dispatch(...mouse("mouseReleased", 400, 400, { button: "left", buttons: 0, clickCount: 1 }));
  assert.equal(rel.transportError?.error_code, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  const released = sent.filter((s) => s.params.type === "mouseReleased");
  assert.equal(released.length, 1);
  assert.deepEqual([released[0].params.x, released[0].params.y], [100, 100]);
  h.setShouldContinue(undefined);
});

test("input: a full trajectory lasts at least minMoveMs (≥ 15 frames after Chrome coalescing, G5)", async () => {
  for (let run = 0; run < 30; run++) {
    // Worst case RNG for duration: few points, short gaps.
    const { dispatch, sent } = setup({ random: () => 0 });
    await dispatch(...mouse("mouseMoved", 10, 10));
    sent.length = 0;
    await dispatch(...mouse("mouseMoved", 600, 400));
    const dur = sent.at(-1).at - sent[0].at;
    assert.ok(dur >= 300 - 1, `duration ${dur}`);
    for (let i = 1; i < sent.length; i++) assert.ok(sent[i].at - sent[i - 1].at <= 23);
  }
});

test("input: wheel ticks inside one request are not held back by Chrome's ack", async () => {
  // Each ack takes 45 ms; ticks must still be 16–40 ms apart.
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; } };
  const log = new RingAgentInputLog();
  // Fast-page path (acks well under wheelSlowAckMs): backpressure off for this check.
  const h = new InputHumanizer({ log, clock, mode: "human", wheelMode: "human", timing: { wheelMaxInflight: 64, wheelSlowAckMs: 1e9, wheelAwaitLast: false, wheelAwaitLastHuman: false }, setTimer: () => ({ cancel() {} }) });
  const sent = [];
  const send = (method, params) => {
    if (method === "Page.getLayoutMetrics") return Promise.resolve({ result: {} }); // wheelPlainPoint's viewport read
    sent.push({ params, at: clock.now() });
    return new Promise((r) => setTimeout(() => r({ result: {} }), 0)).then((x) => { clock.t += 45; return x; });
  };
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  await d({ type: "mouseMoved", x: 300, y: 300 });
  await d({ type: "mouseWheel", x: 300, y: 300, deltaY: 100 });
  sent.length = 0;
  await d({ type: "mouseWheel", x: 300, y: 300, deltaY: 600 });
  assert.equal(sent.length, 6);
  for (let i = 1; i < sent.length; i++) {
    const gap = sent[i].at - sent[i - 1].at;
    assert.ok(gap >= 16 && gap <= 41, `gap ${gap} (ack must not be awaited between ticks)`);
  }
});

test("input: successive SDK wheel steps are not serialized on Chrome acks", async () => {
  // 40 slow acks must not stretch a scroll-into-view chain past the popup waiter budget.
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; } };
  const h = new InputHumanizer({
    log: new RingAgentInputLog(),
    clock,
    mode: "human",
    wheelMode: "human",
    // Fast-page path: backpressure off (wheelMaxInflight / wheelSlowAckMs are covered by the wheel-trap test).
    timing: { wheelGapMs: [20, 20], wheelBurstGapMs: [20, 20], wheelBurstWindowMs: 60, wheelMaxInflight: 64, wheelSlowAckMs: 1e9, wheelAwaitLast: false, wheelAwaitLastHuman: false },
    setTimer: () => ({ cancel() {} }),
  });
  let inflight = 0;
  const send = (method, params) => {
    if (params.type !== "mouseWheel") return Promise.resolve({ result: {} });
    inflight += 1;
    return new Promise((resolve) => {
      setTimeout(() => {
        inflight -= 1;
        clock.t += 80; // ack latency must not gate the next SDK step
        resolve({ result: {} });
      }, 5);
    });
  };
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  await d({ type: "mouseMoved", x: 300, y: 300 });
  const t0 = clock.now();
  for (let i = 0; i < 40; i++) await d({ type: "mouseWheel", x: 300, y: 300, deltaY: 100 });
  const elapsed = clock.now() - t0;
  assert.ok(elapsed < 2000, `scroll chain must not wait for acks; took ${elapsed} ms`);
  assert.equal(inflight, 40, "acks still in flight after the request returns");
});

test("input: same-point wheels keep burst gaps even when SDK re-measure exceeds wheelBurstWindowMs", async () => {
  // random=0 → burst=16, slow first-notch=30. After idle > wheelBurstWindowMs, rapid
  // same-point wheels must still use burst gaps (not 30 ms each). Gaps only: no wait for the last ack.
  const { dispatch, clock } = setup({ random: () => 0, timing: { wheelAwaitLast: false, wheelAwaitLastHuman: false } });
  await dispatch(...mouse("mouseMoved", 100, 100));
  await dispatch("Input.dispatchMouseEvent", { type: "mouseWheel", x: 100, y: 100, deltaY: 100 });
  clock.advance(100); // past wheelBurstWindowMs; same-point must still be inBurst
  let waited = 0;
  const realSleep = clock.sleep.bind(clock);
  clock.sleep = async (ms) => {
    waited += ms;
    return realSleep(ms);
  };
  for (let i = 0; i < 5; i++) await dispatch("Input.dispatchMouseEvent", { type: "mouseWheel", x: 100, y: 100, deltaY: 100 });
  // First after idle: deadline already passed → 0; next four use wheelSamePointGapMs (0 with random=0).
  assert.equal(waited, 0, `same-point gaps after idle must be short, got ${waited}`);
});

test("input: wheelCoalesce (opt-in) sends one 100-multiple event per SDK step inside a motion", async () => {
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; } };
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", timing: { wheelCoalesce: true }, setTimer: () => ({ cancel() {} }) });
  const sent = [];
  const send = async (m, params) => (sent.push(params), (clock.t += 1), { result: {} });
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  await d({ type: "mouseMoved", x: 300, y: 300 });
  sent.length = 0;
  for (const dy of [30, 260, 260, 260, 90]) {
    await d({ type: "mouseWheel", x: 300, y: 300, deltaY: dy });
    clock.t += 8;
  }
  const wheels = sent.filter((p) => p.type === "mouseWheel");
  assert.ok(wheels.every((p) => p.deltaY % 100 === 0), JSON.stringify(wheels.map((p) => p.deltaY)));
  assert.ok(wheels.length <= 5, `one event per step, got ${wheels.length}`);
  assert.ok(wheels.some((p) => p.deltaY >= 200), "multi-notch events");
  assert.equal(h.timing.wheelCoalesce, true);
  assert.equal(new InputHumanizer({ log: new RingAgentInputLog() }).timing.wheelCoalesce, false, "off by default");
});

test("input: a move whose acks never come is reported done after moveAckWaitMs, and later input on that tab is not stalled", async () => {
  const log = new RingAgentInputLog();
  const h = new InputHumanizer({ log, clock: { now: () => Date.now(), sleep: async () => {} }, mode: "human", timing: { moveAckWaitMs: 100, queueHoldMs: 300 }, setTimer: () => ({ cancel() {} }) });
  let stuck = true;
  const sent = [];
  const send = (m, params) => {
    sent.push(params.type);
    if (params.type === "mouseMoved" && stuck) return new Promise(() => {}); // Chrome never acks
    return Promise.resolve({ result: {} });
  };
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  const t0 = Date.now();
  const r = await d({ type: "mouseMoved", x: 400, y: 300, button: "none", buttons: 0 });
  assert.deepEqual(r, { result: {} });
  assert.ok(Date.now() - t0 < 1000, `move reported after ${Date.now() - t0} ms`);
  stuck = false;
  const r2 = await d({ type: "mousePressed", x: 400, y: 300, button: "left", buttons: 1 });
  assert.ok(!r2.error);
  assert.ok(sent.includes("mousePressed"));
});

test("input: trajectory returns on the last-point ack without waiting for slow intermediate acks", async () => {
  // Simulates Chrome still owing acks for early Bézier points while the final
  // mouseMoved has already been acknowledged — the following press must not wait
  // for those stragglers (E2E page.waitForEvent("popup") 3 s budget).
  const log = new RingAgentInputLog();
  const h = new InputHumanizer({
    log,
    clock: { now: () => Date.now(), sleep: async () => {} },
    mode: "human",
    wheelMode: "human",
    timing: { moveAckWaitMs: 500, movePoints: [18, 18], minMoveMs: 0, moveGapMs: [0, 0] },
    setTimer: () => ({ cancel() {} }),
  });
  let moveCount = 0;
  const pending = [];
  const send = (m, params) => {
    if (params.type !== "mouseMoved") return Promise.resolve({ result: {} });
    moveCount += 1;
    if (moveCount < 18) {
      return new Promise((resolve) => pending.push(resolve)); // intermediate acks hang
    }
    return Promise.resolve({ result: { last: true } }); // last point acks immediately
  };
  const t0 = Date.now();
  const r = await h.dispatch(
    { method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 400, y: 300, button: "none", buttons: 0 }, sessionId: "S", targetId: "T" },
    send,
  );
  const elapsed = Date.now() - t0;
  assert.equal(moveCount, 18);
  assert.deepEqual(r, { result: { last: true } });
  assert.ok(elapsed < 200, `must not wait for intermediate acks; took ${elapsed} ms`);
  for (const resolve of pending) resolve({ result: {} });
});

test("input: a request blocked on a never-acked press does not hold later input past queueHoldMs", async () => {
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock: { now: () => Date.now(), sleep: async () => {} }, mode: "human", timing: { queueHoldMs: 200 }, setTimer: () => ({ cancel() {} }) });
  const sent = [];
  const send = (m, params) => (sent.push(params.type ?? m), params.type === "mouseReleased" ? new Promise(() => {}) : Promise.resolve({ result: {} }));
  const d = (method, params) => h.dispatch({ method, params, sessionId: "S", targetId: "T" }, send);
  await d("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 });
  await d("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10, button: "left", buttons: 1 });
  void d("Input.dispatchMouseEvent", { type: "mouseReleased", x: 10, y: 10, button: "left", buttons: 0 }); // e.g. opened alert()
  const t0 = Date.now();
  await d("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter" });
  assert.ok(Date.now() - t0 < 1500, `next input waited ${Date.now() - t0} ms`);
  assert.ok(sent.includes("keyDown"));
});

test("input: wheelMode 'jump' — first request and single wheels stay 100-unit ticks; big steps inside a motion send one tick of 100 and jump the rest from an isolated world", async () => {
  const { wheelModeFromEnv } = await import("../dist/input/index.js");
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; } };
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", wheelMode: "jump", setTimer: () => ({ cancel() {} }) });
  const sent = [];
  let ctxMade = 0;
  let evalFails = 1; // first evaluate fails (stale world) → a new world is made once
  const send = async (m, params) => {
    sent.push({ m, params });
    clock.t += 1;
    if (m === "Page.getFrameTree") return { result: { frameTree: { frame: { id: "F" } } } };
    if (m === "Page.createIsolatedWorld") return { result: { executionContextId: 100 + ++ctxMade } };
    if (m === "Runtime.evaluate") {
      if (evalFails-- > 0) return { error: { code: -32000, message: "Cannot find context with specified id" } };
      return { result: { result: { value: 1 } } };
    }
    return { result: {} };
  };
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  await d({ type: "mouseMoved", x: 300, y: 300 });
  sent.length = 0;
  // an SDK auto-scroll: a burst of steps a few ms apart
  for (const dy of [390, 390, 390, 120]) {
    await d({ type: "mouseWheel", x: 300, y: 300, deltaY: dy });
    clock.t += 8;
  }
  const wheels = sent.filter((s) => s.params.type === "mouseWheel").map((s) => s.params.deltaY);
  assert.ok(wheels.every((v) => v === 100), `only 100-unit wheel events: ${wheels}`);
  const evals = sent.filter((s) => s.m === "Runtime.evaluate");
  // first step (not in a motion yet): 3 ticks + carry 90; steps 2–3 jump (≥ 300 pending), step 4 (210 pending) ticks
  assert.equal(evals.length, 3, "two jumps, one retried after a stale world");
  assert.match(evals[1].params.expression, /\(300, 300, 380\)$/, evals[1].params.expression.slice(-30));
  assert.equal(evals[1].params.contextId, 102);
  assert.equal(ctxMade, 2);
  // the tick of a jumped step goes out before its jump
  const order = sent.map((s) => (s.m === "Runtime.evaluate" ? "J" : s.params?.type === "mouseWheel" ? "W" : "")).join("");
  assert.match(order, /^WWW.*WJ.*WJ/);
  // a single wheel request (page.mouse.wheel) is never jumped
  clock.t += 500;
  sent.length = 0;
  await d({ type: "mouseWheel", x: 300, y: 300, deltaY: 600 });
  assert.equal(sent.filter((s) => s.m === "Runtime.evaluate").length, 0);
  assert.equal(new InputHumanizer({ log: new RingAgentInputLog() }).wheelMode, "fast", "fast by default");
  assert.equal(wheelModeFromEnv({ WWT_WHEEL_MODE: "jump" }), "jump");
  assert.equal(wheelModeFromEnv({ WWT_WHEEL_MODE: "coalesce" }), "fast");
  assert.equal(wheelModeFromEnv({}), "fast");
  assert.equal(wheelModeFromEnv({ WWT_WHEEL_MODE: "human" }), "human");
});

test("input: wheelMode 'fast' — inside a motion every step goes out in full as 100-unit ticks 6.5–17.5 ms apart (accelerating), no jump; first request unchanged", async () => {
  const { wheelModeFromEnv } = await import("../dist/input/index.js");
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; } };
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", wheelMode: "fast", setTimer: () => ({ cancel() {} }) });
  const sent = [];
  const send = async (m, params) => (sent.push({ m, params, at: clock.now() }), { result: {} });
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  await d({ type: "mouseMoved", x: 300, y: 300 });
  sent.length = 0;
  for (const dy of [390, 790, 790, 120]) {
    await d({ type: "mouseWheel", x: 300, y: 300, deltaY: dy });
    clock.t += 8;
  }
  assert.equal(sent.filter((s) => s.m !== "Input.dispatchMouseEvent" && s.m !== "Page.getLayoutMetrics").length, 0, "no jump, no evaluate");
  const wheels = sent.filter((s) => s.params.type === "mouseWheel");
  assert.ok(wheels.every((s) => s.params.deltaY === 100), JSON.stringify(wheels.map((s) => s.params.deltaY)));
  assert.equal(wheels.length * 100, 2000, "everything sent as ticks (90 carried)");
  // ticks of requests 2+ (after the first request's 3 human ticks) are 6.5–17.5 ms apart, faster later
  const gaps = wheels.slice(3).map((s, i, a) => (i ? s.at - a[i - 1].at : null)).filter((g) => g !== null && g < 30);
  assert.ok(gaps.length >= 10 && gaps.every((g) => g >= 6.5 && g <= 17.5), JSON.stringify(gaps));
  assert.ok(Math.min(...gaps.slice(8)) < Math.max(...gaps.slice(0, 3)), "accelerates");
  assert.equal(wheelModeFromEnv({ WWT_WHEEL_MODE: "fast" }), "fast");
});

test("input: wheelMode 'jump' — same-point continuation counts as one motion only within wheelMotionWindowMs", async () => {
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; } };
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", wheelMode: "jump", setTimer: () => ({ cancel() {} }) });
  const sent = [];
  const send = async (m, params) => {
    sent.push({ m, params });
    clock.t += 1;
    if (m === "Page.getFrameTree") return { result: { frameTree: { frame: { id: "F" } } } };
    if (m === "Page.createIsolatedWorld") return { result: { executionContextId: 7 } };
    return { result: { result: { value: 1 } } };
  };
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  await d({ type: "mouseMoved", x: 300, y: 300 });
  await d({ type: "mouseWheel", x: 300, y: 300, deltaY: 400 });
  clock.t += 200; // SDK re-measuring between scroll-into-view steps
  sent.length = 0;
  await d({ type: "mouseWheel", x: 300, y: 300, deltaY: 400 });
  assert.equal(sent.filter((s) => s.m === "Runtime.evaluate").length, 1, "jumped: same point within 300 ms");
  clock.t += 500;
  sent.length = 0;
  await d({ type: "mouseWheel", x: 300, y: 300, deltaY: 400 });
  assert.equal(sent.filter((s) => s.m === "Runtime.evaluate").length, 0, "not jumped: a separate wheel 500 ms later");
});

// ------------------------------------------------------------------ interrupt() (co-work)

function interruptRig() {
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; await new Promise((r) => setImmediate(r)); } };
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", setTimer: () => ({ cancel() {} }) });
  const sent = [];
  let onSend = () => {};
  const send = async (m, params) => {
    sent.push({ m, params });
    clock.t += 1;
    onSend(sent.length);
    return { result: {} };
  };
  const mouse = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  const key = (params) => h.dispatch({ method: "Input.dispatchKeyEvent", params, sessionId: "S", targetId: "T" }, send);
  return { h, sent, mouse, key, setOnSend: (f) => (onSend = f) };
}

test("input: interrupt() cuts a click mid-trajectory — no press goes out, the agent gets BTWIN_INPUT_INTERRUPTED; later input runs normally", async () => {
  const { INPUT_INTERRUPTED_CODE } = await import("../dist/input/index.js");
  const { h, sent, mouse, setOnSend } = interruptRig();
  await mouse({ type: "mouseMoved", x: 10, y: 10 });
  sent.length = 0;
  let interrupted;
  setOnSend((n) => { if (n === 5 && !interrupted) interrupted = h.interrupt("T"); });
  const r = await mouse({ type: "mousePressed", x: 600, y: 400, button: "left", buttons: 1, clickCount: 1 });
  assert.equal(r.transportError?.error_code, INPUT_INTERRUPTED_CODE);
  assert.ok(sent.length >= 5 && sent.length < 12, `stopped right after the interrupt, sent ${sent.length}`);
  assert.equal(sent.filter((s) => s.params.type === "mousePressed").length, 0, "no press");
  assert.deepEqual(await interrupted, { buttons: [], keys: [] }, "nothing was held");
  setOnSend(() => {});
  const r2 = await mouse({ type: "mousePressed", x: 600, y: 400, button: "left", buttons: 1, clickCount: 1 });
  assert.equal(r2.error, undefined, "a request after the interrupt runs");
  assert.equal(sent.filter((s) => s.params.type === "mousePressed").length, 1);
});

test("input: interrupt() releases a held button where the pointer is and a held key; reports them", async () => {
  const { h, sent, mouse, key } = interruptRig();
  await mouse({ type: "mouseMoved", x: 100, y: 100 });
  await mouse({ type: "mousePressed", x: 100, y: 100, button: "left", buttons: 1, clickCount: 1 });
  await key({ type: "rawKeyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, modifiers: 8 });
  sent.length = 0;
  const res = await h.interrupt("T");
  assert.deepEqual(res, { buttons: ["left"], keys: ["Shift"] });
  const rel = sent.find((s) => s.params.type === "mouseReleased");
  assert.ok(rel && rel.params.x === 100 && rel.params.y === 100 && rel.params.button === "left");
  const up = sent.find((s) => s.params.type === "keyUp");
  assert.ok(up && up.params.key === "Shift" && up.params.code === "ShiftLeft");
  // released once only
  sent.length = 0;
  assert.deepEqual(await h.interrupt("T"), { buttons: [], keys: [] });
  assert.equal(sent.length, 0);
});

test("input: interrupt() — requests queued before it fail without sending; wheel carry is dropped; unknown target is a no-op", async () => {
  const { INPUT_INTERRUPTED_CODE } = await import("../dist/input/index.js");
  const { h, sent, mouse, key } = interruptRig();
  await mouse({ type: "mouseMoved", x: 300, y: 300 });
  await mouse({ type: "mouseWheel", x: 300, y: 300, deltaY: 150 }); // 50 carried
  assert.equal(h.hasPending("T"), true);
  sent.length = 0;
  const queued = [key({ type: "keyDown", key: "a", code: "KeyA", text: "a" }), key({ type: "keyDown", key: "b", code: "KeyB", text: "b" })];
  const res = h.interrupt("T");
  const rs = await Promise.all(queued);
  await res;
  assert.ok(rs.every((r) => r.transportError?.error_code === INPUT_INTERRUPTED_CODE), JSON.stringify(rs));
  assert.equal(sent.filter((s) => s.params.type === "keyDown").length, 0, "nothing typed");
  assert.equal(h.hasPending("T"), false, "carried wheel delta dropped");
  assert.deepEqual(await h.interrupt("nope"), { buttons: [], keys: [] });
});

test("input: setShouldPause — pieces wait while the hook says so and then the gesture goes on without error; releases are not held; interrupt() still cuts a paused request", async () => {
  const { INPUT_INTERRUPTED_CODE } = await import("../dist/input/index.js");
  const { h, sent, mouse, key } = interruptRig();
  await mouse({ type: "mouseMoved", x: 10, y: 10 });
  let hold = false;
  const asked = [];
  h.setShouldPause((tab) => (asked.push(tab), hold));
  sent.length = 0;
  hold = true;
  const p = key({ type: "keyDown", key: "a", code: "KeyA", text: "a" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 0, "held while the user is using the page");
  hold = false;
  const r = await p;
  assert.equal(r.error, undefined);
  assert.equal(sent.filter((s) => s.params.type === "keyDown").length, 1, "sent after the pause");
  assert.ok(asked.includes("T"));
  // a release is never held
  hold = true;
  sent.length = 0;
  await key({ type: "keyUp", key: "a", code: "KeyA" });
  assert.equal(sent.filter((s) => s.params.type === "keyUp").length, 1);
  // interrupt during a pause stops the paused request
  const q = key({ type: "keyDown", key: "b", code: "KeyB", text: "b" });
  await new Promise((r2) => setTimeout(r2, 10));
  await h.interrupt("T");
  const rq = await q;
  assert.equal(rq.transportError?.error_code, INPUT_INTERRUPTED_CODE);
  hold = false;
  h.setShouldPause(undefined);
});

test("input: wheel backpressure (default) — a page whose wheel handler blocks gets one tick in flight and the request waits for it (E2E wheel trap); fast pages keep up to wheelMaxInflight", async () => {
  // sleep lets real time pass (the fake acks below resolve on 2 ms real timers)
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; await new Promise((r) => setTimeout(r, 1)); } };
  // defaults: at most 2 in flight, slow page (ack or unacked tick older than 60 ms) → one in flight + wait for the last tick
  const ADAPT = {};
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", timing: ADAPT, setTimer: () => ({ cancel() {} }) });
  let ackMs = 400; // virtual ms per wheel event (blocking handler)
  let inflight = 0;
  let maxInflight = 0;
  const send = (method, params) => {
    if (params.type !== "mouseWheel") return Promise.resolve({ result: {} });
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    const lat = ackMs;
    return new Promise((resolve) => {
      setTimeout(() => {
        inflight -= 1;
        clock.t += lat; // the ack arrives `lat` virtual ms after the send
        resolve({ result: {} });
      }, 2);
    });
  };
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  await d({ type: "mouseMoved", x: 300, y: 300 });
  for (let i = 0; i < 6; i++) await d({ type: "mouseWheel", x: 300, y: 300, deltaY: 100 });
  assert.equal(h.timing.wheelMaxInflight, 2);
  assert.ok(maxInflight <= 2, `never more than wheelMaxInflight before slowness is seen: ${maxInflight}`);
  assert.equal(inflight, 0, "a slow page leaves no backlog when the request returns");
  // fast page: acks in 20 ms → several ticks in flight, no per-request wait
  const h2 = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", timing: ADAPT, setTimer: () => ({ cancel() {} }) });
  const d2 = (params) => h2.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T2" }, send);
  ackMs = 20;
  inflight = 0;
  maxInflight = 0;
  await d2({ type: "mouseMoved", x: 300, y: 300 });
  await d2({ type: "mouseWheel", x: 300, y: 300, deltaY: 600 });
  assert.ok(maxInflight >= 1 && maxInflight <= 2, String(maxInflight));
});

test("input: wheel backpressure — an ordinary page whose acks take ~70 ms (a busy Windows PC) is not a slow page: ticks keep two in flight", async () => {
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; await new Promise((r) => setTimeout(r, 1)); } };
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", setTimer: () => ({ cancel() {} }) });
  assert.ok(h.timing.wheelSlowAckMs > 115, "above ordinary acks measured on that PC (p90 71, max 115 ms)");
  assert.ok(h.timing.wheelSlowAckMs < 400, "below a blocking wheel handler (E2E wheel trap: 400 ms)");
  let inflight = 0;
  let acked = 0;
  let maxAfterFirstAck = 0;
  const send = (method, params) => {
    if (params.type !== "mouseWheel") return Promise.resolve({ result: {} });
    inflight += 1;
    if (acked > 0) maxAfterFirstAck = Math.max(maxAfterFirstAck, inflight);
    return new Promise((resolve) => {
      setTimeout(() => {
        inflight -= 1;
        acked += 1;
        clock.t += 70;
        resolve({ result: {} });
      }, 2);
    });
  };
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  await d({ type: "mouseMoved", x: 300, y: 300 });
  for (let i = 0; i < 4; i++) await d({ type: "mouseWheel", x: 300, y: 300, deltaY: 500 });
  assert.equal(maxAfterFirstAck, 2, "still two ticks in flight after acks of 70 ms (60 ms used to serialize them)");
});

/**
 * A virtual-time page. `frames`: the main thread is free, a wheel tick is acked at the next frame (one
 * frame every `ms`; ticks waiting together are acked together, as Chrome merges them) — the rich page layer on an
 * integrated-GPU laptop. `block`: each tick runs a handler that holds the main thread `ms` (E2E wheel trap), and an
 * evaluate waits for it.
 */
function slowWheelPage(kind, ms) {
  const timers = [];
  const clock = {
    t: 1_700_000_000_000,
    now() { return this.t; },
    at(due, value) { return new Promise((resolve) => { timers.push({ due, resolve, value }); timers.sort((a, b) => a.due - b.due); }); },
    async sleep(d) {
      const end = this.t + d;
      while (timers.length && timers[0].due <= end) { const x = timers.shift(); this.t = Math.max(this.t, x.due); x.resolve(x.value); }
      this.t = end;
      await new Promise((r) => setImmediate(r));
    },
  };
  const page = { kind, ms, busyUntil: 0, inflight: 0, max: 0, sentY: 0, jumpedY: 0, probes: 0 };
  const send = (method, params) => {
    if (method === "Page.getFrameTree") return Promise.resolve({ result: { frameTree: { frame: { id: "F" } } } });
    if (method === "Page.createIsolatedWorld") return Promise.resolve({ result: { executionContextId: 7 } });
    if (method === "Runtime.evaluate") {
      // Only the probe ("0") is timed; jumps (x, y, dy) and the trace's scroll reads are answered at once here.
      if (params.expression !== "0") {
        const jump = /\((-?[\d.]+), (-?[\d.]+), (-?[\d.e+-]+)\)$/.exec(params.expression);
        if (jump) page.jumpedY += Number(jump[3]);
        return Promise.resolve({ result: { result: { type: "object", value: {} } } });
      }
      page.probes += 1;
      const due = page.kind === "block" ? Math.max(clock.t, page.busyUntil) + 1 : clock.t + 3;
      return clock.at(due, { result: { result: { type: "number", value: 0 } } });
    }
    if (params?.type !== "mouseWheel") return Promise.resolve({ result: {} });
    page.inflight += 1;
    page.max = Math.max(page.max, page.inflight);
    page.sentY += params.deltaY;
    let due;
    if (page.kind === "block") {
      page.busyUntil = Math.max(clock.t, page.busyUntil) + page.ms;
      due = page.busyUntil;
    } else due = (Math.floor(clock.t / page.ms) + 1) * page.ms;
    return clock.at(due, { result: {} }).then((r) => { page.inflight -= 1; return r; });
  };
  return { clock, page, send };
}

/** The SDK's scroll motion (vendor scroll-motion.ts): up to 12 smoothstep steps 8 ms apart. */
async function sdkWheelMotion(d, clock, distance, stopAt = Infinity) {
  const steps = Math.min(12, Math.ceil(distance / 80));
  let emitted = 0;
  for (let s = 1; s <= steps; s++) {
    if (s > 1 && clock.now() >= stopAt) return false;
    const p = s / steps;
    const cum = s === steps ? distance : distance * p * p * (3 - 2 * p);
    await d({ type: "mouseWheel", x: 300, y: 300, deltaY: cum - emitted });
    emitted = cum;
    if (s < steps) await clock.sleep(8);
  }
  return true;
}

test("input: on a page whose frames are slow (main thread free) wheel ticks are not sent one per ack: two in flight and short step waits, all as wheel events", async () => {
  for (const wheelMode of ["human", "fast"]) {
    const run = async (timing) => {
      const { clock, page, send } = slowWheelPage("frames", 250);
      const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", wheelMode, timing, setTimer: () => ({ cancel() {} }) });
      // The SDK's scroll-into-view may also carry a small horizontal part (E2E "action motion tolerance").
      const d = (params) =>
        h.dispatch({ method: "Input.dispatchMouseEvent", params: params.type === "mouseWheel" ? { ...params, deltaX: -0.08 * params.deltaY } : params, sessionId: "S", targetId: "T" }, send);
      await d({ type: "mouseMoved", x: 300, y: 300 });
      const t0 = clock.now();
      await sdkWheelMotion(d, clock, 4000);
      return { ms: clock.now() - t0, page };
    };
    const before = await run({ wheelProbeFastMs: 0 }); // no probe: every slow page is a blocking handler (before the frame probe)
    const after = await run({});
    assert.ok(after.page.probes >= 1, `${wheelMode}: the page was probed`);
    assert.ok(after.page.max <= DEFAULT_HUMANIZER_TIMING.wheelMaxInflight, `${wheelMode}: no backlog: ${after.page.max} in flight`);
    assert.equal(after.page.jumpedY, 0, `${wheelMode}: nothing moves without wheel events`);
    assert.ok(after.page.sentY >= 3800, `${wheelMode}: the distance went out as wheel ticks: ${after.page.sentY}`);
    assert.ok(before.ms > 1.5 * after.ms, `${wheelMode}: one tick per ack took ${before.ms} ms, now ${after.ms} ms`);
  }
});

/** A humanizer on a slow page; `verdicts` = the main-thread probe's answers (from its input trace). */
function slowWheelRun(kind, ms, timing = {}) {
  const env = slowWheelPage(kind, ms);
  const verdicts = [];
  const trace = { write(e) { if (e.src === "wheelProbe") verdicts.push(e.frameSlow); } };
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock: env.clock, mode: "human", wheelMode: "human", timing, trace, setTimer: () => ({ cancel() {} }) });
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, env.send);
  return { ...env, d, verdicts };
}

test("input: a wheel handler that blocks the main thread (E2E wheel trap, 400 ms) is never taken as frame-slow: the probe waits behind it", async () => {
  const runs = {};
  for (const [name, timing] of [["off", { wheelProbeFastMs: 0 }], ["on", {}]]) {
    const r = slowWheelRun("block", 400, timing);
    await r.d({ type: "mouseMoved", x: 300, y: 300 });
    const t0 = r.clock.now();
    const done = await sdkWheelMotion(r.d, r.clock, 4000, t0 + 1000); // page.fill(..., { timeout: 1000 })
    assert.equal(done, false, "the SDK's deadline cut the motion");
    runs[name] = { ms: r.clock.now() - t0, max: r.page.max, verdicts: r.verdicts };
  }
  assert.ok(runs.on.verdicts.length >= 1, "the page was probed");
  assert.deepEqual(runs.on.verdicts.filter(Boolean), [], "every probe waited for the handler");
  assert.ok(runs.on.max <= runs.off.max, `no more ticks in flight than without the probe: ${runs.on.max} vs ${runs.off.max}`);
  assert.ok(runs.on.ms < runs.off.ms + 300, `the motion stops as early as before: ${runs.on.ms} vs ${runs.off.ms} ms`);
});

test("input: a frame-slow verdict ends with the gesture — the next page's blocking handler is judged afresh", async () => {
  const r = slowWheelRun("frames", 250);
  await r.d({ type: "mouseMoved", x: 300, y: 300 });
  await sdkWheelMotion(r.d, r.clock, 2000);
  assert.ok(r.verdicts.includes(true), "frame-slow on the first page");
  const jumped = r.page.jumpedY;
  await r.clock.sleep(500); // goto the trap page: a new gesture
  r.page.kind = "block";
  r.page.ms = 400;
  const n = r.verdicts.length;
  const t0 = r.clock.now();
  await sdkWheelMotion(r.d, r.clock, 4000, t0 + 1000);
  assert.ok(r.verdicts.length > n, "the trap page was probed again");
  assert.deepEqual(r.verdicts.slice(n).filter(Boolean), [], "and not taken as frame-slow");
  assert.equal(r.page.jumpedY, jumped, "nothing jumped on the trap page");
});

test("input: wheelAwaitLast (opt-in) — every wheel request waits for its last tick, even before slowness is seen", async () => {
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; await new Promise((r) => setTimeout(r, 1)); } };
  assert.equal(new InputHumanizer({ log: new RingAgentInputLog() }).timing.wheelAwaitLast, false, "off by default");
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", timing: { wheelAwaitLast: true, wheelMaxInflight: 64, wheelSlowAckMs: 1e9 }, setTimer: () => ({ cancel() {} }) });
  let inflight = 0;
  const send = (m, params) => {
    if (params.type !== "mouseWheel") return Promise.resolve({ result: {} });
    inflight += 1;
    return new Promise((resolve) => setTimeout(() => { inflight -= 1; clock.t += 400; resolve({ result: {} }); }, 2));
  };
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  await d({ type: "mouseMoved", x: 300, y: 300 });
  await d({ type: "mouseWheel", x: 300, y: 300, deltaY: 300 });
  assert.equal(inflight, 0, "the request returned after its last tick was acked");
});

test("input: human mid-motion wheel steps wait at most wheelHumanStepAckMs for a slow ack; the motion's end waits fully (BUG-33)", async () => {
  const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; await new Promise((r) => setTimeout(r, 0)); } };
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", wheelMode: "human", timing: { wheelMaxInflight: 64, wheelSlowAckMs: 1e9 }, setTimer: () => ({ cancel() {} }) });
  const pending = [];
  const send = (m, params) => {
    if (params.type !== "mouseWheel") return Promise.resolve({ result: {} });
    return new Promise((resolve) => pending.push(resolve)); // acked only when released
  };
  const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
  await d({ type: "mouseMoved", x: 200, y: 200 });
  await d({ type: "mouseWheel", x: 200, y: 200, deltaY: 46.875 }); // start: carried, nothing in flight
  const t0 = clock.now();
  await d({ type: "mouseWheel", x: 200, y: 200, deltaY: 103.125 }); // middle: one tick, never acked
  const waited = clock.now() - t0;
  assert.ok(pending.length >= 1);
  assert.equal(h.timing.wheelHumanStepAckMs, 20, "default cap (BUG-33: 40 still missed the Linux popup waiter)");
  assert.ok(waited <= h.timing.wheelHumanStepAckMs + 60, `middle step waited ${waited} ms`);
  pending.splice(0).forEach((r) => r({ result: {} }));
});

test("input: sdkMotionEnds — the SDK's symmetric eased motion ends on the step equal to its first", async () => {
  const { sdkMotionEnds } = await import("../dist/input/index.js");
  assert.equal(sdkMotionEnds({ fx: 0, fy: 46.875, n: 4 }, 0, 46.875000000000014), true);
  assert.equal(sdkMotionEnds({ fx: 0, fy: 46.875, n: 2 }, 0, 103.125), false);
  assert.equal(sdkMotionEnds({ fx: 0, fy: 46.875, n: 1 }, 0, 46.875), false, "a single step is a start, not an end");
});

test("input: WWT_WHEEL_MODE=fast waits for each request's last tick by default (wheelAwaitLastFast); human at the end of each SDK motion (wheelAwaitLastHuman)", async () => {
  const mk = (mode) => {
    const clock = { t: 1_700_000_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; await new Promise((r) => setTimeout(r, 1)); } };
    const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", wheelMode: mode, setTimer: () => ({ cancel() {} }) });
    const box = { inflight: 0 };
    const send = (m, params) => {
      if (params.type !== "mouseWheel") return Promise.resolve({ result: {} });
      box.inflight += 1;
      return new Promise((resolve) => setTimeout(() => { box.inflight -= 1; clock.t += 20; resolve({ result: {} }); }, 3));
    };
    const d = (params) => h.dispatch({ method: "Input.dispatchMouseEvent", params, sessionId: "S", targetId: "T" }, send);
    return { h, d, box };
  };
  const f = mk("fast");
  assert.equal(f.h.timing.wheelAwaitLastFast, true);
  await f.d({ type: "mouseMoved", x: 300, y: 300 });
  await f.d({ type: "mouseWheel", x: 300, y: 300, deltaY: 300 });
  assert.equal(f.box.inflight, 0, "fast: the request returned after its last tick was acked");
  const u = mk("human");
  await u.d({ type: "mouseMoved", x: 300, y: 300 });
  assert.equal(u.h.timing.wheelAwaitLastHuman, true);
  await u.d({ type: "mouseWheel", x: 300, y: 300, deltaY: 100 });
  assert.equal(u.box.inflight, 0, "human: a lone page.mouse.wheel returns after its last tick was acked");
  // page.mouse.wheel(0, 300) as the SDK sends it (smoothstep, 4 steps): only the last step waits.
  const w = mk("human");
  await w.d({ type: "mouseMoved", x: 200, y: 200 });
  const sdk = (D, n) => Array.from({ length: n }, (_, i) => { const e = (p) => p * p * (3 - 2 * p); return i === n - 1 ? D - D * e((n - 1) / n) : D * e((i + 1) / n) - D * e(i / n); });
  const steps = sdk(300, 4);
  const seen = [];
  for (const dy of steps) {
    await w.d({ type: "mouseWheel", x: 200, y: 200, deltaY: dy });
    seen.push(w.box.inflight);
  }
  assert.equal(seen[1], 0, "human: a middle step waits for a fast ack (under wheelHumanStepAckMs)");
  assert.equal(seen[3], 0, "human: the motion's last step (equal to its first) waits for its last tick");
  const v = mk("human");
  v.h.timing.wheelAwaitLastHuman = false;
  await v.d({ type: "mouseMoved", x: 300, y: 300 });
  await v.d({ type: "mouseWheel", x: 300, y: 300, deltaY: 100 });
  assert.equal(v.box.inflight, 1, "wheelAwaitLastHuman off: old behaviour");
});

test("input: a click point above the viewport wheels the top document at a plain point and shifts move/press/release by the distance scrolled", async () => {
  const clock = virtualClock();
  const log = new RingAgentInputLog();
  const h = new InputHumanizer({ log, clock, mode: "human", wheelMode: "fast", setTimer: () => ({ cancel() {} }) });
  let scrollTop = 745;
  const sent = [];
  const send = async (method, params) => {
    clock.advance(1);
    if (method === "Page.getFrameTree") return { result: { frameTree: { frame: { id: "F" } } } };
    if (method === "Page.createIsolatedWorld") return { result: { executionContextId: 7 } };
    if (method === "Runtime.evaluate") {
      const e = params.expression;
      if (e.includes("elementFromPoint")) return { result: { result: { value: { inside: false, need: -400, sy: scrollTop, wx: 640, wy: 340 } } } };
      return { result: { result: { value: scrollTop } } };
    }
    sent.push({ method, params });
    if (params.type === "mouseWheel") scrollTop = Math.max(0, scrollTop + params.deltaY);
    return { result: {} };
  };
  const d = (type, x, y, extra = {}) => h.dispatch({ method: "Input.dispatchMouseEvent", params: { type, x, y, ...extra }, sessionId: "S", targetId: "T" }, send);
  await d("mouseMoved", 122, -127);
  await d("mousePressed", 122, -127, { button: "left", clickCount: 1 });
  await d("mouseReleased", 122, -127, { button: "left", clickCount: 1 });
  const wheels = sent.filter((s) => s.params.type === "mouseWheel");
  assert.equal(wheels.reduce((a, w) => a + w.params.deltaY, 0), -400, "the shortfall goes out as wheel ticks");
  assert.ok(wheels.every((w) => w.params.x === 640 && w.params.y === 340), "at the plain point");
  const press = sent.find((s) => s.params.type === "mousePressed");
  const release = sent.find((s) => s.params.type === "mouseReleased");
  assert.deepEqual([press.params.x, press.params.y], [122, 273], "press shifted by the 400 px scrolled");
  assert.deepEqual([release.params.x, release.params.y], [122, 273]);
  const lastMove = sent.filter((s) => s.params.type === "mouseMoved").at(-1);
  assert.deepEqual([lastMove.params.x, lastMove.params.y], [122, 273]);
});

test("input: off-viewport fix is off with offViewScroll:false, and never touches points inside the viewport", async () => {
  for (const off of [false, true]) {
    const clock = virtualClock();
    const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", timing: { offViewScroll: off }, setTimer: () => ({ cancel() {} }) });
    const sent = [];
    const send = async (method, params) => (clock.advance(1), sent.push({ method, params }), { result: {} });
    const y = off ? 50 : -30;
    await h.dispatch({ method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 10, y, button: "left" }, sessionId: "S", targetId: "T" }, send);
    assert.ok(!sent.some((s) => s.method === "Runtime.evaluate" || s.method === "Page.createIsolatedWorld"), "no page query");
    assert.equal(sent.find((s) => s.params?.type === "mousePressed").params.y, y);
  }
});

test("input: an SDK wheel at the viewport edge goes to a plain document point for the whole gesture; other points stay", async () => {
  const clock = virtualClock();
  const h = new InputHumanizer({ log: new RingAgentInputLog(), clock, mode: "human", wheelMode: "fast", setTimer: () => ({ cancel() {} }) });
  const sent = [];
  let evals = 0;
  const send = async (method, params) => {
    clock.advance(1);
    if (method === "Page.getFrameTree") return { result: { frameTree: { frame: { id: "F" } } } };
    if (method === "Page.createIsolatedWorld") return { result: { executionContextId: 7 } };
    if (method === "Page.getLayoutMetrics") return { result: { cssLayoutViewport: { clientWidth: 1280, clientHeight: 681 } } };
    if (method === "Runtime.evaluate") {
      evals++;
      const edge = /\(144, 680\)$/.test(params.expression);
      return { result: { result: { value: edge ? { vw: 1280, vh: 681, px: 640, py: 579 } : { vw: 1280, vh: 681 } } } };
    }
    sent.push({ method, params });
    return { result: {} };
  };
  const wheel = (x, y, dy) => h.dispatch({ method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x, y, deltaX: 0, deltaY: dy }, sessionId: "S", targetId: "T" }, send);
  await wheel(144, 680, 300);
  await wheel(144, 680, 400);
  const ticks = sent.filter((s) => s.params.type === "mouseWheel");
  assert.equal(ticks.length, 7);
  assert.ok(ticks.every((w) => w.params.x === 640 && w.params.y === 579), "all ticks at the plain point");
  assert.equal(evals, 1, "the page is asked once per gesture");
  const n = sent.length;
  await wheel(300, 200, 200); // inside the viewport (size now known): kept, no page query
  assert.equal(evals, 1);
  assert.ok(sent.slice(n).filter((s) => s.params.type === "mouseWheel").every((w) => w.params.x === 300 && w.params.y === 200));
});
