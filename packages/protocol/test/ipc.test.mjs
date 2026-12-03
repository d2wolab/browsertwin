import test from "node:test";
import assert from "node:assert/strict";
import { encodeJsonFrame, encodeBinaryFrame, FrameDecoder, FRAME_KIND, SESSION_ID_PATTERN } from "../dist/index.js";

test("ipc: frames round-trip across arbitrary chunking", () => {
  const a = encodeJsonFrame({ type: "hello", proto: "wwt-ipc/1", token: "t", client: "cli" });
  const b = encodeBinaryFrame(new Uint8Array([1, 2, 3]));
  const c = encodeJsonFrame({ type: "stdout", runId: "r", chunk: "한글\n" });
  assert.equal(a[0], FRAME_KIND.JSON);
  assert.equal(b[0], FRAME_KIND.BINARY);
  const all = Buffer.concat([a, b, c]);
  const dec = new FrameDecoder();
  const out = [];
  for (let i = 0; i < all.length; i += 3) out.push(...dec.push(all.subarray(i, i + 3)));
  assert.equal(out.length, 3);
  assert.equal(out[0].value.type, "hello");
  assert.deepEqual([...out[1].data], [1, 2, 3]);
  assert.equal(out[2].value.chunk, "한글\n");
  assert.equal(dec.pending, 0);
});

test("ipc: unknown kind throws", () => {
  assert.throws(() => new FrameDecoder().push(Buffer.from([0x00, 0, 0, 0, 0])));
});

test("ipc: session id rule", () => {
  assert.ok(SESSION_ID_PATTERN.test("a"));
  assert.ok(!SESSION_ID_PATTERN.test("-a"));
  assert.ok(!SESSION_ID_PATTERN.test("A"));
  assert.ok(!SESSION_ID_PATTERN.test("a".repeat(65)));
});
