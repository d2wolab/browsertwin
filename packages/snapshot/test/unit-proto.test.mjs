import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseProto, PROTO } from "../scripts/gen-proto.mjs";
import { FIELDS, AXRole, ContentAttributeType, FormControlType } from "../dist/proto/schema.generated.js";
import { decodeApc, ApcDecodeError } from "../dist/proto/apc.js";
import { loadApc } from "./lib/golden.mjs";

test("unit proto: generated field numbers match the vendored .proto", () => {
  const { messages, enums } = parseProto(fs.readFileSync(PROTO, "utf8"));
  for (const [msg, fields] of Object.entries(FIELDS)) {
    for (const [name, num] of Object.entries(fields)) assert.equal(messages[msg][name].number, num, `${msg}.${name}`);
  }
  assert.deepEqual(AXRole, enums.AXRole);
  assert.deepEqual(ContentAttributeType, enums.ContentAttributeType);
  assert.deepEqual(FormControlType, enums.FormControlType);
});

test("unit proto: decodes a saved payload; ids, types, geometry present", () => {
  const page = decodeApc(loadApc("basic").content);
  assert.equal(page.root.type, 1);
  assert.ok(page.viewport && page.viewport.w > 0);
  let n = 0, anchors = 0;
  (function walk(x) { n++; if (x.type === 22) { anchors++; assert.match(x.url, /\/next$/); } assert.ok(x.domId > 0); x.children.forEach(walk); })(page.root);
  assert.ok(n > 40);
  assert.equal(anchors, 1);
});

test("unit proto: malformed input rejects with ApcDecodeError", () => {
  assert.throws(() => decodeApc(Buffer.from([0x12, 0x40, 0x01])), ApcDecodeError);
  assert.throws(() => decodeApc(Buffer.alloc(0)), ApcDecodeError);
  // Truncated real payload.
  const b = Buffer.from(loadApc("basic").content, "base64");
  assert.throws(() => decodeApc(b.subarray(0, Math.floor(b.length / 2))), ApcDecodeError);
});
