import test from "node:test";
import assert from "node:assert/strict";
import { encodeScreenFrame, decodeScreenFrame, HOSTAPI_METHODS, HOSTAPI_VERSION, encodeBinaryFrame, FrameDecoder } from "../dist/index.js";

test("hostapi: screen frame round-trip inside an I1 binary frame", () => {
  const header = { streamId: "s1", seq: 7, ts: 1, deviceWidth: 800, deviceHeight: 600, scrollX: 0, scrollY: 10, pageScale: 1 };
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const frames = new FrameDecoder().push(encodeBinaryFrame(encodeScreenFrame(header, jpeg)));
  const decoded = decodeScreenFrame(frames[0].data);
  assert.deepEqual(decoded.header, header);
  assert.deepEqual([...decoded.jpeg], [...jpeg]);
});

test("hostapi: method list and version", () => {
  assert.equal(HOSTAPI_VERSION, "hostapi/1");
  for (const m of ["ownership.takeOver", "ownership.giveBack", "control.ack", "window.show", "input.text"]) {
    assert.ok(HOSTAPI_METHODS.includes(m), m);
  }
  assert.ok(!HOSTAPI_METHODS.includes("input.composition"));
});

test("hostapi: profile management methods (standalone + embedded)", async () => {
  const { HOSTAPI_ERROR } = await import("../dist/index.js");
  for (const m of ["profiles.list", "profiles.setRetention", "profiles.remove"]) assert.ok(HOSTAPI_METHODS.includes(m), m);
  assert.equal(new Set(Object.values(HOSTAPI_ERROR)).size, Object.keys(HOSTAPI_ERROR).length);
});
