/**
 * The official channel for an app that embeds the engine and draws its own "the agent asks
 * you" card and give-back button. These tests pin the shapes the document promises (a field may be added later, the ones
 * listed never change meaning or go away), and run a whole hand-off → give-back → stop through the host API alone with
 * the product's own display off. FakeChrome, no real Chrome.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { HOSTAPI_ERROR, HOSTAPI_METHODS } from "@wwt/protocol";

import { setupHostApi, tick } from "./hostapi-helpers.mjs";

/** What the embedding guide lists (every key a `bar.poll` answer may carry). */
const POLL_KEYS = ["seq", "spaces", "messages", "agent", "display"];
/** Every key a `BarSpace` may carry; the first eight are always there. */
const SPACE_ALWAYS = ["id", "name", "createdBy", "ownership", "stateText", "profileId", "extension", "activity"];
const SPACE_MAYBE = ["label", "handOff", "window", "windows", "pid", "caller", "confirm", "popups", "waiting"];
/** The methods an embedding app uses. */
const CHANNEL_METHODS = ["bar.poll", "spaces.list", "spaces.subscribe", "ownership.takeOver", "ownership.giveBack", "control.ack", "task.stop", "window.show", "bar.confirm", "bar.popupsOff", "bar.focusWindow", "channel.post"];
const OWNERSHIP = ["agent", "agentDelegatedToUser", "user"];

function checkShape(answer) {
  for (const k of Object.keys(answer)) assert.ok(POLL_KEYS.includes(k), `bar.poll key ${k} is in the embedding guide`);
  assert.equal(typeof answer.seq, "number");
  assert.ok(Array.isArray(answer.spaces) && Array.isArray(answer.messages));
  assert.equal(typeof answer.agent.listening, "boolean");
  for (const s of answer.spaces) {
    for (const k of SPACE_ALWAYS) assert.ok(k in s, `BarSpace always has ${k}`);
    for (const k of Object.keys(s)) assert.ok(SPACE_ALWAYS.includes(k) || SPACE_MAYBE.includes(k), `BarSpace key ${k} is in the embedding guide`);
    assert.ok(OWNERSHIP.includes(s.ownership), s.ownership);
    assert.ok(s.createdBy === "agent" || s.createdBy === "user");
    assert.ok(s.extension === "connected" || s.extension === "missing");
    if (s.handOff) assert.equal(typeof s.handOff.message, "string");
  }
}

test("embed channel: every method the document names is a host API method", () => {
  for (const m of CHANNEL_METHODS) assert.ok(HOSTAPI_METHODS.includes(m), m);
});

test("embed channel: with the product's display on the answer has no display key (exactly as before)", async () => {
  const env = await setupHostApi();
  try {
    const a = await env.conn.ok("bar.poll", {});
    checkShape(a);
    assert.equal("display" in a, false);
  } finally {
    env.service.dispose();
    await env.host.dispose();
  }
});

test("embed channel: display off, hand-off → the app's card → give back → stop, through the host API only", async () => {
  const env = await setupHostApi({ service: { display: false } });
  try {
    await env.conn.ok("spaces.subscribe", {});
    const first = await env.conn.ok("bar.poll", {});
    checkShape(first);
    assert.equal(first.display, false, "the BrowserTwin app's bars stay away; this app draws its own");
    assert.equal(first.spaces.find((s) => s.id === env.space.id).ownership, "agent");

    // the agent asks the person: the long poll wakes with the card's words
    const waiting = env.conn.ok("bar.poll", { seq: first.seq, waitMs: 5000 });
    await env.sdk.handOffTaskSpace("휴대폰으로 받은 번호를 넣어 주세요");
    const asked = await waiting;
    checkShape(asked);
    const s1 = asked.spaces.find((s) => s.id === env.space.id);
    assert.equal(s1.ownership, "agentDelegatedToUser");
    assert.equal(s1.handOff.message, "휴대폰으로 받은 번호를 넣어 주세요");
    assert.equal(env.conn.notifications("control.changed").at(-1).params.source, "agent");

    // the person presses this app's "give back": control returns, the agent's wait ends (control.returned)
    const back = await env.conn.ok("ownership.giveBack", { spaceId: env.space.id, bar: true });
    assert.equal(back.ownership, "agent");
    await tick(5);
    const ret = env.conn.notifications("control.returned").at(-1).params;
    assert.equal(ret.spaceId, env.space.id);
    assert.equal(ret.by, "user");
    const after = await env.conn.ok("bar.poll", {});
    checkShape(after);
    const s2 = after.spaces.find((s) => s.id === env.space.id);
    assert.equal(s2.ownership, "agent");
    assert.equal(s2.handOff, undefined, "the card goes once the agent has control again");
    await env.conn.ok("control.ack", { spaceId: env.space.id });

    // take over and stop from this app
    assert.equal((await env.conn.ok("ownership.takeOver", { spaceId: env.space.id, bar: true })).ownership, "agentDelegatedToUser");
    await env.conn.ok("ownership.giveBack", { spaceId: env.space.id, bar: true });
    assert.equal((await env.conn.ok("task.stop", { spaceId: env.space.id })).ownership, "agentDelegatedToUser");

    // a bar-asks answer while that feature is off: a stable error code, nothing approved
    const c = await env.conn.call("bar.confirm", { spaceId: env.space.id, id: "x", answer: "approve" });
    assert.equal(c.error.code, HOSTAPI_ERROR.NOT_AVAILABLE);
    const bad = await env.conn.call("ownership.giveBack", { spaceId: 999_999 });
    assert.equal(bad.error.code, HOSTAPI_ERROR.SPACE_NOT_FOUND);
  } finally {
    env.service.dispose();
    await env.host.dispose();
  }
});
