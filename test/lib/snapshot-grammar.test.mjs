import test from "node:test";
import assert from "node:assert/strict";

import { cannedSnapshot } from "@wwt/protocol/testing";
import { parseSnapshotLine, validateSnapshot } from "./snapshot-grammar.mjs";

test("snapshot-grammar: canned fake snapshot is valid", () => {
  const r = validateSnapshot(cannedSnapshot({ url: "http://127.0.0.1/x", title: "T" }));
  assert.equal(r.refs, 5);
});

test("snapshot-grammar: parses name and metadata like the SDK", () => {
  const p = parseSnapshotLine('    textbox "Notes [x]" [ref=8, loc=css:textarea[aria-label="Notes"]]');
  assert.equal(p.indent, 4);
  assert.equal(p.role, "textbox");
  assert.equal(p.name, "Notes [x]");
  assert.deepEqual(p.meta, { ref: "8", loc: 'css:textarea[aria-label="Notes"]' });
});

test("snapshot-grammar: rejects odd indentation, missing newline, ref mismatch, unstable loc", () => {
  assert.throws(() => validateSnapshot({ content: "root\n button [ref=1]\n", refs: [{ refId: 1, backendNodeId: 1, role: "button", name: "" }] }));
  assert.throws(() => validateSnapshot({ content: "root", refs: [] }));
  assert.throws(() => validateSnapshot({ content: "root\n  button [ref=1]\n", refs: [] }));
  assert.throws(() => validateSnapshot({ content: "root\n  button [ref=1, loc=unstable]\n", refs: [{ refId: 1, backendNodeId: 1, role: "button", name: "", loc: "unstable" }] }));
});
