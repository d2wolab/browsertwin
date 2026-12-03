// Sending what the person types in the floating bar (apps/menubar/ui/bar-say.js): one send
// at a time (Enter twice sends once), a failed send keeps the words and says so, a sent one says "sent" for a moment.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../../apps/menubar/ui/bar-say.js", import.meta.url), "utf8");
const box = {};
vm.runInNewContext(src, { globalThis: box });
const { createSender, SENT_MS } = box.WWT_BAR_SAY;

function rig() {
  const calls = [];
  const states = [];
  const timers = [];
  let settle;
  const s = createSender({
    send: (body) => {
      calls.push(body);
      return new Promise((ok, fail) => (settle = { ok, fail }));
    },
    onChange: (st) => states.push({ ...st }),
    setTimer: (f, ms) => timers.push({ f, ms }),
  });
  return { s, calls, states, timers, settle: () => settle };
}

test("Enter twice while sending sends once; the field is locked meanwhile", async () => {
  const r = rig();
  assert.equal(r.s.submit("빨리 진행해"), true);
  assert.equal(r.s.state().phase, "sending");
  assert.equal(r.s.submit("빨리 진행해"), false, "second Enter ignored");
  assert.deepEqual(r.calls, ["빨리 진행해"]);
  r.settle().ok();
  await new Promise((x) => setImmediate(x));
  assert.equal(r.s.state().phase, "sent");
  assert.equal(r.s.state().clear, true, "the field empties after a send");
});

test("empty or blank text is not sent", () => {
  const r = rig();
  assert.equal(r.s.submit("   "), false);
  assert.deepEqual(r.calls, []);
  assert.equal(r.s.state().phase, "idle");
});

test("a failed send keeps the words, says it failed, and can be sent again", async () => {
  const r = rig();
  r.s.submit("stop");
  r.settle().fail(new Error("daemon restarting"));
  await new Promise((x) => setImmediate(x));
  const st = r.s.state();
  assert.equal(st.phase, "failed");
  assert.equal(st.clear, false, "words kept");
  assert.equal(st.body, "stop");
  assert.equal(r.s.retry(), true);
  assert.deepEqual(r.calls, ["stop", "stop"]);
  r.settle().ok();
  await new Promise((x) => setImmediate(x));
  assert.equal(r.s.state().phase, "sent");
});

test("'sent' shows for a moment, then the note goes away; typing again clears a failure note", async () => {
  const r = rig();
  r.s.submit("a");
  r.settle().ok();
  await new Promise((x) => setImmediate(x));
  assert.equal(r.timers.length, 1);
  assert.equal(r.timers[0].ms, SENT_MS);
  r.timers[0].f();
  assert.equal(r.s.state().phase, "idle");
  r.s.submit("b");
  r.settle().fail(new Error("x"));
  await new Promise((x) => setImmediate(x));
  r.s.edited();
  assert.equal(r.s.state().phase, "idle", "the person changes the words: the failure note goes");
});

test("an old 'sent' timer does not hide a newer state", async () => {
  const r = rig();
  r.s.submit("a");
  r.settle().ok();
  await new Promise((x) => setImmediate(x));
  r.s.submit("b");
  assert.equal(r.s.state().phase, "sending");
  r.timers[0].f();
  assert.equal(r.s.state().phase, "sending");
});
