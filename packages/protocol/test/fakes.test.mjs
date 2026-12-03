import test from "node:test";
import assert from "node:assert/strict";

import { FakeChrome, FakeMux, FakeAgentInputLog } from "../dist/testing/index.js";

const sink = () => {
  const messages = [];
  const errors = [];
  return { messages, errors, message: (p) => messages.push(JSON.parse(p)), sendError: (m, c) => errors.push({ m, c }) };
};
const tick = () => new Promise((r) => setTimeout(r, 10));

test("fakes: FakeChrome records exchanges and replays a script", async () => {
  const chrome = new FakeChrome({
    script: [{ method: "Page.getAnnotatedPageContent", result: { content: "AAAA" } }],
  });
  const out = [];
  chrome.onMessage((p) => out.push(JSON.parse(p)));
  const { targetId } = await new Promise((resolve) => {
    chrome.onMessage((p) => {
      const m = JSON.parse(p);
      if (m.id === 1) resolve(m.result);
    });
    chrome.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url: "about:blank", newWindow: true } }));
  });
  chrome.send(JSON.stringify({ id: 2, method: "Page.getAnnotatedPageContent", params: {} }));
  chrome.send(JSON.stringify({ id: 3, method: "Nope.method" }));
  await tick();
  assert.ok(targetId);
  assert.deepEqual(out.find((m) => m.id === 2).result, { content: "AAAA" });
  assert.equal(out.find((m) => m.id === 3).error.code, -32601);
  assert.equal(chrome.recording.length, 3);
  assert.deepEqual(chrome.log.map((c) => c.method), ["Target.createTarget", "Page.getAnnotatedPageContent", "Nope.method"]);
});

test("fakes: FakeMux rewrites ids, routes session events, cleans up clients", async () => {
  const chrome = new FakeChrome();
  const mux = new FakeMux(chrome);
  const { targetId } = await mux.browserCall("Target.createTarget", { url: "about:blank", newWindow: true });
  const a = sink();
  const b = sink();
  const ca = mux.openClient("a", a);
  const cb = mux.openClient("b", b);
  ca.send(JSON.stringify({ id: 7, method: "Target.attachToTarget", params: { targetId, flatten: true } }));
  cb.send(JSON.stringify({ id: 7, method: "Browser.getVersion" }));
  await tick();
  const sid = a.messages.find((m) => m.id === 7).result.sessionId;
  assert.equal(mux.sessionOwner(sid), "a");
  assert.ok(b.messages.find((m) => m.id === 7).result.product);
  ca.send(JSON.stringify({ id: 8, method: "Runtime.enable", sessionId: sid }));
  await tick();
  assert.ok(a.messages.some((m) => m.method === "Runtime.executionContextCreated"));
  assert.ok(!b.messages.some((m) => m.sessionId === sid));
  const unregister = mux.registerInterceptor("Browser.getVersion", () => ({ kind: "respond", result: { product: "intercepted" } }));
  cb.send(JSON.stringify({ id: 9, method: "Browser.getVersion" }));
  await tick();
  assert.equal(b.messages.find((m) => m.id === 9).result.product, "intercepted");
  unregister();
  await ca.close();
  assert.equal(mux.sessionOwner(sid), undefined);
  assert.ok(chrome.log.some((c) => c.method === "Target.detachFromTarget"));
});

test("fakes: FakeAgentInputLog query window", () => {
  const log = new FakeAgentInputLog(3);
  const r = log.append({ targetId: "t", kind: "mouse", type: "mousePressed", x: 1, y: 2, sentAt: 100, synthesized: false });
  log.ack(r, 120);
  log.append({ targetId: "u", kind: "key", type: "keyDown", sentAt: 150, synthesized: true });
  assert.equal(log.query("t", 50).length, 1);
  assert.equal(log.query("t", 101).length, 0);
  assert.equal(log.query("t", 0)[0].ackAt, 120);
});

test("fakes: FakeExtensionBridge notify and notification click", async () => {
  const { FakeExtensionBridge } = await import("../dist/testing/index.js");
  const bridge = new FakeExtensionBridge(new FakeChrome());
  const clicks = [];
  const off = bridge.onNotificationClick((e) => clicks.push(e.spaceId));
  await bridge.notify(3, "Your turn", "로그인 필요");
  assert.equal(bridge.notifications.get(3).message, "로그인 필요");
  bridge.clickNotification(3);
  off();
  bridge.clickNotification(3);
  assert.deepEqual(clicks, [3]);
});
