// User tabs in agent windows + tab groups (WWT_USER_TABS / WWT_TAB_GROUPS).
import test from "node:test";
import assert from "node:assert/strict";

import { TITLE_WIDTH_MAX, UserTabs, attachTabGroups, createUserTabBoundary, tabGroupTitle, tabGroupsFromEnv, titleWidth, userTabsFromEnv } from "../dist/usertabs/index.js";
import { UI_LANGS } from "@wwt/protocol";
import { readDaemonConfig } from "../dist/compose/config.js";

function registry(spaces) {
  const listeners = new Map();
  return {
    spaces,
    get: (id) => spaces.find((s) => s.id === id),
    list: () => spaces,
    events: {
      on: (k, l) => {
        if (!listeners.has(k)) listeners.set(k, new Set());
        listeners.get(k).add(l);
        return () => listeners.get(k).delete(l);
      },
    },
    emit: (k, p) => [...(listeners.get(k) ?? [])].forEach((l) => l(p)),
  };
}

test("tab actions: opening a tab, using it, and looking at an agent tab do not take over an agent Space", () => {
  const S = { id: 1, ownership: "agent", targetIds: ["A1", "U1"] };
  const reg = registry([S]);
  const ut = new UserTabs(reg);
  const changes = [];
  ut.onChange((id) => changes.push(id));
  const agentOwn = new Set(["A2"]);
  const f = ut.wrapTabAction(() => true /* the host's time window says "agent just acted" */, (t) => agentOwn.has(t));
  assert.equal(f(1, "A2", "created"), true, "agent's own tab action");
  assert.equal(ut.isUserTab(1, "A2"), false, "agent-created tab is not a user tab");
  assert.equal(f(1, "U0", "created"), true);
  assert.equal(ut.isUserTab(1, "U0"), true, "the time window does not claim a tab the daemon did not create");
  assert.equal(f(1, "U1", "created"), true, "person opens a tab → no take-over");
  assert.equal(ut.isUserTab(1, "U1"), true);
  assert.deepEqual(changes, [1, 1]);
  const g = ut.wrapTabAction(() => false, (t) => agentOwn.has(t));
  assert.equal(g(1, "U1", "navigated-typed"), true, "typing an address in their own tab");
  assert.equal(g(1, "U1", "removed"), true, "closing their own tab");
  assert.equal(g(1, "A1", "activated"), true, "switching to look at the agent tab");
  assert.equal(g(1, "A1", "removed"), false, "closing the agent's tab takes over");
  assert.equal(g(1, "A1", "navigated-typed"), false, "address bar in the agent's tab takes over");
  assert.equal(g(1, "A1", "back-forward"), false);
  S.ownership = "agentDelegatedToUser";
  assert.equal(g(1, "U2", "created"), false, "not an agent Space: unchanged behaviour");
  assert.equal(ut.isUserTab(1, "U2"), false);
});

test("input and hiding: only user tabs of agent Spaces", () => {
  const S = { id: 1, ownership: "agent", targetIds: ["A1", "U1"] };
  const ut = new UserTabs(registry([S]));
  ut.add(1, "U1");
  assert.equal(ut.ignoreUserInput({ spaceId: 1, targetId: "U1", kind: "key" }), true);
  assert.equal(ut.ignoreUserInput({ spaceId: 1, targetId: "A1", kind: "key" }), false, "input on the agent tab counts");
  assert.equal(ut.hiddenTab(1, "U1"), true);
  assert.equal(ut.hiddenTab(1, "A1"), false);
  S.ownership = "agentDelegatedToUser";
  assert.equal(ut.ignoreUserInput({ spaceId: 1, targetId: "U1", kind: "key" }), false);
});

test("popups of a user tab are user tabs; closed tabs and Spaces are pruned", async () => {
  const S = { id: 1, ownership: "agent", targetIds: ["A1", "U1", "P1", "P2"] };
  const reg = registry([S]);
  const ut = new UserTabs(reg);
  ut.add(1, "U1");
  ut.noteOpened("P1", "U1");
  ut.noteOpened("P2", "A1");
  ut.noteOpened("P3", undefined);
  assert.deepEqual(ut.of(1).sort(), ["P1", "U1"]);
  S.targetIds = ["A1", "P1"];
  ut.prune(1, 30);
  assert.deepEqual(ut.of(1).sort(), ["P1", "U1"], "a closed user tab is still theirs for a moment (late removed report)");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(ut.of(1), ["P1"]);
  reg.spaces.length = 0;
  ut.prune(1, 0);
  assert.deepEqual(ut.of(1), []);
});

test("tab groups: agent tabs grouped (grey), user tabs kept out, title follows control, ungrouped when done", async () => {
  const S = { id: 7, profileId: "p", name: "task-7", createdBy: "agent", ownership: "agent", windowId: 3, targetIds: ["A1", "A2", "U1"], stateText: "" };
  const reg = registry([S]);
  const ut = new UserTabs(reg);
  ut.add(7, "U1");
  const calls = [];
  let gid = 0;
  const bridge = {
    available: () => true,
    groupTabs: async (w, t, title, color, id) => (calls.push(["group", w, [...t], title, color, id]), id ?? ++gid),
    ungroupTabs: async (t) => (calls.push(["ungroup", [...t]]), t.length),
  };
  const names = new Map();
  const g = attachTabGroups({ registry: reg, bridge, userTabs: ut, lang: "ko", debounceMs: 5, nameOf: (s) => names.get(s.id) });
  await g.flush();
  assert.deepEqual(calls, [["ungroup", ["U1"]], ["group", 3, ["A1", "A2"], "task-7 · AI", "grey", undefined]]);
  calls.length = 0;
  // Status text is no longer in the title: nothing is sent for it, nor for an unchanged re-apply.
  S.stateText = "검색 결과 정리 중";
  reg.emit("stateChanged", { spaceId: 7 });
  reg.emit("tabsChanged", { spaceId: 7 });
  await new Promise((r) => setTimeout(r, 20));
  await g.flush();
  assert.deepEqual(calls, [], "unchanged group: no extension call");
  // A label / role arrives: refresh re-titles the same group.
  names.set(7, "쇼핑");
  g.refresh(7);
  await new Promise((r) => setTimeout(r, 20));
  await g.flush();
  assert.deepEqual(calls.at(-1), ["group", 3, ["A1", "A2"], "쇼핑 · AI", "grey", 1], "same group reused");
  S.ownership = "agentDelegatedToUser";
  reg.emit("control", { spaceId: 7 });
  await new Promise((r) => setTimeout(r, 20));
  await g.flush();
  assert.deepEqual(calls.at(-1).slice(3, 6), ["쇼핑 · 나", "grey", 1]);
  S.ownership = "agent";
  reg.emit("control", { spaceId: 7 });
  await new Promise((r) => setTimeout(r, 20));
  await g.flush();
  assert.deepEqual(calls.at(-1).slice(3, 5), ["쇼핑 · AI", "grey"], "back to the agent");
  S.ownership = "user";
  reg.emit("control", { spaceId: 7 });
  await new Promise((r) => setTimeout(r, 20));
  await g.flush();
  assert.deepEqual(calls.at(-1), ["ungroup", ["A1", "A2", "U1"]]);
  const n = calls.length;
  reg.emit("tabsChanged", { spaceId: 7 });
  await new Promise((r) => setTimeout(r, 20));
  await g.flush();
  assert.equal(calls.length, n, "done: ungrouped once");
  g.dispose();
});

test("titles and options", () => {
  // Name first, a short state word last, so Chrome's chip shows the name.
  assert.equal(tabGroupTitle({ ownership: "agent", name: "검색" }, "ko"), "검색 · AI");
  assert.equal(tabGroupTitle({ ownership: "agent", name: "search" }, "en"), "search · AI");
  assert.equal(tabGroupTitle({ ownership: "agent", name: "task" }, "ko", "쇼핑"), "쇼핑 · AI", "display name wins over the Space name");
  assert.equal(tabGroupTitle({ ownership: "agent", name: "x".repeat(40) }, "ko"), `${"x".repeat(12)}… · AI`);
  assert.equal(tabGroupTitle({ ownership: "agentDelegatedToUser", name: "가".repeat(20) }, "ko"), `${"가".repeat(6)}… · 나`, "wide letters count double");
  assert.equal(tabGroupTitle({ ownership: "agent", name: "" }, "ko"), "AI 작업 중");
  assert.equal(tabGroupTitle({ ownership: "agentDelegatedToUser", name: "검색" }, "ko"), "검색 · 나");
  assert.equal(tabGroupTitle({ ownership: "agentDelegatedToUser", name: "search" }, "en"), "search · You");
  assert.equal(tabGroupTitle({ ownership: "user", name: "검색" }, "ko"), "검색 · 나");
  assert.equal(titleWidth("AI 작업"), 7);
  for (const lang of UI_LANGS) {
    for (const ownership of ["agent", "agentDelegatedToUser"]) {
      for (const name of ["wwt-lite 시연 작업", "Comparison of flight prices", "주문 확인과 결제 단계 점검"]) {
        const t = tabGroupTitle({ ownership, name }, lang);
        assert.ok(titleWidth(t) <= TITLE_WIDTH_MAX, `${lang} ${ownership}: "${t}" fits the chip`);
        assert.ok(t.startsWith(name.slice(0, 2)), `${lang}: name first in "${t}"`);
      }
      assert.ok(titleWidth(tabGroupTitle({ ownership, name: "" }, lang)) <= TITLE_WIDTH_MAX, `${lang} bare title fits`);
    }
  }
  // User tabs are on by default; only WWT_USER_TABS=0 turns them off.
  assert.equal(userTabsFromEnv({}), true);
  assert.equal(userTabsFromEnv({ WWT_USER_TABS: "1" }), true);
  assert.equal(userTabsFromEnv({ WWT_USER_TABS: "0" }), false);
  // Tab groups default on; only WWT_TAB_GROUPS=0 turns them off.
  assert.equal(tabGroupsFromEnv({}), true);
  assert.equal(tabGroupsFromEnv({ WWT_TAB_GROUPS: "1" }), true);
  assert.equal(tabGroupsFromEnv({ WWT_TAB_GROUPS: "0" }), false);
  const unset = readDaemonConfig([], {});
  assert.equal(unset.userTabs, true, "on by default");
  assert.equal(readDaemonConfig([], { WWT_USER_TABS: "0" }).userTabs, undefined, "WWT_USER_TABS=0 turns it off");
  assert.equal(unset.tabGroups, true);
  assert.equal(readDaemonConfig([], { WWT_TAB_GROUPS: "0" }).tabGroups, false);
  const on = readDaemonConfig([], { WWT_USER_TABS: "1", WWT_TAB_GROUPS: "1" });
  assert.equal(on.userTabs, true);
  assert.equal(on.tabGroups, true);
});

test("SDK boundary: commands on or naming a user tab fail like another Space's tab", () => {
  const S = { id: 1, ownership: "agent", targetIds: ["A1", "U1"] };
  const ut = new UserTabs(registry([S]));
  ut.add(1, "U1");
  const b = createUserTabBoundary(ut, registry([S]));
  const NOT = { kind: "error", code: -32000, message: "Target not in selected task space" };
  const c = (method, targetId, params = {}, kind = "sdk") => ({ clientKind: kind, spaceId: 1, targetId, command: { method, params } });
  assert.deepEqual(b(c("Runtime.evaluate", "U1")), NOT);
  assert.equal(b(c("Runtime.evaluate", "A1")), undefined);
  assert.deepEqual(b(c("Target.activateTarget", undefined, { targetId: "U1" })), NOT);
  assert.deepEqual(b(c("Target.closeTarget", undefined, { targetId: "U1" })), NOT);
  assert.deepEqual(b(c("Target.attachToTarget", undefined, { targetId: "U1", flatten: true })), NOT);
  assert.equal(b(c("Target.activateTarget", undefined, { targetId: "A1" })), undefined);
  assert.equal(b(c("Runtime.evaluate", "U1", {}, "internal")), undefined, "daemon-internal clients pass");
  S.ownership = "agentDelegatedToUser";
  assert.equal(b(c("Runtime.evaluate", "U1")), undefined, "not an agent Space: unchanged");
});

test("user tabs: a tab reported while the daemon is creating one in the Space is the daemon's, not the person's", () => {
  const S = { id: 1, ownership: "agent", targetIds: [] };
  const ut = new UserTabs(registry([S]));
  let creating = true;
  const wrapped = ut.wrapTabAction(undefined, () => false, () => creating);
  assert.equal(wrapped(1, "NEW", "created"), true, "no take-over");
  assert.equal(ut.isUserTab(1, "NEW"), false, "reported before the daemon had the target id: still the agent's tab");
  creating = false;
  assert.equal(wrapped(1, "PERSON", "created"), true);
  assert.equal(ut.isUserTab(1, "PERSON"), true, "with no creation going on, a new tab is the person's");
  const known = ut.wrapTabAction(undefined, (t) => t === "KNOWN");
  assert.equal(known(1, "KNOWN", "created"), true);
  assert.equal(ut.isUserTab(1, "KNOWN"), false, "a tab the daemon created is never the person's");
});
