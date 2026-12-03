import test from "node:test";
import assert from "node:assert/strict";

import { ACTIVE_MS, BarFeed } from "../dist/hostapi/bar-feed.js";

test("bar feed presence: an app polling is present; ACTIVE_MS without a poll and it is gone (listeners hear both)", async () => {
  let now = 1_000_000;
  const feed = new BarFeed({ registry: { list: () => [], get: () => undefined, spaceOfTarget: () => undefined }, browser: () => undefined, now: () => now });
  const heard = [];
  feed.onPresence((p) => heard.push(p));
  assert.equal(feed.present(), false);
  await feed.poll(undefined, 0);
  assert.equal(feed.present(), true);
  now += ACTIVE_MS + 1;
  assert.equal(feed.present(), false);
  await new Promise((r) => setTimeout(r, 400)); // the watch timer notices
  assert.deepEqual(heard, [true, false]);
  feed.dispose();
});

test("bar feed presence: a long poll still waiting keeps the app present past ACTIVE_MS (the page's bar must not come back)", async () => {
  let now = 1_000_000;
  const feed = new BarFeed({ registry: { list: () => [], get: () => undefined, spaceOfTarget: () => undefined }, browser: () => undefined, now: () => now });
  const heard = [];
  feed.onPresence((p) => heard.push(p));
  const first = await feed.poll(undefined, 0);
  // the app's long poll: same seq, waits for a change (the app uses 8 s, longer than ACTIVE_MS)
  const waiting = feed.poll(first.seq, 8000);
  now += ACTIVE_MS + 1;
  assert.equal(feed.present(), true, "a waiting poll counts as present");
  await new Promise((r) => setTimeout(r, 400)); // the watch timer runs and must not call it gone
  assert.deepEqual(heard, [true]);
  feed.dispose(); // ends the waiting poll
  await waiting;
  now += ACTIVE_MS + 1;
  assert.equal(feed.present(), false, "no poll waiting and none for ACTIVE_MS: gone");
});

test("bar feed windows: only windows with an agent tab; a window with only the person's tabs gets no bar", async () => {
  // agent tabs a1, a2; the person's own tab mine ("share my tabs"); which window each tab is in
  const where = { a1: 10, a2: 10, mine: 20 };
  const space = { id: 7, name: "t", createdBy: "agent", ownership: "agent", stateText: "", profileId: "p", targetIds: ["a1", "a2", "mine"], activeTargetId: "a1" };
  const bounds = (w) => ({ left: w * 10, top: 0, width: 800, height: 600, windowState: "normal" });
  const mux = { browserCall: async (_m, { targetId }) => ({ windowId: where[targetId], bounds: bounds(where[targetId]) }) };
  const feed = new BarFeed({
    registry: { list: () => [space], get: () => space, spaceOfTarget: () => undefined },
    browser: () => ({ mux }),
    isUserTab: (_s, t) => t === "mine",
  });
  const windowsOf = () => feed.snapshot().spaces[0].windows.map((w) => [w.windowId, w.tabs.map((t) => t.targetId)]);
  await feed.readWindows();
  // the person's tab dragged out into its own window (20): that window is theirs, no bar
  assert.deepEqual(windowsOf(), [[10, ["a1", "a2"]]]);
  // the agent's tabs all dragged into another window (30): the old window holds only the person's tab now, no bar
  where.a1 = 30;
  where.a2 = 30;
  where.mine = 10;
  await feed.readWindows();
  assert.deepEqual(windowsOf(), [[30, ["a1", "a2"]]]);
  assert.equal(feed.snapshot().spaces[0].window.windowId, 30);
  // the agent's active tab is the person's? (not possible, but) the agent tab stays the first agent tab
  space.activeTargetId = "mine";
  await feed.readWindows();
  assert.deepEqual(feed.snapshot().spaces[0].windows[0].tabs.find((t) => t.agent)?.targetId, "a1");
  // without "share my tabs" every tab is the space's, as before
  const plain = new BarFeed({ registry: { list: () => [space], get: () => space, spaceOfTarget: () => undefined }, browser: () => ({ mux }) });
  await plain.readWindows();
  assert.equal(plain.snapshot().spaces[0].windows.length, 2);
  feed.dispose();
  plain.dispose();
});

// When the agent reads what the person wrote, the bars' view changes (the message has readAt).
import { ChannelHub } from "../dist/channel/hub.js";

test("bar feed: the person's message shows as read once the agent took it", async () => {
  const channel = new ChannelHub(() => 5000);
  const feed = new BarFeed({ channel, registry: { list: () => [], get: () => undefined, spaceOfTarget: () => undefined }, browser: () => undefined });
  try {
    channel.post({ from: "user", to: "agent", origin: "user", body: "빨리 진행해", spaceId: 2 });
    const before = feed.snapshot();
    assert.equal(before.messages[0].readAt, undefined);
    channel.takeBarMessages([2]);
    const after = feed.snapshot();
    assert.ok(after.seq > before.seq, "a waiting bar poll wakes up");
    assert.equal(after.messages[0].readAt, 5000);
  } finally {
    feed.dispose();
  }
});

test("bar feed: says whether an agent is listening (btwin listen) and wakes the bars when that changes", async () => {
  const channel = new ChannelHub(() => 7000);
  const feed = new BarFeed({ channel, registry: { list: () => [], get: () => undefined, spaceOfTarget: () => undefined }, browser: () => undefined });
  try {
    const a = feed.snapshot();
    assert.deepEqual(a.agent, { listening: false });
    const w = channel.receive(["agent"], { timeoutMs: 30 });
    const b = feed.snapshot();
    assert.deepEqual(b.agent, { listening: true, since: 7000 });
    assert.ok(b.seq > a.seq);
    await w;
    const c = feed.snapshot();
    assert.deepEqual(c.agent, { listening: false });
    assert.ok(c.seq > b.seq);
  } finally {
    feed.dispose();
  }
});
