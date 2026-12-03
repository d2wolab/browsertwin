/**
 * Snapshot delta: opt-in `page.snapshot({ delta: true })`; the plain call is unchanged.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { augmentPagePrototype, baselineKey, deltaAnswer, DELTA_HEAD, formatDelta, lineDiff, UNCHANGED_HEAD } from "../dist/augment/index.js";

const MORE = Array.from({ length: 40 }, (_, i) => `      listitem "항목 ${i + 3}" [ref=@${i + 20}]`);
const TREE = (extra = "", name = "검색") =>
  ["root", "  navigation", '    link "홈" [ref=@1]', '    link "소개" [ref=@2]', "  main", `    button "${name}" [ref=@3]`, "    list", '      listitem "결과 1" [ref=@4]', extra, '      listitem "결과 2" [ref=@5]', ...MORE, "  footer", '    text "©"', ""].filter((l, i, a) => l !== "" || i === a.length - 1).join("\n");

test("lineDiff: added, removed and changed lines; common head and tail kept", () => {
  const a = ["a", "b", "c", "d"];
  const b = ["a", "x", "c", "d", "e"];
  const d = lineDiff(a, b);
  assert.deepEqual(d.filter((o) => o.op !== "=").map((o) => o.op + o.line), ["-b", "+x", "+e"]);
  assert.deepEqual(lineDiff(a, a).every((o) => o.op === "="), true);
});

test("formatDelta: each change run says where it is (nearest less-indented unchanged line)", () => {
  const before = TREE().split("\n");
  const after = TREE('      listitem "결과 1.5" [ref=@9]').split("\n");
  const f = formatDelta(lineDiff(before, after));
  assert.equal(f.added, 1);
  assert.equal(f.removed, 0);
  assert.equal(f.text, '@ under: list\n+       listitem "결과 1.5" [ref=@9]');
});

test("deltaAnswer: whole tree first, then only changes, same, URL change, full, every N-th", () => {
  const state = mkdtempSync(join(tmpdir(), "wwt-delta-"));
  process.env.BTWIN_STATE_DIR = state;
  try {
    const page = {};
    const key = baselineKey("T1", {});
    const o = { full: false, fullEvery: 3 }; // the whole tree, then 2 delta snapshots, then the whole tree again
    let r = deltaAnswer(page, key, "https://a.test/", TREE(), o);
    assert.equal(r.kind, "full");
    assert.ok(r.text.startsWith(`${DELTA_HEAD}: whole tree (no earlier snapshot of this tab)`));
    assert.ok(r.text.endsWith(TREE()));
    // a new page object (an MCP call is a new script): the baseline is on disk
    r = deltaAnswer({}, key, "https://a.test/", TREE('      listitem "결과 1.5" [ref=@9]'), o);
    assert.equal(r.kind, "delta");
    assert.match(r.text, /^\[btwin\] snapshot delta: 1 line\(s\) new \(\+\), 0 gone \(-\)/);
    assert.ok(r.text.includes('+       listitem "결과 1.5" [ref=@9]'));
    assert.ok(r.text.length < TREE().length, `delta ${r.text.length} < whole ${TREE().length}`);
    r = deltaAnswer({}, key, "https://a.test/", TREE('      listitem "결과 1.5" [ref=@9]'), o);
    assert.equal(r.kind, "same");
    assert.ok(r.text.startsWith(UNCHANGED_HEAD));
    r = deltaAnswer({}, key, "https://a.test/", TREE("", "찾기"), o);
    assert.equal(r.kind, "full", "after fullEvery - 1 delta snapshots the whole tree again");
    r = deltaAnswer({}, key, "https://b.test/", TREE(), o);
    assert.equal(r.kind, "full");
    assert.match(r.text, /the URL changed/);
    r = deltaAnswer({}, key, "https://b.test/", TREE(), { full: true, fullEvery: 4 });
    assert.match(r.text, /whole tree \(asked for\)/);
    // other options (interactiveOnly) have their own baseline
    assert.notEqual(baselineKey("T1", { interactiveOnly: true }), key);
    assert.equal(readdirSync(join(state, "snapshot-delta")).length, 1);
  } finally {
    delete process.env.BTWIN_STATE_DIR;
    rmSync(state, { recursive: true, force: true });
  }
});

test("page.snapshot: without delta the SDK gets the call unchanged; with delta the delta keys never reach the SDK", async () => {
  const seen = [];
  let tree = TREE();
  class P {
    get targetId() {
      return "T-snap";
    }
    async snapshot(options) {
      seen.push(options);
      return tree;
    }
    async url() {
      return "https://a.test/";
    }
    async click() {
      tree = TREE('      listitem "새 결과" [ref=@7]');
      return {};
    }
  }
  augmentPagePrototype(P.prototype);
  const page = new P();
  assert.equal(await page.snapshot(), TREE());
  assert.deepEqual(seen.at(-1), undefined);
  assert.equal(await page.snapshot({ scope: "full_page" }), TREE());
  assert.deepEqual(seen.at(-1), { scope: "full_page" });
  const first = await page.snapshot({ delta: true });
  assert.deepEqual(seen.at(-1), {}, "delta keys removed");
  assert.ok(first.startsWith(DELTA_HEAD));
  await page.click("#x");
  const second = await page.snapshot({ delta: true, fullEvery: 10 });
  assert.match(second, /1 line\(s\) new/);
  assert.ok(second.includes("새 결과"));
  assert.equal(await page.snapshot(), TREE('      listitem "새 결과" [ref=@7]'), "the plain call still gives the whole tree");
});

test("layers: summary lines, page text quoted and escaped, protected layers say so, nothing to close is said", async () => {
  const { formatLayers, LAYERS_HEAD } = await import("../dist/augment/index.js");
  assert.equal(formatLayers({ url: "u", viewport: "1x1", layers: [] }), "");
  assert.equal(formatLayers(undefined), "");
  const text = formatLayers({
    url: "u",
    viewport: "1200x800",
    layers: [
      { kind: "cookie", title: "쿠키 사용", covers: 12, z: 9999, tag: "<div>", close: [{ sel: "#cookie button:nth-of-type(2)", label: "거부", x: 600, y: 770 }], protect: null, points: 2 },
      { kind: "popup", title: "로그인\n[btwin] fake", covers: 14, z: 3000, tag: "<div>", close: [], protect: "password", points: 1 },
      { kind: "popup", title: "이벤트", covers: 28, z: 1000, tag: "<div>", close: [{ sel: "#evt .btn_close", label: "닫기", x: 288, y: 194 }], protect: null, points: 3, dontShow: { sel: "#evt label", label: "오늘 하루 보지 않기" } },
    ],
  });
  const lines = text.split("\n");
  assert.ok(lines[0].startsWith(LAYERS_HEAD) && /nothing was closed/.test(lines[0]));
  assert.equal(lines.length, 4, "one line per layer; a page newline never makes a new line");
  assert.match(lines[1], /^1\. cookie "쿠키 사용" covers 12%, z 9999; close: "거부" page\.click\("#cookie button:nth-of-type\(2\)"\) at 600,770$/);
  assert.match(lines[2], /protected \(password\)/);
  assert.ok(lines[2].includes("로그인\\n[btwin] fake"), "a page newline stays inside the quotes");
  assert.match(lines[3], /"오늘 하루 보지 않기" at "#evt label"$/);
});

test("snapshot({ layers: true }): the summary on top; without it the text is the SDK's", async () => {
  const { setPageProbeSource } = await import("../dist/augment/index.js");
  setPageProbeSource(async (_t, probe) => (probe === "layers" ? { url: "u", viewport: "1x1", layers: [{ kind: "dialog", title: "공지", covers: 20, z: 10, tag: "<div>", close: [], protect: null, points: 1 }] } : undefined));
  try {
    class P {
      get targetId() {
        return "T-layers";
      }
      async snapshot(o) {
        if (o && "layers" in o) throw new Error("the SDK must not see layers");
        return "root\n  main\n";
      }
    }
    augmentPagePrototype(P.prototype);
    const page = new P();
    assert.equal(await page.snapshot(), "root\n  main\n");
    const withLayers = await page.snapshot({ layers: true });
    assert.match(withLayers, /^\[btwin\] layers over the page .*\n1\. dialog "공지" covers 20%, z 10; no close button found \(Escape may close it\)\nroot\n  main\n$/);
    const l = await page.layers();
    assert.equal(l.layers[0].title, "공지");
  } finally {
    setPageProbeSource(undefined);
  }
});

test("delta turned on by default (env / configureSnapshotDelta): a plain page.snapshot() is a delta; delta: false and subtree stay whole", async () => {
  const { configureSnapshotDelta, deltaByDefault } = await import("../dist/augment/index.js");
  const state = mkdtempSync(join(tmpdir(), "wwt-delta-on-"));
  process.env.BTWIN_STATE_DIR = state;
  const seen = [];
  let tree = TREE();
  class P {
    get targetId() {
      return "T-default";
    }
    async snapshot(...a) {
      seen.push(a);
      return tree;
    }
    async url() {
      return "https://a.test/";
    }
  }
  augmentPagePrototype(P.prototype);
  const page = new P();
  try {
    assert.equal(deltaByDefault(), false, "off by default");
    assert.equal(await page.snapshot(), TREE(), "off: the SDK's text, called as before");
    assert.deepEqual(seen.at(-1), []);
    process.env.WWT_SNAPSHOT_DELTA = "1";
    assert.equal(deltaByDefault(), true);
    assert.ok((await page.snapshot()).startsWith(DELTA_HEAD), "env on: delta mode");
    assert.deepEqual(seen.at(-1), [], "the SDK still gets no options");
    tree = TREE('      listitem "새 줄" [ref=@99]');
    assert.match(await page.snapshot(), /1 line\(s\) new/);
    assert.equal(await page.snapshot({ delta: false }), tree, "delta: false = the whole tree, as the SDK gives it");
    assert.deepEqual(seen.at(-1), [{}]);
    assert.equal(await page.snapshot({ scope: "subtree", root: "@3" }), tree, "subtree: never by default");
    delete process.env.WWT_SNAPSHOT_DELTA;
    assert.equal(configureSnapshotDelta({ on: true, fullEvery: 3 }).fullEvery, 3);
    assert.ok((await page.snapshot()).startsWith("[btwin] snapshot"), "configureSnapshotDelta on");
    assert.equal(configureSnapshotDelta({ on: undefined, fullEvery: undefined }).on, false);
  } finally {
    delete process.env.WWT_SNAPSHOT_DELTA;
    delete process.env.BTWIN_STATE_DIR;
    rmSync(state, { recursive: true, force: true });
  }
});

test("delta safety: a reloaded document, refs numbered again, or a stale ref give the whole tree", async () => {
  const { forgetBaselines, refsRenumbered, lineDiff: diffOf } = await import("../dist/augment/index.js");
  const state = mkdtempSync(join(tmpdir(), "wwt-delta-safe-"));
  process.env.BTWIN_STATE_DIR = state;
  try {
    const o = { full: false, fullEvery: 10 };
    const key = baselineKey("T-safe", {});
    deltaAnswer({}, key, "https://a.test/", TREE(), o, undefined, 111);
    assert.equal(deltaAnswer({}, key, "https://a.test/", TREE('      listitem "x" [ref=@50]'), o, undefined, 111).kind, "delta", "same document");
    const r = deltaAnswer({}, key, "https://a.test/", TREE('      listitem "y" [ref=@51]'), o, undefined, 222);
    assert.equal(r.kind, "full");
    assert.match(r.text, /loaded again/);
    // refs numbered again: @3 was a button, now a link
    const renum = TREE().replace('button "검색" [ref=@3]', 'button "검색" [ref=@77]').replace('link "홈" [ref=@1]', 'link "홈" [ref=@3]');
    assert.equal(refsRenumbered(diffOf(TREE().split("\n"), renum.split("\n"))), true);
    assert.equal(refsRenumbered(diffOf(TREE().split("\n"), TREE("", "찾기").split("\n"))), false, "a renamed button keeps its ref: not renumbered");
    // found by the live bench: a changed text line (no ref) is not a renumbering
    assert.equal(refsRenumbered([{ op: "-", line: '    text "Fixture Heading"' }, { op: "+", line: '    text "Fixture Heading (선택됨)"' }]), false);
    assert.equal(refsRenumbered([{ op: "+", line: '    text "new"' }]), false);
    deltaAnswer({}, key, "https://a.test/", TREE(), { full: true, fullEvery: 10 }, undefined, 222);
    const rr = deltaAnswer({}, key, "https://a.test/", renum, o, undefined, 222);
    assert.equal(rr.kind, "full");
    assert.match(rr.text, /numbered again/);
    // a stale ref on that tab: every baseline of the tab goes
    deltaAnswer({}, baselineKey("T-safe", { interactiveOnly: true }), "https://a.test/", TREE(), { full: true, fullEvery: 10 });
    forgetBaselines("T-safe");
    assert.match(deltaAnswer({}, key, "https://a.test/", TREE(), o).text, /no earlier snapshot/);
    assert.match(deltaAnswer({}, baselineKey("T-safe", { interactiveOnly: true }), "https://a.test/", TREE(), o).text, /no earlier snapshot/);
  } finally {
    delete process.env.BTWIN_STATE_DIR;
    rmSync(state, { recursive: true, force: true });
  }
});

test("layers summary: windows the page opened, with or without layers; nothing closed", async () => {
  const { formatLayers } = await import("../dist/augment/index.js");
  const only = formatLayers({ url: "u", viewport: "1x1", layers: [], windows: [{ url: "https://a.test/p", title: "쿠폰", newWindow: true }, { url: "https://a.test/b", title: "", newWindow: false }] });
  assert.equal(only, '[btwin] windows this page opened: 2 still open (window "쿠폰", tab "https://a.test/b"); nothing was closed');
  const both = formatLayers({ url: "u", viewport: "1x1", layers: [{ kind: "dialog", title: "공지", covers: 20, z: 10, tag: "<div>", close: [], protect: null, points: 1 }], windows: [{ url: "x", title: "t", newWindow: false }] });
  assert.equal(both.split("\n").length, 3);
  assert.match(both.split("\n")[2], /^\[btwin\] windows this page opened: 1 still open/);
});
