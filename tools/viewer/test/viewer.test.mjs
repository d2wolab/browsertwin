/**
 * Viewer server: token path, Host check, method allow-list, SSE fan-out of
 * notifications and frames, ack when no page is open. No daemon, no Chrome.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";

import { PACKAGE_NAME, VIEWER_METHODS, startViewer } from "../dist/index.js";

class FakeClient {
  constructor() {
    this.calls = [];
    this.notes = new Map();
    this.frameListeners = new Set();
  }
  async call(method, params) {
    this.calls.push({ method, params });
    if (method === "window.show" && params.spaceId === 9) throw Object.assign(new Error("no Space 9"), { code: -32010 });
    return { ok: method };
  }
  on(name, l) {
    this.notes.set(name, l);
    return () => this.notes.delete(name);
  }
  onFrame(l) {
    this.frameListeners.add(l);
    return () => this.frameListeners.delete(l);
  }
  frame(h, jpeg) {
    for (const l of this.frameListeners) l(h, jpeg);
  }
}

function raw(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("viewer: package loads", () => {
  assert.equal(PACKAGE_NAME, "@wwt/viewer");
  assert.ok(!VIEWER_METHODS.includes("profiles.remove"), "no destructive profile calls from the page");
});

test("viewer: serves only under the token path, only to a loopback Host", async () => {
  const client = new FakeClient();
  const v = await startViewer({ client });
  assert.match(v.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/);
  assert.equal((await fetch(v.url)).status, 200);
  assert.match(await (await fetch(v.url)).text(), /wwt-lite viewer/);
  assert.equal((await fetch(`http://127.0.0.1:${v.port}/`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${v.port}/${"0".repeat(32)}/`)).status, 404);
  assert.equal((await raw(v.port, `/${v.token}/`, { Host: "evil.example:80" })).status, 403);
  await v.close();
});

test("viewer: rpc allow-list and error pass-through", async () => {
  const client = new FakeClient();
  const v = await startViewer({ client });
  const post = (body, type = "application/json") => fetch(v.url + "rpc", { method: "POST", headers: { "Content-Type": type }, body: JSON.stringify(body) });
  assert.deepEqual(await (await post({ method: "spaces.list", params: {} })).json(), { result: { ok: "spaces.list" } });
  assert.equal((await post({ method: "profiles.remove", params: { id: "default" } })).status, 403);
  assert.equal((await post({ method: "spaces.list" }, "text/plain")).status, 415);
  assert.deepEqual(await (await post({ method: "window.show", params: { spaceId: 9 } })).json(), { error: { code: -32010, message: "no Space 9" } });
  assert.deepEqual(client.calls.map((c) => c.method), ["spaces.list", "window.show"]);
  await v.close();
});

test("viewer: notifications and frames reach the page; frames are acked when no page is open", async () => {
  const client = new FakeClient();
  const v = await startViewer({ client });
  client.frame({ streamId: "s1", seq: 1, ts: 1, deviceWidth: 10, deviceHeight: 10, scrollX: 0, scrollY: 0, pageScale: 1 }, Buffer.from([1, 2]));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(client.calls.at(-1), { method: "screencast.ack", params: { streamId: "s1", seq: 1 } });

  const ac = new AbortController();
  const res = await fetch(v.url + "events", { signal: ac.signal });
  const reader = res.body.getReader();
  const got = [];
  const pump = (async () => {
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += Buffer.from(value).toString("utf8");
      for (let i; (i = buf.indexOf("\n\n")) >= 0; ) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (block.startsWith("data: ")) got.push(JSON.parse(block.slice(6)));
      }
    }
  })().catch(() => {});
  await new Promise((r) => setTimeout(r, 30));
  client.notes.get("control.changed")({ spaceId: 1, ownership: "agentDelegatedToUser", source: "viewer-input", at: 5 });
  client.frame({ streamId: "s1", seq: 2, ts: 2, deviceWidth: 10, deviceHeight: 10, scrollX: 0, scrollY: 0, pageScale: 1 }, Buffer.from([0xff, 0xd8]));
  const start = Date.now();
  while (got.length < 2 && Date.now() - start < 2000) await new Promise((r) => setTimeout(r, 10));
  assert.equal(got[0].kind, "note");
  assert.equal(got[0].method, "control.changed");
  assert.equal(got[1].kind, "frame");
  assert.equal(got[1].jpeg, "/9g=");
  assert.equal(client.calls.filter((c) => c.method === "screencast.ack").length, 1, "page acks itself once open");
  ac.abort();
  await pump;
  await v.close();
});
