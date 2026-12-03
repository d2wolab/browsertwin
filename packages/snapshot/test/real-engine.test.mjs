// Real Chrome tests of the engine. Skipped when Chrome is not installed.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSnapshotEngine } from "../dist/index.js";
import { launchChrome, chromeAvailable } from "./lib/chrome.mjs";
import { startServer } from "./lib/server.mjs";
import { GOLDEN_PAGES, loadCompat, emulateViewport } from "./lib/golden.mjs";
import { compareGolden } from "./lib/compare-golden.mjs";
import { makeContext, refSession, sleep } from "./lib/engine-harness.mjs";

const skip = !chromeAvailable() && "Chrome not installed";
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
let C, srv, engine;

before(async () => {
  if (skip) return;
  srv = await startServer(FIXTURES);
  C = await launchChrome();
  engine = createSnapshotEngine({ format: "compat" });
});
after(async () => {
  await engine?.close();
  await C?.close();
  await srv?.close();
});

async function open(name, title) {
  const page = await C.newPage(null);
  if (title) await emulateViewport(C.cdp, page.sessionId, title);
  await C.navigate(page.sessionId, `${srv.origin}/${name}`, 800);
  return page;
}

const NODE_NAMES = {
  anchor: ["A"], iframe: ["IFRAME"], textbox: ["INPUT", "TEXTAREA", "DIV"], button: ["BUTTON", "INPUT", "SUMMARY", "A", "DIV"],
  checkbox: ["INPUT", "SPAN"], combobox: ["SELECT"], spinbutton: ["INPUT", "DIV", "SPAN"],
};

test("real: live golden match incl. locators (10 pages, all option sets) >= 95%", { skip }, async () => {
  let matched = 0, total = 0;
  for (const name of GOLDEN_PAGES) {
    const compat = loadCompat(name);
    const page = await open(`${name}.html`, compat.title);
    const { ctx } = makeContext(C, page);
    const ours = {};
    for (const [key, snap] of Object.entries(compat.snaps)) {
      if (snap.error || key.startsWith("subtree")) continue;
      const r = await engine.capture(ctx, snap.opts);
      ours[key] = r;
      const cmp = compareGolden(snap.content, r.content, { port: srv.port, locMode: "full" });
      matched += cmp.matched; total += cmp.total;
      if (cmp.rate < 0.9) console.log(name, key, cmp.rate, cmp.diff.join("\n"));
    }
    for (const [key, snap] of Object.entries(compat.snaps)) {
      if (!key.startsWith("subtree")) continue;
      const refNo = Number(key.split("_")[1]);
      const root = ours.full.refs[refNo - 1]?.backendNodeId;
      const r = await engine.capture(ctx, { ...snap.opts, root });
      const cmp = compareGolden(snap.content, r.content, { port: srv.port, locMode: "full" });
      matched += cmp.matched; total += cmp.total;
    }
    await C.cdp("Target.closeTarget", { targetId: page.targetId });
  }
  console.log(`live golden match ${(matched / total * 100).toFixed(2)}% (${matched}/${total})`);
  assert.ok(matched / total >= 0.95);
});

test("real: refs resolve to their nodes (same-origin, OOPIF, duplicate backendNodeIds)", { skip }, async () => {
  const page = await open("frames.html");
  await sleep(500);
  const { ctx } = makeContext(C, page);
  const r = await engine.capture(ctx, {});
  assert.ok(page.frameSessions.size >= 2, "expected OOPIFs");
  const seen = new Map();
  let inFrames = 0, inOopif = 0;
  for (const ref of r.refs) {
    const sid = refSession(page, ref);
    if (ref.frameId) inFrames++;
    if (ref.frameId && page.frameSessions.has(ref.frameId)) inOopif++;
    const d = await C.cdp("DOM.describeNode", { backendNodeId: ref.backendNodeId }, sid);
    const allowed = NODE_NAMES[ref.role];
    if (allowed) assert.ok(allowed.includes(d.node.nodeName), `${ref.role} -> ${d.node.nodeName}`);
    seen.set(ref.backendNodeId, (seen.get(ref.backendNodeId) ?? 0) + 1);
  }
  assert.ok(inFrames >= 5, `refs inside frames: ${inFrames}`);
  assert.ok(inOopif >= 3, `refs inside OOPIFs: ${inOopif}`);
  r.refs.forEach((ref, i) => assert.equal(ref.refId, i + 1));
  assert.equal((r.content.match(/\[ref=\d+/g) ?? []).length, r.refs.length);
  await C.cdp("Target.closeTarget", { targetId: page.targetId });
});

test("real: duplicate backendNodeIds across main frame, OOPIF and same-origin frame resolve to their own nodes", { skip }, async (t) => {
  const page = await open("dup.html");
  await sleep(500);
  const { ctx } = makeContext(C, page);
  const r = await engine.capture(ctx, { interactiveOnly: true });
  const buttons = r.refs.filter((x) => x.role === "button");
  assert.equal(buttons.length, 120);
  const ids = new Map();
  for (const ref of buttons) ids.set(ref.backendNodeId, (ids.get(ref.backendNodeId) ?? 0) + 1);
  const dups = [...ids.values()].filter((n) => n > 1).length;
  // Every ref must resolve to its own frame's node whether or not ids collide.
  for (const ref of buttons) {
    const d = await C.cdp("DOM.describeNode", { backendNodeId: ref.backendNodeId }, refSession(page, ref));
    const id = d.node.attributes[d.node.attributes.indexOf("id") + 1];
    const expected = !ref.frameId ? "m" : page.frameSessions.has(ref.frameId) ? "x" : "s";
    assert.equal(id[0], expected, `ref ${ref.refId} (${ref.backendNodeId}) resolved to ${id}`);
  }
  console.log(`duplicate backendNodeIds: ${dups}`);
  await C.cdp("Target.closeTarget", { targetId: page.targetId });
  // Whether ids collide depends on how this Chrome numbers nodes across processes (QA: none on Linux Chrome 157):
  // without a collision the case this test is about did not happen, which is a skip, not a failure.
  if (dups === 0) t.skip("this Chrome produced no duplicate backendNodeIds across frames; resolution checked anyway");
});

test("real: two captures of an unchanged page are identical", { skip }, async () => {
  const page = await open("app.html");
  const { ctx } = makeContext(C, page);
  for (const opts of [{}, { includeStableLocator: true }, { scope: "only_within_viewport" }, { interactiveOnly: true }]) {
    const a = await engine.capture(ctx, opts);
    const b = await engine.capture(ctx, opts);
    assert.deepEqual(b, a, JSON.stringify(opts));
  }
  await C.cdp("Target.closeTarget", { targetId: page.targetId });
});

test("real: loc only when unique and resolving to the same node; no main-world queries", { skip }, async () => {
  const page = await open("main-world-queries.html");
  await sleep(300);
  const { ctx, calls } = makeContext(C, page);
  const r = await engine.capture(ctx, { includeStableLocator: true });
  const byName = Object.fromEntries(r.refs.map((x) => [x.role + ":" + (x.name || x.backendNodeId), x]));
  const anchors = r.refs.filter((x) => x.role === "anchor");
  assert.equal(anchors[0].loc, "href:/one");
  assert.equal(anchors[1].loc, undefined, "duplicate href must not get loc");
  assert.equal(anchors[2].loc, undefined);
  assert.equal(byName["textbox:Query"].loc, 'css:input[name="q"]');
  assert.equal(byName["button:Go"].loc, 'css:button[aria-label="Go"]');
  assert.ok(!/loc=(unstable|ambiguous)/.test(r.content));
  // Every css: loc resolves (DOM domain, test-only) to exactly the ref's node.
  const doc = await C.cdp("DOM.getDocument", { depth: 0 }, page.sessionId);
  for (const ref of r.refs.filter((x) => x.loc?.startsWith("css:") && !x.frameId)) {
    const q = await C.cdp("DOM.querySelectorAll", { nodeId: doc.root.nodeId, selector: ref.loc.slice(4) }, page.sessionId);
    assert.equal(q.nodeIds.length, 1, ref.loc);
    const d = await C.cdp("DOM.describeNode", { nodeId: q.nodeIds[0] }, page.sessionId);
    assert.equal(d.node.backendNodeId, ref.backendNodeId, ref.loc);
  }
  // The engine never enables Runtime nor evaluates in the main world.
  const methods = calls.map((c) => c.method);
  assert.ok(!methods.includes("Runtime.enable"));
  assert.ok(!methods.includes("Runtime.evaluate"));
  assert.ok(methods.includes("Page.createIsolatedWorld"));
  const worlds = new Set(calls.filter((c) => c.method === "DOM.resolveNode").map((c) => c.params.executionContextId));
  for (const c of calls.filter((x) => x.method === "Runtime.callFunctionOn")) {
    assert.ok(typeof c.params.executionContextId === "number" && !c.params.objectId, "callFunctionOn must target an execution context");
    assert.ok(worlds.has(c.params.executionContextId), "callFunctionOn outside the isolated world");
  }
  // Main-world hooks saw nothing (read via evaluate: test harness only).
  const q = await C.cdp("Runtime.evaluate", { expression: "window.__q", returnByValue: true }, page.sessionId);
  assert.equal(q.result.value, 0, "main-world DOM queries observed");
  await C.cdp("Target.closeTarget", { targetId: page.targetId });
});

test("real: user-agent shadow nodes (date fields, file button) never reach page JS; they get role: locators", { skip }, async () => {
  const page = await open("forms.html");
  const { ctx, calls } = makeContext(C, page);
  const t0 = performance.now();
  const r = await engine.capture(ctx, { includeStableLocator: true });
  const ms = performance.now() - t0;
  assert.ok(ms < 3000, `took ${ms}ms`);
  const year = r.refs.find((x) => x.role === "spinbutton" && x.name === "연도");
  if (year) {
    assert.equal(year.loc, 'role:spinbutton[name="연도"]');
    const resolved = new Set(calls.filter((c) => c.method === "DOM.resolveNode").map((c) => c.params.backendNodeId));
    assert.ok(!resolved.has(year.backendNodeId), "UA shadow node was resolved into JS");
  }
  assert.ok(r.refs.filter((x) => x.loc?.startsWith("css:")).length >= 12);
  await C.cdp("Target.closeTarget", { targetId: page.targetId });
});

test("real: scope, root, interactiveOnly, maxResultLength, errors", { skip }, async () => {
  const page = await open("basic.html", "1280x720");
  const { ctx } = makeContext(C, page);
  const full = await engine.capture(ctx, {});
  const vp = await engine.capture(ctx, { scope: "only_within_viewport" });
  assert.ok(full.content.includes('text "Below"'));
  assert.ok(!vp.content.includes('text "Below"'));
  const io = await engine.capture(ctx, { interactiveOnly: true });
  assert.ok(!io.content.includes("text "));
  assert.equal(io.refs.length, full.refs.length);
  const iframe = full.refs.find((x) => x.role === "iframe");
  const sub = await engine.capture(ctx, { scope: "subtree", root: iframe.backendNodeId });
  assert.match(sub.content, /^iframe \[ref=1\]\n {2}root\n/);
  assert.equal(sub.refs[0].refId, 1);
  const probe = await engine.capture(ctx, { maxResultLength: 1 });
  // Not truncated; the probe only skips the wwt-lite <select> option lines.
  assert.match(full.content, /^ +options "One" \(selected\), "Two"$/m);
  assert.equal(probe.content, full.content.replace(/^ +options .*\n/gm, ""), "compat does not truncate");
  await assert.rejects(engine.capture(ctx, { scope: "subtree" }), (e) => e.error_code === "BTWIN_SNAPSHOT_FAILED");
  await assert.rejects(engine.capture(ctx, { scope: "subtree", root: 987654 }), (e) => e.error_code === "BTWIN_SNAPSHOT_FAILED");
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(engine.capture({ ...ctx, signal: ac.signal }, {}), (e) => e.error_code === "BTWIN_SNAPSHOT_FAILED");
  await C.cdp("Target.closeTarget", { targetId: page.targetId });
  await sleep(300);
  await assert.rejects(engine.capture(ctx, {}), (e) => e.error_code === "BTWIN_WEB_CONTENTS_UNAVAILABLE");
});

test("real: wwt-lite cuts text and names over 300 characters except in a subtree snapshot", { skip }, async () => {
  const page = await open("longtext.html", "1280x720");
  const { ctx } = makeContext(C, page);
  const vp = await engine.capture(ctx, { scope: "only_within_viewport" });
  const cut = vp.content.split("\n").filter((l) => /…" \(\+\d+ chars\)/.test(l));
  assert.ok(cut.length >= 2, vp.content);
  for (const l of vp.content.split("\n")) assert.ok(l.length < 400, `line not cut: ${l.slice(0, 80)}`);
  const link = vp.refs.find((x) => x.role === "anchor");
  const sub = await engine.capture(ctx, { scope: "subtree", root: link.backendNodeId });
  assert.ok(!sub.content.includes(" chars)"), sub.content.slice(0, 200));
  assert.ok(sub.content.split("\n").some((l) => l.length > 1000));
  await C.cdp("Target.closeTarget", { targetId: page.targetId });
});

test("real: 4,500-element page — worker result equals inline; event loop never blocked > 50ms", { skip }, async () => {
  const page = await open("gen/big?n=1500");
  const { ctx } = makeContext(C, page);
  const inline = createSnapshotEngine({ workerThresholdBytes: Infinity, maxChars: 0 });
  const worker = createSnapshotEngine({ workerThresholdBytes: 0, maxChars: 0 });
  // Replays one real payload so the measurement covers only the engine (CDP transport parsing
  // of the 1 MB message belongs to the daemon's CdpMux and is reported separately).
  const { content } = await C.cdp("Page.getAnnotatedPageContent", {}, page.sessionId);
  const replay = createSnapshotEngine({ maxChars: 0, source: { name: "replay", fetch: async () => ({ content }) } });
  const gapProbe = () => {
    let maxGap = 0;
    let last = performance.now();
    const timer = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 2);
    return () => { clearInterval(timer); return Math.max(maxGap, performance.now() - last); };
  };
  try {
    const a = await inline.capture(ctx, {});
    const b = await worker.capture(ctx, {});
    assert.equal(b.content, a.content);
    assert.deepEqual(b.refs, a.refs);
    assert.equal(a.refs.length, 4500);
    await replay.capture(ctx, {}); // warm the worker
    const stop = gapProbe();
    for (let i = 0; i < 5; i++) await replay.capture(ctx, {});
    const engineGap = stop();
    const stop2 = gapProbe();
    for (let i = 0; i < 3; i++) await engine.capture(ctx, {});
    const e2eGap = stop2();
    console.log(`max event-loop gap: engine only ${engineGap.toFixed(1)}ms, incl. test-harness CDP parsing ${e2eGap.toFixed(1)}ms`);
    assert.ok(engineGap < 50, `engine blocked the event loop ${engineGap}ms`);
  } finally {
    await replay.close();
    await inline.close();
    await worker.close();
    await C.cdp("Target.closeTarget", { targetId: page.targetId });
  }
});
