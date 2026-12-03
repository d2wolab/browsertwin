// C6: the DOM-walk source (S3) on a real Chrome. Skipped when Chrome is not installed.
// Golden match against the compat goldens is lower than APC's (user-agent / closed shadow content, names,
// locale strings); the floor below guards against regressions, not parity.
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
  engine = createSnapshotEngine({ source: "dom", format: "compat" });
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

test("real domwalk: golden match (10 pages, all option sets) >= 80%", { skip }, async () => {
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
    }
    for (const [key, snap] of Object.entries(compat.snaps)) {
      if (!key.startsWith("subtree")) continue;
      const root = ours.full.refs[Number(key.split("_")[1]) - 1]?.backendNodeId;
      const r = await engine.capture(ctx, { ...snap.opts, root });
      const cmp = compareGolden(snap.content, r.content, { port: srv.port, locMode: "full" });
      matched += cmp.matched; total += cmp.total;
    }
    await C.cdp("Target.closeTarget", { targetId: page.targetId });
  }
  console.log(`dom-walk golden match ${(matched / total * 100).toFixed(2)}% (${matched}/${total})`);
  assert.ok(matched / total >= 0.8);
});

test("real domwalk: refs resolve to their nodes (main, same-origin iframe, OOPIF); no main-world queries", { skip }, async () => {
  const page = await open("main-world-queries.html");
  await sleep(300);
  const { ctx, calls } = makeContext(C, page);
  const r = await engine.capture(ctx, { includeStableLocator: true });
  assert.ok(r.refs.length >= 5, r.content);
  for (const ref of r.refs) {
    const d = await C.cdp("DOM.describeNode", { backendNodeId: ref.backendNodeId }, refSession(page, ref));
    assert.ok(d.node, `ref ${ref.refId} resolves`);
  }
  const methods = calls.map((c) => c.method);
  assert.ok(!methods.includes("Runtime.enable"));
  assert.ok(calls.filter((c) => c.method === "Runtime.evaluate").every((c) => typeof c.params.contextId === "number"), "every evaluate targets an isolated world");
  const q = await C.cdp("Runtime.evaluate", { expression: "window.__q", returnByValue: true }, page.sessionId);
  assert.equal(q.result.value, 0, "main-world DOM queries observed");
  await C.cdp("Target.closeTarget", { targetId: page.targetId });

  const frames = await open("frames.html");
  await sleep(300);
  const f = await engine.capture(makeContext(C, frames).ctx);
  const inFrames = f.refs.filter((x) => x.frameId);
  assert.ok(inFrames.length > 0, "refs inside iframes carry frame ids");
  for (const ref of inFrames) {
    const d = await C.cdp("DOM.describeNode", { backendNodeId: ref.backendNodeId }, refSession(frames, ref));
    assert.ok(d.node, `iframe ref ${ref.refId} resolves in its own frame`);
  }
  await C.cdp("Target.closeTarget", { targetId: frames.targetId });
});
