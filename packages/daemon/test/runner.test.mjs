import test from "node:test";
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { FrameDecoder, IPC_PROTO, encodeJsonFrame, socketPath, tokenFile, guideFile, currentPlatform } from "@wwt/protocol";

import { FakeSdkHost } from "@wwt/protocol/testing";
import { startTestDaemon, repoRoot } from "./runner-helpers.mjs";


test("runner: stdin script sees the SDK runtime (nodejs with no arguments)", async () => {
  const t = await startTestDaemon();
  try {
    const r = await t.cli(["nodejs"], { stdin: "console.log(typeof btwinRuntime)" });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "object\n");
    assert.equal(r.stderr, "");
  } finally {
    await t.close();
  }
});

test("runner: -e, positional source, empty stdin, usage errors", async () => {
  const t = await startTestDaemon();
  try {
    assert.equal((await t.cli(["nodejs", "-e", "console.log(1+1)"])).stdout, "2\n");
    assert.equal((await t.cli(["nodejs", "console.log('pos')"])).stdout, "pos\n");
    const empty = await t.cli(["nodejs"], { stdin: "" });
    assert.deepEqual([empty.code, empty.stdout, empty.stderr], [0, "", ""]);
    const bad = await t.cli(["nodejs", "--session", "BAD", "-e", "1"]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /invalid --session value "BAD"/);
    const to = await t.cli(["nodejs", "--timeout-ms", "10", "-e", "1"]);
    assert.equal(to.code, 2);
    assert.match(to.stderr, /--timeout-ms needs --session/);
    assert.equal((await t.cli(["frob"])).stderr, "Unknown command: frob\n");
    const tty = await t.cli(["nodejs"], { tty: true });
    assert.equal(tty.code, 2);
  } finally {
    await t.close();
  }
});

test("runner: syntax error shows line and column; thrown error exits 1 without internals", async () => {
  const t = await startTestDaemon();
  try {
    const syn = await t.cli(["nodejs"], { stdin: "const a = 1;\nlet x = ;\n" });
    assert.equal(syn.code, 1);
    assert.match(syn.stderr, /\[eval\]:2/);
    assert.match(syn.stderr, /line 2, column \d+/);
    assert.match(syn.stderr, /SyntaxError: Unexpected token/);
    const thrown = await t.cli(["nodejs"], { stdin: "\n\nthrow new Error('boom')" });
    assert.equal(thrown.code, 1);
    assert.match(thrown.stderr, /^Error: boom\n\s+at \[eval\]:3:7/);
    assert.doesNotMatch(thrown.stderr, /node:internal|worker-main|\.mjs/);
  } finally {
    await t.close();
  }
});

test("runner: process.exit code and tail line", async () => {
  const t = await startTestDaemon();
  try {
    const r = await t.cli(["nodejs", "-e", "console.log('x'); process.exit(3)"]);
    assert.equal(r.code, 3);
    assert.equal(r.stdout, "x\n");
    assert.match(r.stderr, /btwin: the script's Node\.js runtime exited with code 3\./);
  } finally {
    await t.close();
  }
});

test("runner: process.ppid is the daemon pid across ten runs", async () => {
  const t = await startTestDaemon();
  try {
    const seen = new Set();
    for (let i = 0; i < 10; i += 1) {
      const r = await t.cli(["nodejs", "-e", "console.log(process.ppid)"]);
      seen.add(r.stdout.trim());
    }
    assert.deepEqual([...seen], [String(process.pid)]);
  } finally {
    await t.close();
  }
});

test("runner: streaming prints while the script runs; buffered mode holds until the end", async () => {
  const t = await startTestDaemon();
  try {
    const script = "console.log('first'); await new Promise((r) => setTimeout(r, 500)); console.log('second');";
    const start = Date.now();
    const r = await t.cli(["nodejs", "-e", script]);
    assert.equal(r.stdout, "first\nsecond\n");
    const gap = r.outTimes[1] - r.outTimes[0];
    assert.ok(gap >= 350 && r.outTimes[0] - start < r.outTimes[1] - start, `second line came ${gap}ms after the first (the script waits 500ms between them)`);
    assert.equal(r.outChunks.length, 2);
  } finally {
    await t.close();
  }
  const b = await startTestDaemon({ options: { output: "buffered" } });
  try {
    const script = "console.log('first'); await new Promise((r) => setTimeout(r, 400)); console.log('second');";
    const r = await b.cli(["nodejs", "-e", script]);
    assert.equal(r.stdout, "first\nsecond\n");
    // Chunk count can vary under load (pipe splits); what matters is that nothing arrives before the end.
    assert.ok(r.outTimes.at(-1) - r.outTimes[0] < 300, "buffered mode flushes everything together at the end");
  } finally {
    await b.close();
  }
});

test("runner: update notice appears once in stream and in buffered mode", async () => {
  for (const output of ["stream", "buffered"]) {
    const t = await startTestDaemon({ options: { output } });
    t.host.getBrowserVersion = async () => ({ currentVersion: "1.2.3", updateAvailable: true });
    try {
      const r = await t.cli(["nodejs", "-e", "await new Promise((r) => setTimeout(r, 150)); console.log('done')"]);
      const notices = r.stdout.split("\n").filter((l) => l.startsWith("[btwin:notice]"));
      assert.equal(notices.length, 1, `${output}: ${JSON.stringify(r.stdout)}`);
      assert.match(r.stdout, /done/);
    } finally {
      await t.close();
    }
  }
});

test("runner: --session keeps variables, prints the last expression, BTWIN_DEADLINE restarts the runtime", async () => {
  const t = await startTestDaemon();
  try {
    assert.equal((await t.cli(["nodejs", "--session", "s1", "-e", "var q = 5; q"])).stdout, "5\n");
    assert.equal((await t.cli(["nodejs", "--session", "s1", "-e", "q + 1"])).stdout, "6\n");
    const awaited = await t.cli(["nodejs", "--session", "s1", "-e", "const spaces = await btwinRuntime.listTaskSpaces(); spaces"]);
    assert.equal(awaited.stdout, "{ taskSpaces: [] }\n");
    const pidA = (await t.cli(["nodejs", "--session", "s1", "-e", "process.pid"])).stdout.trim();
    const pidB = (await t.cli(["nodejs", "--session", "s1", "-e", "process.pid"])).stdout.trim();
    assert.equal(pidA, pidB, "same runtime across calls");
    const slow = await t.cli(["nodejs", "--session", "s1", "--timeout-ms", "300", "-e", "await new Promise((r) => setTimeout(r, 5000))"]);
    assert.equal(slow.code, 1);
    assert.match(slow.stderr, /^BTWIN_DEADLINE: /m, "the reason code");
    const fresh = await t.cli(["nodejs", "--session", "s1", "-e", "typeof q"]);
    assert.equal(fresh.stdout, "undefined\n", "the runtime was stopped and recreated");
    const thrown = await t.cli(["nodejs", "--session", "s2", "-e", "throw new Error('nope')"]);
    assert.equal(thrown.code, 1);
    assert.match(thrown.stderr, /Error: nope/);
  } finally {
    await t.close();
  }
});

test("runner: --new-session picks an unused id, keeps variables under it, and other ids do not see them", async () => {
  const t = await startTestDaemon();
  try {
    const a = await t.cli(["nodejs", "--new-session", "-e", "const task = { spaceId: 7 }; const page = 'p1'; task.spaceId"]);
    assert.equal(a.code, 0);
    assert.equal(a.stdout, "7\n", "stdout holds only the script's output");
    const id = /btwin: new session (s-[0-9a-f]{8})\b/.exec(a.stderr)?.[1];
    assert.ok(id, a.stderr);
    assert.match(a.stderr, new RegExp(`btwin nodejs --session ${id}`));
    const b = await t.cli(["nodejs", "--new-session", "-e", "typeof task"]);
    const idB = /new session (s-[0-9a-f]{8})/.exec(b.stderr)?.[1];
    assert.notEqual(idB, id, "a second --new-session never reuses an id");
    assert.equal(b.stdout, "undefined\n", "a new session does not see another session's variables");
    assert.equal((await t.cli(["nodejs", "--session", id, "-e", "`${task.spaceId} ${page}`"])).stdout, "7 p1\n");
    assert.equal((await t.cli(["nodejs", "-e", "console.log(typeof task)"])).stdout, "undefined\n", "one-shot scripts do not see it either");
    const both = await t.cli(["nodejs", "--new-session", "--session", id, "-e", "1"]);
    assert.equal(both.code, 2);
  } finally {
    await t.close();
  }
});

test("runner: a repeated declaration in a session fails before running and says the value is still there", async () => {
  const t = await startTestDaemon();
  try {
    const a = await t.cli(["nodejs", "--new-session", "-e", "const task = { n: 1 }; globalThis.runs = 1"]);
    const id = /new session (s-[0-9a-f]{8})/.exec(a.stderr)[1];
    const again = await t.cli(["nodejs", "--session", id, "-e", "globalThis.runs += 1; const task = { n: 2 }"]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /Identifier 'task' has already been declared/);
    assert.match(again.stderr, /btwin: `task` is still declared from an earlier script of this session/);
    assert.equal((await t.cli(["nodejs", "--session", id, "-e", "`${task.n} ${runs}`"])).stdout, "1 1\n", "nothing of the failed script ran");
  } finally {
    await t.close();
  }
});

test("runner: an idle session runtime is stopped and its next call says it was rebuilt", async () => {
  const t = await startTestDaemon({ options: { runner: { sessionIdleMs: 300 } } });
  try {
    await t.cli(["nodejs", "--session", "idle-1", "-e", "var kept = 1"]);
    const soon = await t.cli(["nodejs", "--session", "idle-1", "-e", "kept"]);
    assert.equal(soon.stdout, "1\n");
    assert.equal(soon.stderr, "", "no notice while the runtime is alive");
    await new Promise((resolve) => setTimeout(resolve, 900));
    const later = await t.cli(["nodejs", "--session", "idle-1", "-e", "typeof kept"]);
    assert.equal(later.stdout, "undefined\n");
    assert.match(later.stderr, /btwin: session idle-1 was rebuilt/);
    const first = await t.cli(["nodejs", "--session", "never-seen", "-e", "1"]);
    assert.doesNotMatch(first.stderr, /rebuilt/, "a first call on an id is not a rebuild");
  } finally {
    await t.close();
  }
});

test("runner: every marker is [btwin:*] in the guide and in script output; BTWIN_MARKERS changes nothing", async () => {
  const t = await startTestDaemon();
  t.host.getBrowserVersion = async () => ({ currentVersion: "1.2.3", updateAvailable: true });
  try {
    const platform = currentPlatform();
    const guide = readFileSync(guideFile(platform, join(repoRoot, "dist", "sdk")), "utf8");
    assert.ok(guide.includes("[btwin:notice]"), "the guide mentions the notice marker in its text");
    for (const env of [{}, { BTWIN_MARKERS: "legacy" }, { BTWIN_MARKERS: "btwin" }]) {
      const label = JSON.stringify(env);
      const r = await t.cli(["skill"], { env });
      assert.equal(r.code, 0);
      assert.match(r.stdout, /^\[btwin:skill\] btwin usage guide v/, label);
      assert.match(r.stdout, /\[btwin:skill\] end of guide v/, label);
      assert.match(r.stdout, /`\[btwin:notice\]`/, `${label}: markers named in sentences`);
      assert.equal(r.stdout, guide, `${label}: the guide as the file holds it`);
      const override = await t.cli(["skill", "--sdk-path", join(repoRoot, "dist", "sdk", "index.js")], { env });
      assert.match(override.stdout.split("\n")[0], /^\[btwin:skill\] source=sdk-path dir=/, label);
      const run = await t.cli(["nodejs", "-e", "await new Promise((r) => setTimeout(r, 150)); console.log('done [other:notice] inline')"], { env });
      const lines = run.stdout.split("\n");
      assert.equal(lines.filter((l) => l.startsWith("[btwin:notice]")).length, 1, `${label}: ${JSON.stringify(run.stdout)}`);
      assert.ok(lines.includes("done [other:notice] inline"), `${label}: the script's own text is not touched`);
    }
  } finally {
    await t.close();
  }
});

test("runner: skill output is byte-identical to the guide next to the SDK", async () => {
  const t = await startTestDaemon();
  try {
    const platform = currentPlatform();
    // `npm run build:sdk` writes the guide with our names to dist/sdk/btwin/ (the CLI reads it first)
    const guide = readFileSync(guideFile(platform, join(repoRoot, "dist", "sdk")));
    const r = await t.cli(["skill"]);
    assert.equal(r.code, 0);
    assert.ok(Buffer.from(r.stdout).equals(guide), "stdout equals btwin/SKILL.<os>.md byte for byte");
    assert.match(r.stdout, /^\[btwin:skill\] btwin usage guide v/);
    assert.match(r.stdout, /\[btwin:skill\] end of guide v/);
    const withArg = await t.cli(["skill", "extra"]);
    assert.equal(withArg.code, 2);
    const override = await t.cli(["skill", "--sdk-path", join(repoRoot, "dist", "sdk", "index.js")]);
    assert.match(override.stdout.split("\n")[0], /^\[btwin:skill\] source=sdk-path dir=.* \(override, not the bundled guide\)$/);
  } finally {
    await t.close();
  }
});

test("runner: skill and --version need no daemon", async () => {
  const t = await startTestDaemon();
  await t.close(); // daemon gone: the token file is removed and nothing listens
  const out = [];
  const { runCli } = await import("../../cli/dist/main.js");
  const code = await runCli(["skill"], {
    readStdin: async () => Buffer.alloc(0),
    stdout: (c) => out.push(Buffer.from(c).toString()),
    stderr: () => {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
    platform: t.platform,
    cwd: process.cwd(),
    onInterrupt: () => () => {},
  });
  assert.equal(code, 0);
  assert.match(out.join(""), /end of guide/);
});

test("runner: a CLI that disconnects takes its script process with it", async () => {
  const t = await startTestDaemon();
  try {
    const { IpcClient } = await import("../../cli/dist/client.js");
    const client = await IpcClient.connectPatiently(socketPath(t.platform, t.serverName), tokenFile(t.platform, t.serverName), "t");
    client.send({ type: "run", runId: "r1", code: "console.log('up'); setInterval(() => {}, 1000)", cwd: process.cwd(), argv: [], tty: false });
    await new Promise((resolve) => {
      client.subscribe((m) => m.type === "stdout" && resolve());
    });
    assert.equal(t.daemon.service.runCount, 1);
    client.close();
    const deadline = Date.now() + 5000;
    while (t.daemon.service.runCount > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(t.daemon.service.runCount, 0);
  } finally {
    await t.close();
  }
});

test("runner: six parallel processes, each with its own task space", async () => {
  const t = await startTestDaemon();
  try {
    const runs = Array.from({ length: 6 }, (_, i) =>
      t.cli(["nodejs", "-e", `const s = await btwinRuntime.createTaskSpace('par-${i}'); btwinRuntime.useTaskSpace(s.id); const tab = await btwinRuntime.createTab('about:blank'); console.log(JSON.stringify({ i: ${i}, id: s.id, tab: typeof tab.targetId }))`]),
    );
    const results = await Promise.all(runs);
    const ids = new Set();
    for (const [i, r] of results.entries()) {
      assert.equal(r.code, 0, r.stderr);
      const parsed = JSON.parse(r.stdout.trim());
      assert.equal(parsed.i, i);
      assert.equal(parsed.tab, "string");
      ids.add(parsed.id);
    }
    assert.equal(ids.size, 6);
  } finally {
    await t.close();
  }
});

test("ipc: a wrong token is refused and the socket closed; no TCP listener exists", async () => {
  const t = await startTestDaemon();
  try {
    const address = t.daemon.server.server?.address?.() ?? t.daemon.server["server"]?.address?.();
    assert.ok(address === null || typeof address === "string", `listening address must be a pipe/socket path, got ${JSON.stringify(address)}`);
    const frames = await new Promise((resolve, reject) => {
      const socket = createConnection(socketPath(t.platform, t.serverName));
      const decoder = new FrameDecoder();
      const got = [];
      socket.on("data", (c) => got.push(...decoder.push(c)));
      socket.on("close", () => resolve(got));
      socket.on("error", reject);
      socket.write(encodeJsonFrame({ type: "hello", proto: IPC_PROTO, token: "wrong", client: "cli" }));
      setTimeout(() => reject(new Error("socket was not closed")), 3000);
    });
    assert.equal(frames[0].value.type, "error");
    assert.equal(frames[0].value.code, "AUTH");
    // a request before hello is refused too
    const early = await new Promise((resolve, reject) => {
      const socket = createConnection(socketPath(t.platform, t.serverName));
      const decoder = new FrameDecoder();
      const got = [];
      socket.on("data", (c) => got.push(...decoder.push(c)));
      socket.on("close", () => resolve(got));
      socket.on("error", reject);
      socket.write(encodeJsonFrame({ type: "status" }));
      setTimeout(() => reject(new Error("socket was not closed")), 3000);
    });
    assert.equal(early[0].value.code, "PROTO");
  } finally {
    await t.close();
  }
});

test("ipc: token file and socket are restricted to the current user", async () => {
  const t = await startTestDaemon();
  try {
    const { modeOf, windowsAccessList, currentWindowsSid } = await import("../dist/ipc/security.js");
    const file = tokenFile(t.platform, t.serverName);
    if (process.platform === "win32") {
      const acl = windowsAccessList(file) ?? [];
      const sid = currentWindowsSid();
      assert.ok(sid, "could not determine the user SID");
      const entries = acl.filter((l) => /:\(/.test(l));
      assert.ok(entries.length >= 1, `no ACL entries parsed: ${JSON.stringify(acl)}`);
      assert.ok(entries.every((l) => !/Everyone|BUILTIN\\Users|Authenticated Users|BUILTIN\\Administrators|NT AUTHORITY\\SYSTEM/i.test(l)), `unexpected principals: ${JSON.stringify(entries)}`);
    } else {
      assert.equal(modeOf(file), 0o600);
      assert.equal(modeOf(socketPath(t.platform, t.serverName)), 0o600);
      assert.equal(modeOf(join(t.tmp, "run")), 0o700);
    }
  } finally {
    await t.close();
  }
});

test("runner: the real SDK Page gets the guard methods (Page compatibility layer is installed)", async () => {
  const t = await startTestDaemon();
  try {
    const r = await t.cli(["nodejs"], {
      stdin: `const task = await taskSpace("compat"); const page = task.page("p1");
        console.log(JSON.stringify(["goBack","goForward","content","innerText","textContent","getAttribute","inputValue","isVisible","isEnabled","isChecked"].map((m) => typeof page[m])));`,
    });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.trim()), Array(10).fill("function"));
  } finally {
    await t.close();
  }
});

test("runner: bad --sdk-path shows Node's module error; hyphenated unknown flag is a usage error; skill extra shows skill usage", async () => {
  const t = await startTestDaemon();
  try {
    const bad = await t.cli(["nodejs", "--sdk-path", join(t.tmp, "nope", "index.js"), "-e", "1"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /ERR_MODULE_NOT_FOUND/);
    assert.match(bad.stderr, /exited with code 1/);
    const flag = await t.cli(["nodejs", "--no-such-flag", "-e", "1"]);
    assert.equal(flag.code, 2);
    assert.match(flag.stderr, /runs one script: give -e\/--eval or one positional argument/);
    const skill = await t.cli(["skill", "extra"]);
    assert.equal(skill.code, 2);
    assert.match(skill.stderr, /btwin skill - print the usage guide/);
  } finally {
    await t.close();
  }
});

test("runner: management commands without a handler fail cleanly; with one they run", async () => {
  const t = await startTestDaemon({ options: { runner: { commands: { "profile.retention": (args, io) => (io.stdout(`retention=${JSON.stringify(args)}\n`), 0) } } } });
  try {
    const ok = await t.cli(["profile", "retention", "keep"]);
    assert.equal(ok.stdout, 'retention={"value":"keep"}\n');
    const none = await t.cli(["setup"]);
    assert.equal(none.code, 1);
    assert.match(none.stderr, /not available in this daemon build/);
    assert.equal((await t.cli(["profile", "retention", "bogus"])).code, 2);
  } finally {
    await t.close();
  }
});

test("runner: CommonJS scripts get require/__dirname/__filename/module/exports; scripts with top-level await or import are ES modules without them", async () => {
  const t = await startTestDaemon();
  try {
    const cjs = await t.cli(["nodejs"], {
      stdin: `console.log(JSON.stringify({ req: typeof require, dir: __dirname, file: __filename, mod: typeof module, exp: typeof exports, id: module.id, fn: module.filename === require("node:path").join(process.cwd(), "[eval]"), paths: Array.isArray(module.paths) && module.paths[0].endsWith("node_modules"), fs: require("fs") === fs }));`,
    });
    assert.equal(cjs.code, 0, cjs.stderr);
    assert.deepEqual(JSON.parse(cjs.stdout.trim()), { req: "function", dir: ".", file: "[eval]", mod: "object", exp: "object", id: "[eval]", fn: true, paths: true, fs: true });
    const esm = await t.cli(["nodejs"], { stdin: "console.log(typeof require, typeof module, typeof exports, typeof __dirname, typeof __filename);\nawait 0;\n" });
    assert.equal(esm.stdout, "undefined function undefined undefined undefined\n");
    const imp = await t.cli(["nodejs"], { stdin: 'import fs2 from "node:fs"; console.log(typeof fs2.readFileSync, typeof require);' });
    assert.equal(imp.stdout, "function undefined\n");
  } finally {
    await t.close();
  }
});

test("runner: daemon notices go to stderr of the next run once, never to stdout", async () => {
  const queue = ["warning: Chrome 153.0.8010.12 is outside the verified versions (157, 158); continuing"];
  const d = await startTestDaemon({ options: { runner: { takeNotices: () => queue.splice(0) } } });
  try {
    const first = await d.cli(["nodejs", "-e", "console.log('hi')"]);
    assert.equal(first.code, 0);
    assert.equal(first.stdout, "hi\n");
    assert.equal(first.stderr, `${"warning: Chrome 153.0.8010.12 is outside the verified versions (157, 158); continuing"}\n`);
    const second = await d.cli(["nodejs", "-e", "console.log('again')"]);
    assert.equal(second.stdout, "again\n");
    assert.equal(second.stderr, "");
  } finally {
    await d.close();
  }
});

test("runner: a script cannot reach host internals through process.send — only public SDK methods, checked args", async () => {
  const host = new FakeSdkHost();
  const calls = [];
  for (const name of ["dispose", "closeClient", "openClient"]) {
    const original = host[name]?.bind(host);
    host[name] = (...a) => {
      calls.push(name);
      return original?.(...a);
    };
  }
  const d = await startTestDaemon({ host });
  try {
    // The interval keeps the script alive while it waits on raw IPC replies (not tracked as SDK calls).
    const script = `
const keep = setInterval(() => {}, 1000);
const ask = (callId, method, args) => new Promise((resolve) => {
  const on = (m) => { if (m && m.callId === callId && (m.type === "sdkResult" || m.type === "sdkReject")) { process.off("message", on); resolve(m); } };
  process.on("message", on);
  process.send({ type: "sdkCall", callId, method, args });
});
for (const [id, method, args] of [[90001, "dispose", []], [90002, "closeClient", []], [90003, "__proto__", []], [90004, "createTab", [42]], [90005, "listTaskSpaces", "x"], [90006, "listTaskSpaces", []]]) {
  const r = await ask(id, method, args);
  console.log(method, r.type, r.error_code ?? "", r.type === "sdkResult" ? "ok" : r.message);
}
clearInterval(keep);
`;
    const r = await d.cli(["nodejs"], { stdin: script });
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.match(lines[0], /^dispose sdkReject BTWIN_OPERATION_FAILED unknown SDK method "dispose"$/);
    assert.match(lines[1], /^closeClient sdkReject BTWIN_OPERATION_FAILED unknown SDK method/);
    assert.match(lines[2], /^__proto__ sdkReject BTWIN_OPERATION_FAILED unknown SDK method/);
    assert.match(lines[3], /^createTab sdkReject \S+ btwinRuntime\.createTab\(/);
    assert.match(lines[4], /^listTaskSpaces sdkReject BTWIN_OPERATION_FAILED .*must be an array/);
    assert.equal(lines[5], "listTaskSpaces sdkResult  ok", "a public method still works");
    assert.ok(!calls.includes("dispose") && !calls.includes("closeClient"), `host internals were called: ${calls}`);
  } finally {
    await d.close();
  }
});

test("runner: the runtime object is btwinRuntime", async () => {
  const t = await startTestDaemon();
  try {
    const r = await t.cli(["nodejs"], { stdin: "console.log(typeof btwinRuntime, typeof taskSpace)" });
    assert.equal(r.stdout, "object function\n", r.stderr);
    const help = await t.cli(["help", "nodejs"]);
    assert.match(help.stdout + help.stderr, /typeof btwinRuntime/);
  } finally {
    await t.close();
  }
});
