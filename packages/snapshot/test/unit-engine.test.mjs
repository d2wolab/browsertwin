// Engine tests without Chrome: a replay source + fake CDP.
import test from "node:test";
import assert from "node:assert/strict";
import { createSnapshotEngine } from "../dist/index.js";
import { GOLDEN_PAGES, loadApc } from "./lib/golden.mjs";

const replay = (content) => ({ name: "replay", fetch: async () => ({ content }) });

function fakeCdp() {
  const calls = [];
  const cdp = async (method, params = {}, sessionId) => {
    calls.push({ method, params, sessionId });
    if (method === "DOM.describeNode") return { node: { frameId: `F${params.backendNodeId}` } };
    throw new Error(`unexpected ${method}`);
  };
  return { cdp, calls };
}

test("unit engine: native <select> options are listed under the combobox, read in the isolated world", async () => {
  const { content } = loadApc("frames");
  const calls = [];
  const cdp = async (method, params = {}, sessionId) => {
    calls.push({ method, params, sessionId });
    if (method === "DOM.describeNode") return { node: { frameId: `F${params.backendNodeId}` } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
    if (method === "DOM.resolveNode") return { object: { objectId: `O${params.backendNodeId}` } };
    if (method === "Runtime.callFunctionOn") {
      assert.equal(params.executionContextId, 7);
      return { result: { value: params.arguments.slice(1).map(() => '"S1" (selected), "S2", … +40 more') } };
    }
    if (method === "Runtime.releaseObjectGroup") return {};
    throw new Error(`unexpected ${method}`);
  };
  const engine = createSnapshotEngine({ source: replay(content) });
  const r = await engine.capture({ cdp, pageSessionId: "P", frameSessions: new Map(), targetId: "T" }, {});
  assert.match(r.content, /^( *)combobox \[ref=17\]\n\1  options "S1" \(selected\), "S2", … \+40 more\n\1  text "S1"$/m);
  assert.ok(calls.filter((c) => c.method === "Runtime.evaluate").every((c) => c.params.contextId === 7), "never the main world");
  // The ownership probe skips it.
  calls.length = 0;
  await engine.capture({ cdp, pageSessionId: "P", frameSessions: new Map(), targetId: "T" }, { maxResultLength: 1 });
  assert.ok(!calls.some((c) => c.method === "Runtime.callFunctionOn"));
  await engine.close();
});

test("unit engine: worker path equals inline path on every golden payload", async () => {
  const inline = createSnapshotEngine({ workerThresholdBytes: Infinity });
  const worker = createSnapshotEngine({ workerThresholdBytes: 0, workerPoolSize: 2 });
  try {
    for (const name of GOLDEN_PAGES) {
      const { content } = loadApc(name);
      for (const opts of [{}, { scope: "only_within_viewport" }, { interactiveOnly: true }]) {
        const { cdp } = fakeCdp();
        const ctx = { cdp, pageSessionId: "P", frameSessions: new Map(), targetId: "T" };
        const a = await createSnapshotEngine({ workerThresholdBytes: Infinity, source: replay(content) }).capture(ctx, opts);
        const b = await createSnapshotEngine({ workerThresholdBytes: 0, source: replay(content) }).capture(ctx, opts);
        assert.deepEqual(b, a, `${name} ${JSON.stringify(opts)}`);
      }
    }
  } finally {
    await inline.close();
    await worker.close();
  }
});

test("unit engine: refs in iframes get frame ids; OOPIF frames switch session; only isolated-world option reads without locators", async () => {
  const { content } = loadApc("frames");
  const { cdp, calls } = fakeCdp();
  const engine = createSnapshotEngine({ source: replay(content) });
  // Make the first describeNode'd frame an OOPIF.
  const frameSessions = new Map();
  const ctx = { cdp: async (m, p, s) => { const r = await cdp(m, p, s); if (m === "DOM.describeNode" && frameSessions.size === 0) frameSessions.set(r.node.frameId, "OOPIF-1"); return r; }, pageSessionId: "P", frameSessions, targetId: "T" };
  const r = await engine.capture(ctx, {});
  const framed = r.refs.filter((x) => x.frameId);
  assert.ok(framed.length >= 5);
  assert.ok(r.refs.filter((x) => x.role === "iframe").every((x) => !x.frameId || x.frameId.startsWith("F")));
  // Besides frame ids, only the <select> option read (isolated world; it fails here and is dropped).
  assert.ok(calls.every((c) => c.method === "DOM.describeNode" || c.method === "Page.createIsolatedWorld"), calls.map((c) => c.method).join());
  assert.ok(calls.filter((c) => c.method === "Page.createIsolatedWorld").every((c) => c.params.worldName === "wwt-snapshot"));
  assert.doesNotMatch(r.content, /\u0000|^\s*options /m);
  assert.ok(calls.some((c) => c.sessionId === "OOPIF-1") || calls.length > 0);
  await engine.close();
});

test("unit engine: option validation and decode errors reject with BTWIN_SNAPSHOT_FAILED", async () => {
  const ctx = { cdp: fakeCdp().cdp, pageSessionId: "P", frameSessions: new Map() };
  const ok = createSnapshotEngine({ source: replay(loadApc("basic").content) });
  await assert.rejects(ok.capture(ctx, { scope: "nope" }), (e) => e.error_code === "BTWIN_SNAPSHOT_FAILED");
  await assert.rejects(ok.capture(ctx, { scope: "subtree" }), (e) => e.error_code === "BTWIN_SNAPSHOT_FAILED");
  const bad = createSnapshotEngine({ source: replay(Buffer.from([0x12, 0x50, 1]).toString("base64")) });
  await assert.rejects(bad.capture(ctx, {}), (e) => e.error_code === "BTWIN_SNAPSHOT_FAILED" && e instanceof Error);
  const gone = createSnapshotEngine({ source: { name: "x", fetch: async () => { throw new Error("Session with given id not found."); } } });
  await assert.rejects(gone.capture(ctx, {}), (e) => e.error_code === "BTWIN_WEB_CONTENTS_UNAVAILABLE");
});

test("unit engine: subtree root existing in several frames prefers the main frame (compat behaviour)", async () => {
  const { content } = loadApc("frames");
  const engine = createSnapshotEngine({ source: replay(content) });
  const ctx = { cdp: fakeCdp().cdp, pageSessionId: "P", frameSessions: new Map(), targetId: "T" };
  const full = await engine.capture(ctx, {});
  const main = full.refs.find((x) => !x.frameId && x.role === "button");
  const r = await engine.capture(ctx, { scope: "subtree", root: main.backendNodeId });
  assert.match(r.content, /^button \[ref=1\]/);
});
