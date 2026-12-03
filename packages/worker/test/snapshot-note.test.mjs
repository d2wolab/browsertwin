// 305 N1/N2: a cut or folded snapshot is said on stderr too (a script that keeps only some lines never sees its last
// line); refs on lines with state markers ([inferred: close], [checked]) are remembered.
import assert from "node:assert/strict";
import test from "node:test";

const { cutOrFoldNote, parseSnapshotRefs } = await import("../dist/augment/refs.js");

test("cutOrFoldNote: folded, cut, neither", () => {
  const folded = `root\n  text "a"\ntext "[snapshot folded: lists longer than 25 items show their first 25, 78001 of 412345 characters shown. A list's '+N more items' line says how to see the rest]"\n`;
  assert.match(cutOrFoldNote(folded), /^\[btwin\] page\.snapshot was too long \(412345 characters\): lists longer than 25 items show only their first 25; a "\+N more items here" line/);
  const cut = `root\ntext "[snapshot cut: 79990 of 200000 characters shown. To see the rest, narrow it: …]"\n`;
  assert.match(cutOrFoldNote(cut), /^\[btwin\] page\.snapshot was cut at 79990 of 200000 characters/);
  assert.equal(cutOrFoldNote('root\n  button "snapshot cut: 1 of 2 characters shown" [ref=1]\n'), undefined);
});

test("parseSnapshotRefs: a ref after state markers is remembered", () => {
  const m = parseSnapshotRefs('root\n  clickable [inferred: close] [ref=36]\n  checkbox "동의" [unchecked] [ref=2]\n  button "OK" [ref=3, loc=css:button]\n');
  assert.deepEqual([...m.keys()].sort(), ["2", "3", "36"]);
  assert.equal(m.get("2").name, "동의");
  assert.equal(m.get("36").role, "clickable");
});
