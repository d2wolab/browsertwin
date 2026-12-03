/**
 * spaces: Space/tab model, tab tracking, D-TAB paths, window layout, default-deny permissions.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="spaces"
 */
import test from "node:test";
import assert from "node:assert/strict";

import { cascadeBounds, desktopWindowPlan, insideArea, parseWorkArea, DEFAULT_DENIED_PERMISSIONS } from "../dist/spaces/index.js";
import { WORK_AREA, connect, makeHost, tick } from "./sdk-host-helpers.mjs";

test("spaces: a window the user opens becomes a user Space; claim turns it into an agent Space", async () => {
  const env = await makeHost();
  const created = [];
  env.host.store.events.on("created", (s) => created.push(s));
  const t = env.chrome.openWindow("https://example.test/a");
  await tick(20);
  await env.host.settle();
  const space = env.host.store.spaceOfTarget(t.targetId);
  assert.ok(space);
  assert.equal(space.createdBy, "user");
  assert.equal(space.ownership, "user");
  assert.equal(created.length, 1);
  const sdk = connect(env.host);
  const listed = (await sdk.listTaskSpaces()).taskSpaces.find((s) => s.id === space.id);
  assert.equal(listed.ownership, "user");
  assert.equal(listed.profileName, "Default");
  await env.host.dispose();
});

test("spaces: agent Space windows are not mistaken for user windows; ids start at 1 and increase", async () => {
  const env = await makeHost();
  const sdk = connect(env.host);
  const a = await sdk.createTaskSpace("a");
  const b = await sdk.createTaskSpace("b");
  await tick(20);
  await env.host.settle();
  assert.deepEqual([a.id, b.id], [1, 2]);
  const all = env.host.store.list();
  assert.equal(all.length, 2);
  assert.ok(all.every((s) => s.createdBy === "agent"));
  assert.ok(env.chrome.log.some((m) => m.method === "Target.createTarget" && m.params.newWindow === true && m.params.background === true), "background new window");
  await env.host.dispose();
});

test("spaces: tabs opened/closed/navigated by the page are tracked; last tab closed → Space closed", async () => {
  const env = await makeHost();
  const sdk = connect(env.host);
  const ref = await sdk.createTaskSpace("t");
  sdk.useTaskSpace(ref.id);
  const space = env.host.store.record(ref.id);
  const first = space.targetIds[0];
  const changed = [];
  env.host.store.events.on("tabsChanged", (e) => changed.push(e));
  const popup = env.chrome.openTab(space.windowId, "https://example.test/p", { openerId: first });
  await tick(20);
  await env.host.settle();
  assert.deepEqual((await sdk.listTabs()).tabs.map((t) => t.targetId), [first, popup.targetId]);
  env.chrome.navigate(popup.targetId, "https://example.test/q");
  await tick(20);
  assert.equal(env.host.store.tab(popup.targetId).url, "https://example.test/q");
  assert.ok(changed.length > 0);
  const closed = [];
  env.host.store.events.on("closed", (e) => closed.push(e.spaceId));
  env.chrome.closeTab(popup.targetId);
  env.chrome.closeTab(first);
  await tick(20);
  await env.host.settle();
  assert.deepEqual(closed, [ref.id]);
  assert.equal((await sdk.listTabs()).error_code, "BTWIN_TASK_SPACE_NOT_FOUND");
  await env.host.dispose();
});

test("spaces: a popup in a new window joins its opener's Space (moved with the extension)", async () => {
  const env = await makeHost();
  const sdk = connect(env.host);
  const ref = await sdk.createTaskSpace("p");
  const space = env.host.store.record(ref.id);
  const opener = space.targetIds[0];
  const popup = env.chrome.openTab(9999, "https://example.test/popup", { openerId: opener }); // new window with an opener
  await tick(30);
  await env.host.settle();
  const owner = env.host.store.spaceOfTarget(popup.targetId);
  assert.equal(owner?.id, ref.id);
  assert.equal(env.host.store.list().length, 1, "no user Space for the popup window");
  assert.equal(env.chrome.targets.get(popup.targetId).windowId, space.windowId, "moved into the Space window");
  await env.host.dispose();
});

test("spaces: createTab without extension uses isolated-world window.open in the Space window (D-TAB 2nd plan)", async () => {
  const env = await makeHost({ bridge: false });
  const sdk = connect(env.host);
  const a = await sdk.createTaskSpace("a");
  const b = await sdk.createTaskSpace("b"); // b's window is the "last" one
  sdk.useTaskSpace(a.id);
  const r = await sdk.createTab("https://example.test/new");
  const sa = env.host.store.record(a.id);
  assert.equal(env.chrome.targets.get(r.targetId).windowId, sa.windowId, "lands in Space a's window");
  assert.equal(sa.activeTargetId, r.targetId);
  const evals = env.chrome.log.filter((m) => m.method === "Runtime.evaluate" && String(m.params.expression).includes("window.open"));
  assert.equal(evals.length, 1);
  assert.equal(evals[0].params.userGesture, true);
  assert.ok(typeof evals[0].params.contextId === "number", "isolated world, not the main world");
  void b;
  await env.host.dispose();
});

test("spaces: createTab falls back to a background window for URLs window.open cannot open (D-TAB 3rd plan)", async () => {
  const env = await makeHost({ bridge: false });
  const sdk = connect(env.host);
  const a = await sdk.createTaskSpace("a");
  sdk.useTaskSpace(a.id);
  const r = await sdk.createTab("chrome://version/");
  const sa = env.host.store.record(a.id);
  assert.equal(env.host.store.spaceOfTarget(r.targetId).id, a.id);
  assert.ok(sa.extraWindowIds.includes(env.chrome.targets.get(r.targetId).windowId));
  assert.equal((await sdk.listTabs()).tabs.length, 2);
  await env.host.dispose();
});

test("spaces: window cascade stays inside the work area", () => {
  const areas = [WORK_AREA, { left: 0, top: 0, width: 1366, height: 728 }, { left: -1920, top: 0, width: 1920, height: 1040 }, { left: 0, top: 25, width: 1440, height: 875 }];
  for (const area of areas) {
    for (let i = 0; i < 20; i++) {
      const r = cascadeBounds(area, i, { width: 1280, height: 900 });
      assert.ok(insideArea(r, area), `${JSON.stringify(area)} #${i} → ${JSON.stringify(r)}`);
    }
  }
  const a = cascadeBounds(WORK_AREA, 0, { width: 1000, height: 700 });
  const b = cascadeBounds(WORK_AREA, 1, { width: 1000, height: 700 });
  assert.ok(b.left > a.left && b.top > a.top, "cascaded");
  assert.equal(parseWorkArea({ left: 0, top: 0, width: 10, height: 10 }), undefined);
  assert.equal(parseWorkArea("x"), undefined);
});

test("spaces: first window is moved into the cascade; later windows are created at their slot", async () => {
  const env = await makeHost();
  const sdk = connect(env.host);
  await sdk.createTaskSpace("w1");
  assert.equal(env.chrome.windowBounds.length, 1);
  assert.ok(insideArea(env.chrome.windowBounds[0].bounds, WORK_AREA));
  await sdk.createTaskSpace("w2");
  const create = env.chrome.log.filter((m) => m.method === "Target.createTarget" && m.params.newWindow).pop();
  assert.ok(typeof create.params.left === "number" && insideArea(create.params, WORK_AREA));
  assert.ok(!env.chrome.log.some((m) => m.method === "Browser.setWindowBounds" && m.params.bounds?.windowState === "minimized"));
  await env.host.dispose();
});

test("spaces: permissions are left at Chrome's defaults — no setPermission/grantPermissions", async () => {
  const env = await makeHost();
  const sdk = connect(env.host);
  const ref = await sdk.createTaskSpace("x");
  sdk.useTaskSpace(ref.id);
  await sdk.createTab("https://example.test/");
  assert.equal(env.host.permissionReport("default"), undefined);
  const touched = env.chrome.log.filter((m) => /^Browser\.(setPermission|grantPermissions|resetPermissions)$/.test(m.method));
  assert.deepEqual(touched, [], "default path must not touch permissions");
  await env.host.dispose();
});

test("spaces: opt-in default-deny denies prompt-type permissions once per profile", async () => {
  const env = await makeHost({ host: { defaultDenyPermissions: true } });
  const report = await env.host.permissionReport("default");
  assert.equal(report.failed.length, 0);
  assert.equal(env.chrome.permissionCalls.length, DEFAULT_DENIED_PERMISSIONS.length);
  assert.ok(env.chrome.permissionCalls.every((p) => p.setting === "denied" && !p.origin));
  const names = env.chrome.permissionCalls.map((p) => p.permission.name);
  for (const n of ["notifications", "geolocation", "camera", "microphone", "clipboard-read"]) assert.ok(names.includes(n), n);
  assert.ok(!names.includes("clipboard-write") && !names.includes("background-sync"));
  const sdk = connect(env.host);
  await sdk.createTaskSpace("x");
  await sdk.createTaskSpace("y");
  assert.equal(env.chrome.permissionCalls.length, DEFAULT_DENIED_PERMISSIONS.length, "not repeated");
  await env.host.dispose();
});

test("spaces: profiles, unknown profile, browser unavailable, getBrowserVersion", async () => {
  const env = await makeHost({ profiles: [{ id: "default", name: "Default", isDefault: true }, { id: "work", name: "Work", isDefault: false }] });
  const sdk = connect(env.host);
  assert.deepEqual((await sdk.listProfiles()).profiles.map((p) => p.id), ["default", "work"]);
  assert.deepEqual(await sdk.createTaskSpace("x", "nope"), { error: "Profile not found", error_code: "BTWIN_PROFILE_NOT_FOUND" });
  assert.deepEqual(await sdk.createTaskSpace("x", "work"), { error: "No active browser", error_code: "BTWIN_BROWSER_UNAVAILABLE" });
  assert.equal(typeof (await sdk.createTaskSpace("x", "")).id, "number");
  assert.equal(typeof (await sdk.createTaskSpace("x", "default")).id, "number");
  assert.deepEqual(await sdk.getBrowserVersion(), { currentVersion: "0.1.0-test", updateAvailable: false });
  await env.host.dispose();
});

test("spaces: SpaceRegistry returns copies and recentTabTitles newest first", async () => {
  const env = await makeHost();
  const sdk = connect(env.host);
  const ref = await sdk.createTaskSpace("r");
  sdk.useTaskSpace(ref.id);
  await sdk.createTab("https://example.test/one");
  await tick(5);
  await sdk.createTab("https://example.test/two");
  const s = env.host.store.get(ref.id);
  s.targetIds.push("bogus");
  assert.equal(env.host.store.get(ref.id).targetIds.length, 3);
  const listed = (await sdk.listTaskSpaces()).taskSpaces.find((x) => x.id === ref.id);
  assert.equal(listed.recentTabTitles[0], "https://example.test/two");
  await env.host.dispose();
});

test("spaces: a just-opened popup reports the URL it is loading (extension pendingUrl) — E2E popup waiter", async () => {
  const env = await makeHost();
  const sdk = connect(env.host);
  const ref = await sdk.createTaskSpace("pending");
  sdk.useTaskSpace(ref.id);
  const space = env.host.store.record(ref.id);
  const origQuery = env.bridge.queryTabs.bind(env.bridge);
  env.bridge.queryTabs = async (windowId) =>
    (await origQuery(windowId)).map((t) => (t.url ? t : { ...t, url: "http://127.0.0.1:1/secondary?popup-waiter=wrong-page" }));
  const popup = env.chrome.openTab(space.windowId, "", { openerId: space.targetIds[0], active: false });
  await tick(20);
  const tabs = (await sdk.listTabs()).tabs;
  assert.equal(tabs.find((t) => t.targetId === popup.targetId).url, "http://127.0.0.1:1/secondary?popup-waiter=wrong-page");
  await env.host.dispose();
});

test("spaces: without the extension listTabs waits briefly (once per tab) for a new popup's first URL", async () => {
  const env = await makeHost({ bridge: false });
  const sdk = connect(env.host);
  const ref = await sdk.createTaskSpace("pending2");
  sdk.useTaskSpace(ref.id);
  const space = env.host.store.record(ref.id);
  const popup = env.chrome.openTab(space.windowId, "", { openerId: space.targetIds[0], active: false });
  await tick(20);
  setTimeout(() => {
    env.chrome.targets.get(popup.targetId).url = "http://127.0.0.1:1/committed";
  }, 200);
  const t0 = Date.now();
  const tabs = (await sdk.listTabs()).tabs;
  assert.equal(tabs.find((t) => t.targetId === popup.targetId).url, "http://127.0.0.1:1/committed");
  assert.ok(Date.now() - t0 < 750, "returned as soon as the URL appeared");
  // a tab that never gets a URL costs one bounded wait, not one per call
  const blank = env.chrome.openTab(space.windowId, "", { openerId: space.targetIds[0], active: false });
  await tick(20);
  const t1 = Date.now();
  await sdk.listTabs();
  const first = Date.now() - t1;
  const t2 = Date.now();
  await sdk.listTabs();
  assert.ok(first >= 600 && Date.now() - t2 < 300, `first ${first} ms, second ${Date.now() - t2} ms`);
  void blank;
  await env.host.dispose();
});

test("spaces: listTabs / listTaskSpaces do not wait on another window's slow classify", async () => {
  const env = await makeHost();
  const sdk = connect(env.host);
  const ref = await sdk.createTaskSpace("own");
  sdk.useTaskSpace(ref.id);
  // Hold getWindowForTarget so classify of an unrelated user window never finishes.
  env.chrome.handle("Browser.getWindowForTarget", () => "hold");
  env.chrome.openWindow("https://example.test/other");
  await tick(20); // let targetCreated enqueue (and block on getWindowForTarget)
  const t0 = Date.now();
  const tabs = (await sdk.listTabs()).tabs;
  const listed = await sdk.listTaskSpaces();
  const ms = Date.now() - t0;
  assert.equal(tabs.length, 1);
  assert.ok(listed.taskSpaces.some((s) => s.id === ref.id));
  assert.ok(ms < 250, `listTabs/listTaskSpaces must not wait for the other window's classify (took ${ms}ms)`);
  await env.host.dispose();
});

test("spaces: waitForFreshUrls picks up extension pendingUrl mid-wait", async () => {
  // First listTabs sees a blank popup; pendingUrl appears only on a later queryTabs.
  // Polling refreshOrder during the wait must surface it without waiting for CDP commit.
  const env = await makeHost();
  const sdk = connect(env.host);
  const ref = await sdk.createTaskSpace("pending-mid");
  sdk.useTaskSpace(ref.id);
  const space = env.host.store.record(ref.id);
  const origQuery = env.bridge.queryTabs.bind(env.bridge);
  let queries = 0;
  env.bridge.queryTabs = async (windowId) => {
    queries += 1;
    const tabs = await origQuery(windowId);
    if (queries < 3) return tabs; // still blank
    return tabs.map((t) => (t.url ? t : { ...t, url: "http://127.0.0.1:1/secondary?popup-waiter=pending-mid" }));
  };
  // Hide CDP URL so only the extension path can fill it during the wait loop.
  const popup = env.chrome.openTab(space.windowId, "", { openerId: space.targetIds[0], active: false });
  await tick(20);
  const t0 = Date.now();
  const tabs = (await sdk.listTabs()).tabs;
  const elapsed = Date.now() - t0;
  assert.equal(tabs.find((t) => t.targetId === popup.targetId).url, "http://127.0.0.1:1/secondary?popup-waiter=pending-mid");
  assert.ok(elapsed < 500, `pendingUrl mid-wait should resolve early, took ${elapsed} ms`);
  assert.ok(queries >= 3, `expected refreshOrder during wait, got ${queries} queries`);
  await env.host.dispose();
});

test("spaces: SpaceStore.create keeps a requested id; taken or invalid ids throw and create nothing", async () => {
  const { SpaceStore, SpaceIdError, isValidSpaceId } = await import("../dist/spaces/index.js");
  const store = new SpaceStore();
  const created = [];
  store.events.on("created", (s) => created.push(s.id));
  const init = (windowId, id) => ({ name: `w${windowId}`, createdBy: "agent", profileId: "default", browserKey: "default", windowId, ...(id === undefined ? {} : { id }) });
  assert.equal(store.create(init(1)).id, 1);
  assert.equal(store.create(init(2, 7)).id, 7, "requested id kept");
  assert.equal(store.create(init(3)).id, 8, "automatic ids continue above a requested one");
  assert.equal(store.create(init(4, 3)).id, 3, "a free id below the counter can be requested");
  assert.equal(store.create(init(5)).id, 9);

  assert.throws(() => store.create(init(6, 7)), (e) => e instanceof SpaceIdError && e.code === "in-use" && e.id === 7);
  for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "2", null]) {
    assert.throws(() => store.create(init(6, bad)), (e) => e instanceof SpaceIdError && e.code === "invalid", String(bad));
    assert.equal(isValidSpaceId(bad), false);
  }
  assert.equal(store.byWindow("default", 6), undefined, "a failed create records no window");
  assert.deepEqual(created, [1, 7, 8, 3, 9], "a failed create emits nothing");
  assert.equal(store.canUseId(7), false);
  assert.equal(store.canUseId(4), true);

  store.reserveIds([20, 15, -3]);
  assert.equal(store.create(init(10)).id, 21, "automatic ids stay above reserved ones");
  store.remove(21);
  assert.equal(store.create(init(11)).id, 22, "ids are not reused within a run");
});

test("spaces: createTaskSpaceWithId gives the requested id, falls back to a new one when it is taken, rejects invalid ids before making a window", async () => {
  const env = await makeHost();
  const sdk = connect(env.host, "c");
  const a = await sdk.createTaskSpace("a");
  assert.equal(a.id, 1);
  env.host.openClient("c", { cdpMessage() {}, cdpSendError() {} }, { pid: process.pid });
  const kept = await env.host.createTaskSpaceWithId("c", "restored", undefined, 5);
  assert.equal(kept.id, 5);
  const taken = await env.host.createTaskSpaceWithId("c", "again", undefined, 5);
  assert.equal(taken.id, 6, "taken id → next automatic id");
  const windowsBefore = env.chrome.log.filter((m) => m.method === "Target.createTarget").length;
  for (const bad of [0, -2, 2.5, "3"]) {
    const r = await env.host.createTaskSpaceWithId("c", "bad", undefined, bad);
    assert.equal(r.error_code, "BTWIN_INVALID_ARGUMENT", String(bad));
  }
  assert.equal(env.chrome.log.filter((m) => m.method === "Target.createTarget").length, windowsBefore, "no window for an invalid id");
  assert.equal("createTaskSpaceWithId" in (await import("@wwt/protocol")).SDK_ARG_SPECS, false, "not reachable as an SDK method");
  await env.host.dispose();
});

test("spaces: default window size gives the desktop layout (>=1366 wide where the screen allows) and fits every work area", () => {
  const cases = [
    { area: { left: 0, top: 0, width: 1920, height: 1040 }, minW: 1366 }, // Windows 1080p at 100 %
    { area: { left: 0, top: 25, width: 1728, height: 1080 }, minW: 1366 }, // Mac laptop (CSS px)
    { area: { left: 0, top: 0, width: 2560, height: 1415 }, minW: 1440 }, // external 1440p
    { area: { left: -1920, top: 0, width: 1920, height: 1040 }, minW: 1366 }, // secondary-left monitor
    { area: { left: 0, top: 0, width: 1280, height: 672 }, minW: 0 }, // 1080p at 150 % (CSS px): as wide as it can be
    { area: { left: 0, top: 0, width: 1024, height: 680 }, minW: 0 },
  ];
  for (const { area, minW } of cases) {
    const plan = desktopWindowPlan(area);
    assert.ok(plan.size.width >= minW && plan.size.width <= 1440, `${JSON.stringify(area)} → ${JSON.stringify(plan)}`);
    assert.ok(plan.size.height >= area.height * 0.85 - 40 && plan.size.height <= area.height, JSON.stringify(plan));
    for (let i = 0; i < 20; i++) {
      const r = cascadeBounds(area, i, plan.size, { size: plan.size, slots: plan.slots });
      assert.ok(insideArea(r, area), `${JSON.stringify(area)} #${i} → ${JSON.stringify(r)}`);
      assert.equal(r.width, plan.size.width, "the width is not shrunk by the cascade");
    }
  }
  assert.deepEqual(desktopWindowPlan(cases[0].area).size, { width: 1440, height: 915 });
  assert.ok(desktopWindowPlan(cases[4].area).size.width >= 1248);
});

test("spaces: the first window gets the desktop width (not Chrome's ~930 px default), and is not resized again", async () => {
  const env = await makeHost();
  const sdk = connect(env.host);
  await sdk.createTaskSpace("w1");
  const first = env.chrome.windowBounds[0].bounds;
  assert.ok(first.width >= 1366, `first window ${JSON.stringify(first)}`);
  assert.ok(insideArea(first, WORK_AREA));
  await sdk.createTaskSpace("w2");
  const create = env.chrome.log.filter((m) => m.method === "Target.createTarget" && m.params.newWindow).pop();
  assert.ok(create.params.width >= 1366, JSON.stringify(create.params));
  // The user's own resize of w1 is kept: nothing sets the first window's bounds again.
  assert.equal(env.chrome.windowBounds.length, 1);
  await env.host.dispose();
});
