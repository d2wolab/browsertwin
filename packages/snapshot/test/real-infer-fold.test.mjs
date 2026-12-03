// Real Chrome, 127.0.0.1 only (305 N1/N2): fixes off vs on.
// N1: a campaign gate whose close button is a div with an SVG and hashed class names, and an app banner whose close
// button has class "btn_close". N2: 1500 brand checkboxes before 40 result cards (full_page over the 80k cap).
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

before(async () => {
  if (skip) return;
  srv = await startServer(FIXTURES);
  C = await launchChrome({ owner: "[wwt] infer/fold" });
});
after(async () => {
  await C?.close();
  await srv?.close();
});

async function open(name) {
  const page = await C.newPage(null);
  await C.navigate(page.sessionId, `${srv.origin}/${name}`, 800);
  return makeContext(C, page).ctx;
}

test("N1 real: icon-only close buttons get [inferred: …] (on) and nothing (off)", { skip }, async () => {
  const on = createSnapshotEngine();
  const off = createSnapshotEngine({ inferNames: false });
  try {
    const ctx = await open("gate-popup.html");
    const a = await on.capture(ctx, {});
    const b = await off.capture(ctx, {});
    const pick = (s) => s.content.split("\n").filter((l) => /\[ref=/.test(l) && !/"/.test(l));
    console.log("N1 off:\n" + pick(b).join("\n") + "\nN1 on:\n" + pick(a).join("\n"));
    assert.ok(!b.content.includes("inferred"), "off: no inferred names");
    assert.match(a.content, /\[inferred: close\? from corner\] \[ref=\d+\]/, "hashed-class X in the gate's corner");
    assert.match(a.content, /button (?:\[[a-z :-]+\] )*\[inferred: close from class\] \[ref=\d+\]/, "btn_close (the small window may put it off-screen: [hidden: off-screen] comes first)");
    assert.equal((a.content.match(/inferred: close/g) || []).length, 2, "the round icon next to the X is not called close");
    assert.equal(a.refs.length, b.refs.length);
  } finally {
    await on.close();
    await off.close();
  }
});

test("N2 real: full_page over the cap keeps the cards after 1500 filters (on); the tail cut loses them (off)", { skip }, async () => {
  const on = createSnapshotEngine();
  const off = createSnapshotEngine({ fold: false });
  try {
    const ctx = await open("long-filters.html");
    const t0 = performance.now();
    const a = await on.capture(ctx, { scope: "full_page", includeStableLocator: true });
    const ta = performance.now() - t0;
    const b = await off.capture(ctx, { scope: "full_page", includeStableLocator: true });
    const cards = (s) => s.content.split("\n").filter((l) => /^\s*text "상품 \d+ 에어프라이어 리뷰/.test(l)).length;
    console.log(`N2 off: ${b.content.length} chars, cards ${cards(b)}, last line ${b.content.trimEnd().split("\n").at(-1).slice(0, 90)}`);
    console.log(`N2 on: ${a.content.length} chars, cards ${cards(a)}, ${ta.toFixed(0)} ms, last line ${a.content.trimEnd().split("\n").at(-1).slice(0, 110)}`);
    assert.equal(cards(b), 0, "off: no card survives the cut");
    assert.ok(cards(a) >= 5, "on: at least the first five cards");
    assert.ok(a.content.length <= 80_000);
    assert.match(a.content, /text "\[\+\d+ more items here/);
  } finally {
    await on.close();
    await off.close();
  }
});
