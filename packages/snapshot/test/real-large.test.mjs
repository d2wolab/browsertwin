// Real Chrome: a large wiki-like page (local, generated): the snapshot stays fast, refs are the same with and
// without the locator bound, and only href: locators past the bound are missing. 127.0.0.1 only.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSnapshotEngine } from "../dist/index.js";
import { launchChrome, chromeAvailable } from "./lib/chrome.mjs";
import { startServer } from "./lib/server.mjs";
import { makeContext } from "./lib/engine-harness.mjs";

const skip = !chromeAvailable() && "Chrome not installed";
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
let C, srv;
before(async () => { if (skip) return; srv = await startServer(FIXTURES); C = await launchChrome(); });
after(async () => { await C?.close(); await srv?.close(); });

test("real large page: same refs and text with the locator bound; href locators limited to the budget", { skip }, async () => {
  const page = await C.newPage(null);
  await C.navigate(page.sessionId, `${srv.origin}/gen/wiki?n=40`, 800);
  const { ctx } = makeContext(C, page);
  const bounded = createSnapshotEngine({ locatorBudget: 20_000, maxChars: 0 });
  const free = createSnapshotEngine({ locatorBudget: 0, maxChars: 0 });
  try {
    const a = await bounded.capture(ctx, { scope: "full_page", includeStableLocator: true });
    const b = await free.capture(ctx, { scope: "full_page", includeStableLocator: true });
    // Without a locator the line shows the link's url instead (the usual form), so only loc=/url= differ.
    const strip = (s) => s.replace(/, (?:loc|url)=[^\],]*(?=[,\]])/g, "");
    assert.equal(strip(a.content), strip(b.content), "only loc=/url= differ");
    assert.deepEqual(a.refs.map((r) => r.refId), b.refs.map((r) => r.refId));
    const hrefs = (r) => r.refs.filter((x) => x.loc?.startsWith("href:")).length;
    const anchors = (await C.cdp("Runtime.evaluate", { expression: "document.querySelectorAll('a[href]').length", returnByValue: true }, page.sessionId)).result.value;
    assert.ok(hrefs(b) > hrefs(a), `free ${hrefs(b)} bounded ${hrefs(a)}`);
    assert.ok(hrefs(a) <= Math.max(1, Math.floor(20_000 / anchors)), `${hrefs(a)} href locators for ${anchors} anchors`);
    // The kept ones are the same locators the unbounded run gives to those refs.
    for (const r of a.refs) if (r.loc) assert.equal(r.loc, b.refs.find((x) => x.refId === r.refId).loc);
  } finally {
    await bounded.close();
    await free.close();
  }
});
