/**
 * Review fixes: the rich layer hold count and listTabs waiting for queued Space events.
 * - Layer holds: the rich layer is held per tab with a count (overlapping captures cannot un-hide it under each other);
 *   a failing hide during a snapshot still ends as an SDK error and removes the control listener.
 * - listTabs: listTabs waits (bounded) for its own Space's queued events, so a popup still being classified is listed
 *   (without the extension nothing else adopts it); other Spaces' windows are still not waited on.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="review"
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createLayerHolds, guardScreenshots } from "../dist/ui/index.js";
import { connect, makeHost, tick } from "./sdk-host-helpers.mjs";

test("review layer hold: layer holds are counted per tab — the layer returns only after the last capture", async () => {
  const calls = [];
  const hold = createLayerHolds(async (t, on) => (calls.push(`${t}:${on}`), true));
  const a = await hold("T");
  const b = await hold("T");
  const c = await hold("U");
  assert.deepEqual(calls, ["T:true", "U:true"], "one suspend per tab");
  await a();
  await a(); // idempotent
  assert.deepEqual(calls, ["T:true", "U:true"], "T still held by b");
  await b();
  await c();
  assert.deepEqual(calls, ["T:true", "U:true", "T:false", "U:false"]);
  // a tab without a layer (suspend answers false) is never un-suspended
  const none = [];
  const h2 = createLayerHolds(async (t, on) => (none.push(on), false));
  await (await h2("X"))();
  assert.deepEqual(none, [true]);
});

test("review layer hold: an SDK screenshot overlapping a snapshot does not bring the layer back mid-capture", async () => {
  const calls = [];
  const hold = createLayerHolds(async (t, on) => (calls.push(on), true));
  let interceptor;
  const mux = { registerInterceptor: (_m, f) => ((interceptor = f), () => {}) };
  guardScreenshots(mux, { suspend: async () => async () => {} }, undefined, { hold });
  const snapshotRelease = await hold("T"); // snapshot in progress
  let release;
  const forwarded = new Promise((r) => (release = r));
  const shot = interceptor({ targetId: "T", command: { method: "Page.captureScreenshot", params: {} }, forward: () => forwarded });
  await tick(5);
  release({ data: "" });
  await shot; // screenshot done while the snapshot still runs
  assert.deepEqual(calls, [true], "layer still hidden for the snapshot");
  await snapshotRelease();
  assert.deepEqual(calls, [true, false]);
});

test("review layer hold: a failing hideForCapture ends the snapshot as an SDK error and leaves no control listener", async () => {
  const env = await makeHost({ host: { hideForCapture: async () => { throw new Error("bridge gone"); } } });
  const sdk = connect(env.host, "s");
  const ref = await sdk.createTaskSpace("snap");
  sdk.useTaskSpace(ref.id);
  const listeners = () => env.host.store.events.listeners.get("control")?.size ?? 0;
  const before = listeners();
  await assert.rejects(env.host.snapshot([...env.host.clients.keys()].find((k) => k.startsWith("s-")), {}), (e) => e.error_code === "BTWIN_SNAPSHOT_FAILED");
  assert.equal(listeners(), before, "control listener removed");
  await env.host.dispose();
});

test("review listTabs: without the extension, listTabs lists a popup whose classify is still running (opener's Space)", async () => {
  const env = await makeHost({ bridge: false });
  const sdk = connect(env.host, "p");
  const ref = await sdk.createTaskSpace("popups");
  sdk.useTaskSpace(ref.id);
  const opener = env.host.store.get(ref.id).targetIds[0];
  // Slow classify for the popup only (Browser.getWindowForTarget), like a busy Chrome.
  const call = env.mux.browserCall.bind(env.mux);
  let popupId;
  env.mux.browserCall = async (method, params, sid) => {
    if (method === "Browser.getWindowForTarget" && params?.targetId === popupId) await tick(300);
    return call(method, params, sid);
  };
  popupId = env.chrome.openTab(777, "https://example.test/popup", { openerId: opener }).targetId;
  await tick(10); // targetCreated queued on the opener's Space chain, classify waiting
  const tabs = (await sdk.listTabs()).tabs.map((t) => t.targetId);
  assert.ok(tabs.includes(popupId), "the popup is listed (the SDK would otherwise drop it)");
  await env.host.dispose();
});

test("review listTabs: a closed tab the extension still lists is not adopted back by listTabs", async () => {
  const env = await makeHost();
  const sdk = connect(env.host, "c");
  const ref = await sdk.createTaskSpace("close");
  sdk.useTaskSpace(ref.id);
  const t2 = (await sdk.createTab("https://example.test/2")).targetId;
  const space = env.host.store.get(ref.id);
  // The extension's tab list lags: it still shows t2 after Chrome destroyed it.
  const query = env.bridge.queryTabs.bind(env.bridge);
  env.bridge.queryTabs = async (windowId) => {
    const tabs = await query(windowId);
    return tabs.some((t) => t.targetId === t2) ? tabs : [...tabs, { targetId: t2, index: tabs.length, url: "https://example.test/2", title: "" }];
  };
  env.chrome.closeTarget ? env.chrome.closeTarget(t2) : env.chrome.emit({ method: "Target.targetDestroyed", params: { targetId: t2 } });
  await tick(30);
  await env.host.settle();
  const tabs = (await sdk.listTabs()).tabs.map((t) => t.targetId);
  assert.ok(!tabs.includes(t2), "the destroyed tab is not listed again");
  assert.equal(env.host.store.get(ref.id).targetIds.includes(t2), false);
  void space;
  await env.host.dispose();
});

test("headful E2E: a Space chain held by a step that never settles still drops a closed tab (listTabs at once, removal after the stall limit)", async () => {
  const env = await makeHost({ bridge: false, host: { trackerStepStallMs: 200 } });
  const sdk = connect(env.host, "h");
  const ref = await sdk.createTaskSpace("stuck");
  sdk.useTaskSpace(ref.id);
  const opener = env.host.store.get(ref.id).targetIds[0];
  const t2 = (await sdk.createTab("https://example.test/2")).targetId;
  await env.host.settle();
  // A popup whose classify never gets its CDP reply: it holds the opener's Space chain.
  const call = env.mux.browserCall.bind(env.mux);
  let popupId;
  env.mux.browserCall = async (method, params, sid) => {
    if (method === "Browser.getWindowForTarget" && params?.targetId === popupId) return new Promise(() => {});
    return call(method, params, sid);
  };
  popupId = env.chrome.openTab(778, "https://example.test/popup", { openerId: opener }).targetId;
  await tick(10);
  env.chrome.closeTarget ? env.chrome.closeTarget(t2) : env.chrome.emit({ method: "Target.targetDestroyed", params: { targetId: t2 } });
  await tick(10);
  // the removal is queued behind the stuck classify, but Chrome said the tab is gone: not listed
  assert.ok(env.host.store.get(ref.id).targetIds.includes(t2), "precondition: the removal is still queued");
  const tabs = (await sdk.listTabs()).tabs.map((t) => t.targetId);
  assert.ok(!tabs.includes(t2), "a destroyed tab is not listed while its removal waits");
  // after the stall limit the chain moves on and the removal runs
  await tick(400);
  assert.equal(env.host.store.get(ref.id).targetIds.includes(t2), false, "removal ran after the stalled step");
  await env.host.dispose();
});

test("headful E2E: listTabs answers from the store when the extension never replies to its tab query", async () => {
  const env = await makeHost();
  const sdk = connect(env.host, "q");
  const ref = await sdk.createTaskSpace("noreply");
  sdk.useTaskSpace(ref.id);
  await env.host.settle();
  env.bridge.queryTabs = () => new Promise(() => {});
  const t0 = Date.now();
  const r = await sdk.listTabs();
  const ms = Date.now() - t0;
  assert.ok(r.tabs.length >= 1, "the Space's tabs are listed");
  assert.ok(ms < 3000, `answered within the bound (${ms}ms)`);
  await env.host.dispose();
});

test("listTabs right after createTaskSpace skips the extension's tab-order query; later calls do not", async () => {
  let now = 1_000_000;
  const env = await makeHost({ host: { now: () => now } });
  const sdk = connect(env.host, "fresh");
  let queries = 0;
  const query = env.bridge.queryTabs.bind(env.bridge);
  env.bridge.queryTabs = (...a) => {
    queries += 1;
    return query(...a);
  };
  const ref = await sdk.createTaskSpace("fresh");
  sdk.useTaskSpace(ref.id);
  const before = queries;
  const first = (await sdk.listTabs()).tabs;
  await sdk.listTabs();
  assert.equal(queries, before, "the two SDK listTabs right after creation answer from the store");
  assert.equal(first.length, 1);
  now += 1500; // past the fresh window
  await sdk.listTabs();
  assert.equal(queries, before + 1, "after the fresh window the extension is asked again");
  await env.host.dispose();
});

test("a second tab in a fresh Space brings back the extension's tab-order query", async () => {
  const env = await makeHost();
  const sdk = connect(env.host, "fresh2");
  let queries = 0;
  const query = env.bridge.queryTabs.bind(env.bridge);
  env.bridge.queryTabs = (...a) => {
    queries += 1;
    return query(...a);
  };
  const ref = await sdk.createTaskSpace("fresh2");
  sdk.useTaskSpace(ref.id);
  const opener = env.host.store.get(ref.id).targetIds[0];
  env.chrome.openTab(env.host.store.get(ref.id).windowId, "https://example.test/second", { openerId: opener });
  await tick(50);
  const before = queries;
  const tabs = (await sdk.listTabs()).tabs;
  assert.equal(tabs.length, 2);
  assert.ok(queries > before, "two tabs: the order comes from the extension");
  await env.host.dispose();
});
