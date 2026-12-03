// What the agent does without the mouse (src/ui/activity.ts): few changes per burst, input silences reads.
import test from "node:test";
import assert from "node:assert/strict";

import { ACTIVITY, ActivityTracker, observeAgentActivity } from "../dist/ui/activity.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("reads: shown only after a steady burst, hidden after the hold; one change each way", async () => {
  const t = new ActivityTracker();
  const seen = [];
  t.onChange((id, k) => seen.push([id, k]));
  const end = Date.now() + ACTIVITY.readShowMs + 200;
  while (Date.now() < end) {
    t.note("T1", "read");
    await sleep(50);
  }
  assert.equal(t.of("T1"), "read");
  await sleep(ACTIVITY.readHoldMs + 150);
  assert.equal(t.of("T1"), undefined);
  assert.deepEqual(seen, [["T1", "read"], ["T1", undefined]]);
  t.dispose();
});

test("a click's own element lookups stay silent: input right after reads cancels the word", async () => {
  const t = new ActivityTracker();
  const seen = [];
  t.onChange((id, k) => seen.push(k));
  t.note("T1", "read");
  await sleep(100);
  t.note("T1", "input");
  await sleep(ACTIVITY.readShowMs + 100);
  assert.deepEqual(seen, []);
  t.dispose();
});

test("navigation shows at once, reads during the load do not replace it, then it ends", async () => {
  const t = new ActivityTracker();
  const seen = [];
  t.onChange((id, k) => seen.push(k));
  t.note("T1", "nav");
  assert.equal(t.of("T1"), "nav");
  t.note("T1", "read");
  await sleep(200);
  t.note("T1", "read");
  assert.equal(t.of("T1"), "nav");
  await sleep(ACTIVITY.navHoldMs + ACTIVITY.readHoldMs + 200);
  assert.equal(t.of("T1"), undefined);
  assert.equal(seen[0], "nav");
  assert.equal(seen.at(-1), undefined);
  t.forget("T1");
  t.dispose();
});

test("interceptors: observe only (pass), by the command's tab", () => {
  const handlers = new Map();
  const mux = { registerInterceptor: (m, h) => (handlers.set(m, h), () => handlers.delete(m)) };
  const t = new ActivityTracker();
  const off = observeAgentActivity(mux, t);
  assert.ok(handlers.has("Page.navigate") && handlers.has("Runtime.evaluate") && handlers.has("Input.*"));
  assert.equal(handlers.get("Page.navigate")({ targetId: "T9", command: { method: "Page.navigate" } }), undefined);
  assert.equal(t.of("T9"), "nav");
  assert.equal(handlers.get("Runtime.evaluate")({ command: { method: "Runtime.evaluate" } }), undefined, "no tab: ignored");
  off();
  assert.equal(handlers.size, 0);
  t.dispose();
});

test("mouse or keys after a navigation end the navigating word at once", () => {
  const t = new ActivityTracker();
  t.note("T1", "nav");
  assert.equal(t.of("T1"), "nav");
  t.note("T1", "input");
  assert.equal(t.of("T1"), undefined);
  t.dispose();
});
