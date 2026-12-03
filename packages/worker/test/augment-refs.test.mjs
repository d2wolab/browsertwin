// augment refs: stale-ref hints and the short wait for an empty snapshot.
import assert from "node:assert/strict";
import { test } from "node:test";

import { EMPTY_SNAPSHOT_NOTE, STALE_REF_NEXT, explainStaleRef, parseSnapshotRefs, rememberSnapshot, snapshotLooksEmpty, withSnapshotWait } from "../dist/augment/index.js";

const SNAP = `[p1 "목록" | space "s"(1)]
root
  container
    button "검색" [ref=6]
    anchor [ref=2, url=http://127.0.0.1/next]
      text "다음"
    textbox [ref=4, loc=css:input[name="q"]]
    combobox "기간" [ref=7, loc=css:select[name="p"]]`;

test("refs: role and name from snapshot lines (inline or the first text below)", () => {
  const m = parseSnapshotRefs(SNAP);
  assert.deepEqual(m.get("6"), { role: "button", name: "검색" });
  assert.deepEqual(m.get("2"), { role: "anchor", name: "다음" });
  assert.deepEqual(m.get("4"), { role: "textbox", name: "" });
  assert.deepEqual(m.get("7"), { role: "combobox", name: "기간" });
});

function fakePage(value) {
  const calls = [];
  return {
    calls,
    async cdp(method, params) {
      calls.push(method);
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.evaluate") return { result: { value: typeof value === "function" ? value(params) : value } };
      return {};
    },
  };
}
const stale = () => new Error("page.click failed: Stale ref: @6; take a new snapshot");

test("refs: a stale ref names the one element like it on the new page, or says to take a new snapshot", async () => {
  const one = fakePage({ count: 1, selector: "#btnSearch" });
  rememberSnapshot(one, SNAP);
  const e = await explainStaleRef(stale(), one, "click");
  assert.equal(e.message, 'page.click failed: Stale ref: @6; take a new snapshot. @6 was button "검색"; this page has one button "검색": page.click("#btnSearch") (check it is the one you mean, or take a new snapshot)');
  assert.equal(e.staleRef.selector, "#btnSearch");

  const none = fakePage({ count: 0, selector: null });
  rememberSnapshot(none, SNAP);
  assert.equal((await explainStaleRef(stale(), none, "click")).message, `page.click failed: Stale ref: @6; take a new snapshot. @6 was button "검색"; this page has none; ${STALE_REF_NEXT}`);

  const unknown = fakePage({ count: 1, selector: "#x" });
  assert.equal((await explainStaleRef(stale(), unknown, "click")).message, `page.click failed: Stale ref: @6; take a new snapshot. ${STALE_REF_NEXT}`, "a ref this script did not see");
  const other = new Error("page.click failed: timeout");
  assert.equal((await explainStaleRef(other, one, "click")).message, "page.click failed: timeout");
});

test("snapshot: content is returned at once; an empty page is waited for and taken again; still empty gets the note", async () => {
  assert.equal(snapshotLooksEmpty("[p1 | space]\nroot"), true);
  assert.equal(snapshotLooksEmpty('[p1 "" | space "refs"(1): 1 managed, 0 untracked — p1* ""]\nroot'), true, "the header is not content");
  assert.equal(snapshotLooksEmpty(SNAP), false);
  // Hidden lines are not content; a page of only hidden nodes still looks empty.
  const hiddenOnly = ["[p1 \"x\" | space]", "root", "  clickable [ref=2]", '    clickable "AI 챗봇" [hidden: off-screen] [ref=3]', "      button [hidden: off-screen] [ref=1]", ...Array.from({ length: 60 }, () => "        image [hidden: off-screen]")].join("\n");
  assert.equal(snapshotLooksEmpty(hiddenOnly), true);

  let n = 0;
  const full = withSnapshotWait(async () => (n++, SNAP));
  const fp = fakePage({ text: 10, url: "http:" });
  const t0 = Date.now();
  assert.equal(await full.call(fp), SNAP);
  assert.equal(fp.calls.length, 0, "no probe for a snapshot with content");
  assert.ok(Date.now() - t0 < 50);

  let shots = 0;
  let polls = 0;
  const late = withSnapshotWait(async () => (shots++ === 0 ? "[p1]\nroot" : SNAP));
  const lp = fakePage(() => ({ text: ++polls >= 3 ? 40 : 0, url: "https:" }));
  assert.equal(await late.call(lp), SNAP);
  assert.equal(shots, 2);

  const empty = withSnapshotWait(async () => "[p1]\nroot");
  const ep = fakePage({ text: 0, url: "https:" });
  const t1 = Date.now();
  const out = await empty.call(ep);
  assert.ok(Date.now() - t1 >= 2400, "waited the whole bound");
  assert.ok(out.endsWith(EMPTY_SNAPSHOT_NOTE));

  const local = withSnapshotWait(async () => "[p1]\nroot");
  assert.equal(await local.call(fakePage({ text: 0, url: "file:" })), "[p1]\nroot", "not for file: / about: pages");
});

test("refs: a stale clickable ref names the one element with that text (outermost of a nested chain), else a new snapshot", async () => {
  const vm = await import("node:vm");
  const fs = await import("node:fs");
  const { parseHtml, pageGlobals } = await import("./lib/mini-dom.mjs");
  const html = fs.readFileSync(new URL("../../snapshot/test/fixtures/websquare-like.html", import.meta.url), "utf8");
  const pageOn = (doc) => fakePage((params) => vm.runInNewContext(params.expression, pageGlobals(doc)));
  const snap = `root\n  clickable "일반용역" [ref=21]\n  clickable "검색" [ref=22]\n  clickable "${"가".repeat(80)}…" [ref=23]`;
  const staleAt = (n) => new Error(`page.click failed: Stale ref: @${n}; take a new snapshot`);

  const page = pageOn(parseHtml(html));
  rememberSnapshot(page, snap);
  // <div id=chk_service><span class=box></span><span>"일반용역"</span></div>: the div, not the inner span.
  const e = await explainStaleRef(staleAt(21), page, "click");
  assert.equal(e.staleRef.selector, "#chk_service", e.message);
  assert.match(e.message, /@21 was clickable "일반용역"; this page has one clickable "일반용역": page\.click\("#chk_service"\)/);
  assert.equal((await explainStaleRef(staleAt(22), page, "click")).staleRef.selector, "#btn_search", "the heading 입찰공고 검색 is not the same text");

  const twice = pageOn(parseHtml(`<html><body><div><span>확인</span></div><p><b>확인</b></p></body></html>`));
  rememberSnapshot(twice, `root\n  clickable "확인" [ref=5]`);
  const t = await explainStaleRef(staleAt(5), twice, "click");
  assert.equal(t.staleRef.selector, null);
  assert.match(t.message, /this page has 2 of them; after a goto/);

  // A cut name is not the element's whole text: no lookup, just the plain next step.
  const cut = pageOn(parseHtml(html));
  rememberSnapshot(cut, snap);
  assert.equal((await explainStaleRef(staleAt(23), cut, "click")).message, `page.click failed: Stale ref: @23; take a new snapshot. ${STALE_REF_NEXT}`);
  assert.ok(!cut.calls.includes("Runtime.evaluate"));
});

test("refs: with the daemon's read probe the hints never touch the SDK's page.cdp (it drops every snapshot ref)", async () => {
  const { setReadProbeSource } = await import("../dist/augment/read-probe.js");
  const asked = [];
  setReadProbeSource(async (targetId, probe, args) => {
    asked.push({ targetId, probe, args });
    return args.op === "ready" ? { value: { text: 5, url: "http:", ready: "complete" } } : { value: { count: 1, selector: "#btnSearch" } };
  });
  try {
    const page = { targetId: "T1", ...fakePage({ count: 0 }) };
    rememberSnapshot(page, SNAP);
    const err = await explainStaleRef(stale(), page, "click");
    assert.match(err.message, /this page has one button "검색": page\.click\("#btnSearch"\)/);
    const wait = withSnapshotWait(async () => "root\n");
    await wait.call(page);
    assert.deepEqual(page.calls, [], "page.cdp was not used");
    assert.ok(asked.every((a) => a.probe === "ref" && a.targetId === "T1"));
    assert.deepEqual([...new Set(asked.map((a) => a.args.op))].sort(), ["find", "ready"]);
  } finally {
    setReadProbeSource(undefined);
  }
});
