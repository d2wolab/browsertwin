import test from "node:test";
import assert from "node:assert/strict";

import { AgentSpaces, agentKeyFromTable, hashAgentId, lazyAgentKey, parsePs, parseWindows, readProcTable } from "../dist/runner/agent-key.js";
import { startTestDaemon } from "./runner-helpers.mjs";

const table = (rows) => new Map(rows.map(([pid, ppid, name, start = `t${pid}`]) => [pid, { ppid, start, name }]));

test("agent key: the nearest ancestor that is not a shell, by pid and start time only", () => {
  // claude (500) -> zsh (600, new per command) -> btwin
  const t = table([[500, 1, "/Applications/Some Agent.app/Contents/MacOS/agent"], [600, 500, "/bin/zsh"], [700, 600, "btwin"]]);
  assert.equal(agentKeyFromTable(700, t), "proc:500:t500");
  // the next command gets a new shell, same agent: same key
  t.set(601, { ppid: 500, start: "t601", name: "-zsh" });
  t.set(701, { ppid: 601, start: "t701", name: "node" });
  assert.equal(agentKeyFromTable(701, t), "proc:500:t500");
  // wrappers are skipped too; Windows names with .exe
  const w = table([[10, 4, "Code.exe"], [11, 10, "pwsh.exe"], [12, 11, "cmd.exe"], [13, 12, "btwin.exe"]]);
  assert.equal(agentKeyFromTable(13, w), "proc:10:t10");
  // a start time changes the key (pid reuse)
  assert.notEqual(agentKeyFromTable(13, w), agentKeyFromTable(13, table([[10, 4, "Code.exe", "other"], [11, 10, "pwsh.exe"], [12, 11, "cmd.exe"], [13, 12, "btwin.exe"]])));
  // no usable ancestor: no key
  assert.equal(agentKeyFromTable(9, table([[9, 1, "btwin"]])), undefined);
  assert.equal(agentKeyFromTable(9, table([[9, 8, "btwin"]])), undefined, "parent missing from the table");
  assert.equal(agentKeyFromTable(3, table([[1, 0, "launchd"], [2, 1, "zsh"], [3, 2, "btwin"]])), undefined, "only shells up to init");
});

test("agent key: ps and PowerShell listings", () => {
  const ps = parsePs("  500     1 Mon Nov 23 10:08:01 2026     /Applications/Some App.app/Contents/MacOS/app\n  600   500 Mon Nov 23 10:09:11 2026     /bin/zsh\nbad line\n");
  assert.deepEqual(ps.get(500), { ppid: 1, start: "Mon Nov 23 10:08:01 2026", name: "/Applications/Some App.app/Contents/MacOS/app" });
  assert.equal(ps.get(600).name, "/bin/zsh");
  assert.equal(ps.size, 2);
  const win = parseWindows("4\t0\t2026-11-23T10:00:00.0000000+09:00\tSystem\r\n10\t4\t2026-11-23T10:01:00.0000000+09:00\tCode.exe\r\nx\ty\r\n");
  assert.equal(win.get(10).name, "Code.exe");
  assert.equal(win.size, 2);
});

test("agent key: precedence, lazy read, and failure means no key", async () => {
  let reads = 0;
  const read = async () => (reads++, table([[500, 1, "agent"], [600, 500, "zsh"], [700, 600, "btwin"]]));
  assert.equal(await lazyAgentKey({ agentId: "abc", session: "s1", pid: 700 }, read)(), "id:abc");
  assert.equal(await lazyAgentKey({ session: "s1", pid: 700 }, read)(), "session:s1");
  assert.equal(reads, 0, "no process lookup when an id or session decides");
  const key = lazyAgentKey({ pid: 700 }, read);
  assert.equal(reads, 0, "nothing is read until asked");
  assert.equal(await key(), "proc:500:t500");
  assert.equal(await key(), "proc:500:t500");
  assert.equal(reads, 1, "read once per run");
  assert.equal(await lazyAgentKey({ pid: 700 }, async () => undefined)(), undefined);
  assert.equal(await lazyAgentKey({ pid: 700 }, async () => Promise.reject(new Error("no ps")))(), undefined);
  assert.equal(await lazyAgentKey({})(), undefined);
  assert.match(hashAgentId("my agent"), /^[0-9a-f]{16}$/);
  assert.notEqual(hashAgentId("a"), hashAgentId("b"));
});

test("agent key: this machine's process table has this process and its parent", { skip: process.platform === "win32" }, async () => {
  const t = await readProcTable();
  assert.ok(t, "ps works here");
  assert.equal(t.get(process.pid)?.ppid, process.ppid);
});

test("agent spaces: recorded only with a key, listed by key", () => {
  const r = new AgentSpaces();
  r.record(1, "a", "k1");
  r.record(2, "b", undefined);
  r.record(3, "c", "k2");
  assert.deepEqual(r.mine("k1"), [{ id: 1, name: "a" }]);
  assert.deepEqual(r.mine(undefined), []);
  assert.deepEqual(r.mine("k3"), []);
});

/** `btwin nodejs -e` as agent `id` (BTWIN_AGENT_ID). */
const as = (t, id, code) => t.cli(["nodejs", "-e", code], { env: id ? { BTWIN_AGENT_ID: id } : {} });

test("taskSpace(name): another agent's space of that name is not reopened; a new one is, with a notice", async () => {
  const t = await startTestDaemon();
  try {
    const a1 = await as(t, "agent-a", 'console.log((await taskSpace("goal")).spaceId)');
    assert.equal(a1.stdout, "1\n");
    const a2 = await as(t, "agent-a", 'console.log((await taskSpace("goal")).spaceId)');
    assert.equal(a2.stdout, "1\n", "the same agent reopens its space by name, as before");
    assert.equal(a2.stderr, "");
    const b = await as(t, "agent-b", 'const t2 = await taskSpace("goal"); console.log(t2.spaceId, t2.name)');
    assert.equal(b.code, 0);
    assert.equal(b.stdout, "2 goal (2)\n");
    assert.match(b.stderr, /btwin: a task space named "goal" \(id 1\) belongs to another agent or shell, so this opened a new task space "goal \(2\)" \(id 2\)/);
    assert.match(b.stderr, /open it by id: taskSpace\(1\)/);
    const b2 = await as(t, "agent-b", 'console.log((await taskSpace("goal")).spaceId)');
    assert.equal(b2.stdout, "3\n", "a third name for a second miss (goal (3)), never space 1");
    const c = await as(t, "agent-c", 'console.log((await taskSpace("goal")).name)');
    assert.equal(c.stdout, "goal (4)\n");
    const byId = await as(t, "agent-b", 'console.log((await taskSpace(1)).spaceId)');
    assert.equal(byId.stdout, "1\n", "opening by id is unchanged");
    assert.equal(byId.stderr, "");
    const own2 = await as(t, "agent-b", 'console.log((await taskSpace("goal (2)")).spaceId)');
    assert.equal(own2.stdout, "2\n", "its own renamed space reopens by that name");
  } finally {
    await t.close();
  }
});

test("taskSpace(name): a space with the user is not picked up by name", async () => {
  const t = await startTestDaemon();
  try {
    await as(t, "agent-a", 'const s = await taskSpace("sign in"); await s.handOff();');
    const own = await as(t, "agent-a", 'await taskSpace("sign in")');
    assert.equal(own.code, 1);
    assert.match(own.stderr, /task space "sign in" \(id 1\) is yours but the user has control of it/);
    assert.match(own.stderr, /takeOverTaskSpace\(1\)/);
    const listed = await as(t, "agent-a", 'console.log((await listTaskSpaces()).length)');
    assert.equal(listed.stdout, "1\n", "no second space for the same goal");
    const other = await as(t, "agent-b", 'console.log((await taskSpace("sign in")).name)');
    assert.equal(other.stdout, "sign in (2)\n", "another agent gets its own space");
  } finally {
    await t.close();
  }
});

test("taskSpace(name): without a key (process table unreadable), a name never reopens", async () => {
  const t = await startTestDaemon({ options: { runner: { readProcTable: async () => undefined } } });
  try {
    assert.equal((await as(t, undefined, 'console.log((await taskSpace("goal")).spaceId)')).stdout, "1\n");
    const again = await as(t, undefined, 'console.log((await taskSpace("goal")).spaceId)');
    assert.equal(again.stdout, "2\n");
    assert.match(again.stderr, /belongs to another agent or shell/);
    assert.equal((await as(t, undefined, 'console.log((await taskSpace(1)).spaceId)')).stdout, "1\n", "by id still works");
  } finally {
    await t.close();
  }
});

test("taskSpace(name): with no agent id, one caller process keeps one key (same shell, same name reopens)", async () => {
  const t = await startTestDaemon();
  try {
    assert.equal((await as(t, undefined, 'console.log((await taskSpace("goal")).spaceId)')).stdout, "1\n");
    const again = await as(t, undefined, 'console.log((await taskSpace("goal")).spaceId)');
    assert.equal(again.stdout, "1\n");
    assert.equal(again.stderr, "");
  } finally {
    await t.close();
  }
});

test("agent spaces: a record that waits for its key holds back settled(), then is listed", async () => {
  const r = new AgentSpaces();
  let give;
  r.recordLater(1, "a", new Promise((res) => (give = res)));
  r.recordLater(2, "b", Promise.reject(new Error("no table")));
  let done = false;
  const settled = r.settled().then(() => (done = true));
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(done, false, "still waiting for the first key");
  assert.deepEqual(r.mine("k1"), []);
  give("k1");
  await settled;
  assert.deepEqual(r.mine("k1"), [{ id: 1, name: "a" }], "a failed key read records nothing and does not block");
  await r.settled();
});

test("taskSpace(new name) answers before the caller is looked up; the same name opened meanwhile from another process waits and reopens it", async () => {
  // The first process-table read (the run that makes the space) hangs until the test lets it go; later reads are quick.
  let release;
  const gate = new Promise((res) => (release = res));
  let reads = 0;
  const t = await startTestDaemon({ options: { runner: { readProcTable: async () => (++reads === 1 ? (await gate, readProcTable()) : readProcTable()) } } });
  try {
    const made = await as(t, undefined, 'console.log((await taskSpace("goal")).spaceId)');
    assert.equal(made.stdout, "1\n", "the space is made and the run ends while its caller is still unknown");
    let second;
    const opening = as(t, undefined, 'const s = await taskSpace("goal"); console.log(s.spaceId, s.name)').then((r) => (second = r));
    await new Promise((res) => setTimeout(res, 1500));
    assert.equal(second, undefined, "the name question waits for the pending owner record");
    release();
    await opening;
    assert.equal(second.stdout, "1 goal\n", "no second space named goal (2)");
    assert.equal(second.stderr, "");
  } finally {
    release();
    await t.close();
  }
});

test("agent key: Windows gets a longer process-table limit than ps (a PowerShell read took 0.5-2 s idle; 3 s lost every key under load)", async () => {
  const { procTableTimeoutMs } = await import("../dist/runner/agent-key.js");
  assert.equal(procTableTimeoutMs("darwin"), 3000);
  assert.equal(procTableTimeoutMs("linux"), 3000);
  assert.ok(procTableTimeoutMs("win32") >= 10_000);
});
test("agent key: Windows rows without a start time are kept, a keyless table is read once more", async () => {
  // the fresh cmd.exe wrapper of a CLI call can be listed without a creation time; the walk must still pass through it
  const t = parseWindows("900\t0\t2026-11-23T10:00:00.0000000+09:00\tnode.exe\r\n910\t900\t\tcmd.exe\r\n920\t910\t2026-11-23T10:00:05.0000000+09:00\tnode.exe\r\n");
  assert.equal(t.get(910).start, "");
  assert.equal(agentKeyFromTable(920, t), "proc:900:2026-11-23T10:00:00.0000000+09:00");
  // a non-shell ancestor without a start time is no key
  assert.equal(agentKeyFromTable(920, parseWindows("900\t0\t\tnode.exe\r\n910\t900\tx\tcmd.exe\r\n920\t910\tx\tnode.exe\r\n")), undefined);
  // first read: the CLI is not listed yet; second read: it is
  let reads = 0;
  const key = lazyAgentKey({ pid: 920 }, async () => (++reads === 1 ? parseWindows("900\t0\tt0\tnode.exe\r\n") : t));
  assert.equal(await key(), "proc:900:2026-11-23T10:00:00.0000000+09:00");
  assert.equal(reads, 2);
  assert.equal(await key(), "proc:900:2026-11-23T10:00:00.0000000+09:00");
  assert.equal(reads, 2, "the key is remembered");
  // still nothing after the second read: no key, and no third read
  reads = 0;
  assert.equal(await lazyAgentKey({ pid: 5 }, async () => (reads++, parseWindows("900\t0\tt0\tnode.exe\r\n")))(), undefined);
  assert.equal(reads, 2);
});