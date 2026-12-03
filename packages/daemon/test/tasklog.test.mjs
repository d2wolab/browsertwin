/**
 * tasklog: S4 task log — origins only, no typed text / cookies / page content, owner-only file, rotation.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="tasklog"
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemorySink, TaskLog, TaskLogWriter, cleanText, createTaskLog, icaclsArgs, originOf, scrubFields } from "../dist/tasklog/index.js";
import { cdp, connect, makeHost, tick } from "./sdk-host-helpers.mjs";

const tempDir = (label) => mkdtempSync(join(tmpdir(), `wwt14-${label}-`));

test("tasklog: originOf keeps scheme and host only", () => {
  assert.equal(originOf("https://user:pw@Example.COM:8443/a/b?token=S3CR3T#frag"), "https://example.com");
  assert.equal(originOf("http://127.0.0.1:9000/x"), "http://127.0.0.1");
  assert.equal(originOf("about:blank"), "about:blank");
  assert.equal(originOf("data:text/html,<input value=secret>"), "data:");
  assert.equal(originOf("javascript:alert(document.cookie)"), "javascript:");
  assert.equal(originOf("file:///C:/Users/me/secret.txt"), "file:");
  assert.equal(originOf("blob:https://example.com/uuid"), "blob:");
  assert.equal(originOf("chrome://settings/passwords"), "chrome://settings");
  assert.equal(originOf("not a url"), "(invalid-url)");
  assert.equal(originOf(undefined), "(none)");
  assert.equal(originOf(""), "(none)");
});

test("tasklog: free text loses URLs and control characters, long text is cut", () => {
  assert.equal(cleanText("see https://a.example/x?y=1 now\nplease"), "see https://a.example now please");
  assert.ok(cleanText("x".repeat(500)).length <= 120);
  const out = scrubFields({ a: "go to http://h.example/p?q=1", n: 3, arr: ["https://z.example/1?k=v"], obj: { m: 2 }, skip: undefined });
  assert.deepEqual(out, { a: "go to http://h.example", n: 3, arr: ["https://z.example"], obj: { m: 2 } });
});

test("tasklog: a record carrying a forbidden field name is replaced by log.rejected", () => {
  const sink = new MemorySink();
  const log = new TaskLog({ sink, usageIntervalMs: 0 });
  log.event("x.test", { text: "hunter2", cookie: "sid=1", spaceId: 1 });
  log.event("x.ok", { spaceId: 1 });
  const [a, b] = sink.records();
  assert.equal(a.ev, "log.rejected");
  assert.equal(a.field, "text");
  assert.ok(!sink.lines[0].includes("hunter2"));
  assert.equal(b.ev, "x.ok");
});

test("tasklog: nothing sensitive leaks from a full session (typed text, cookies, evaluated code, URLs with secrets)", async () => {
  const SECRETS = ["hunter2-typed", "sid=COOKIEVALUE", "SECRETTOKEN", "document.cookie", "EVALSECRET", "/private/path", "frag-secret", "PAGETITLESECRET", "SNAPSECRETBODY"];
  const env = await makeHost();
  const sink = new MemorySink();
  const log = new TaskLog({ sink, usageIntervalMs: 0 });
  log.attachRegistry(env.host.store);
  log.auditCdp(env.mux, { profileId: "default" });

  const sdk = connect(env.host);
  const ref = await sdk.createTaskSpace("work item 1");
  sdk.useTaskSpace(ref.id);
  await sdk.createTab("https://shop.example.com/private/path/cart?token=SECRETTOKEN#frag-secret");
  const session = cdp(sdk);
  const space = env.host.store.record(ref.id);
  const tabId = space.targetIds[0];
  const attached = await session.send("Target.attachToTarget", { targetId: tabId, flatten: true });
  const sessionId = attached.result?.sessionId;
  await session.send("Input.insertText", { text: "hunter2-typed" }, sessionId);
  await session.send("Runtime.evaluate", { expression: "document.cookie = 'sid=COOKIEVALUE'; 'EVALSECRET'" }, sessionId);
  await session.send("Network.setCookie", { name: "sid", value: "COOKIEVALUE", url: "https://shop.example.com/private/path" }, sessionId);
  await session.send("Network.getCookies", { urls: ["https://shop.example.com/private/path?token=SECRETTOKEN"] }, sessionId);
  await session.send("Page.navigate", { url: "https://shop.example.com/private/path?token=SECRETTOKEN#frag-secret" }, sessionId);
  await session.send("Storage.getCookies", {}); // denied by the mux default list; must not appear either
  env.chrome.navigate(tabId, "https://shop.example.com/private/path/done?token=SECRETTOKEN#frag-secret");
  await tick(30);
  await sdk.handOffTaskSpace();
  await env.host.ownership.giveBack(ref.id, "app");
  await tick(20);
  await log.close();

  const all = sink.lines.join("\n");
  for (const s of SECRETS) assert.ok(!all.includes(s), `log leaks ${JSON.stringify(s)}:\n${all}`);
  const records = sink.records();
  const byEv = (ev) => records.filter((r) => r.ev === ev);
  assert.ok(byEv("space.created").length === 1 && byEv("space.created")[0].name === "work item 1");
  assert.ok(byEv("space.tabs").some((r) => r.origins.includes("https://shop.example.com")), "origin is logged");
  const controls = byEv("space.control");
  assert.ok(controls.some((r) => r.to === "agentDelegatedToUser" && r.reason === "manual_takeover" && r.source === "agent"), "hand-off logged");
  assert.ok(controls.some((r) => r.from === "agentDelegatedToUser" && r.to === "agent" && r.by === "user"), "give-back logged");
  const sensitive = byEv("cdp.sensitive");
  assert.ok(sensitive.some((r) => r.method === "Network.setCookie"), "cookie write is recorded by method");
  assert.ok(sensitive.some((r) => r.method === "Network.getCookies"));
  const usage = byEv("cdp.usage");
  assert.ok(usage.length >= 1 && usage[0].methods["Input.insertText"] === 1 && usage[0].methods["Runtime.evaluate"] === 1, "usage counts method names");
  for (const r of records) {
    for (const [k, v] of Object.entries(r)) {
      if (typeof v === "string") assert.ok(!/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i.test(v), `URL with a path in ${k}: ${v}`);
    }
  }
  await env.host.dispose();
});

test("tasklog: the activity callback sees the Space of every SDK command", async () => {
  const env = await makeHost();
  const log = new TaskLog({ sink: new MemorySink(), usageIntervalMs: 0 });
  const seen = [];
  log.auditCdp(env.mux, { profileId: "default", onActivity: (id) => seen.push(id) });
  const sdk = connect(env.host);
  const ref = await sdk.createTaskSpace("act");
  sdk.useTaskSpace(ref.id);
  await cdp(sdk).send("Browser.getVersion");
  assert.ok(seen.includes(ref.id));
  await log.close();
  await env.host.dispose();
});

test("tasklog: writer creates an owner-only folder and appends JSONL (win32: icacls args checked, posix: 0700/0600)", async () => {
  const root = tempDir("writer");
  try {
    const calls = [];
    const writer = new TaskLogWriter({ dir: join(root, "logs"), secure: { platform: "win32", account: "PC\\me", run: (f, a) => calls.push([f, a]) } });
    const log = new TaskLog({ sink: writer, usageIntervalMs: 0, now: () => 1234 });
    log.daemonStart({ version: "x", pid: 1 });
    log.daemonStop("test");
    await log.close();
    assert.deepEqual(calls, [["icacls", icaclsArgs(join(root, "logs"), "PC\\me")]]);
    assert.equal(writer.secured, true);
    const lines = readFileSync(writer.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.ev), ["daemon.start", "daemon.stop"]);
    assert.equal(lines[0].t, 1234);
    assert.equal(lines[0].v, 1);

    if (process.platform !== "win32") {
      const real = new TaskLogWriter({ dir: join(root, "posix") });
      real.append("{}");
      await real.close();
      assert.equal(statSync(join(root, "posix")).mode & 0o777, 0o700);
      assert.equal(statSync(real.path).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tasklog: on Windows the real folder ACL lists only the current user", { skip: process.platform !== "win32" }, async () => {
  const root = tempDir("acl");
  try {
    const writer = new TaskLogWriter({ dir: join(root, "logs") });
    writer.append('{"v":1}');
    await writer.close();
    assert.equal(writer.secured, true, "icacls restriction applied");
    const out = execFileSync("icacls", [join(root, "logs")], { encoding: "utf8", windowsHide: true });
    const user = (process.env.USERNAME ?? "").toLowerCase();
    const accounts = (text) => [...text.matchAll(/(\S+):\(/g)].map((m) => m[1].toLowerCase());
    const mine = (a) => a.endsWith("\\" + user);
    const dirAccounts = accounts(out);
    assert.ok(dirAccounts.length >= 1 && dirAccounts.every(mine), "only the current user on the folder: " + out);
    const fileAccounts = accounts(execFileSync("icacls", [writer.path], { encoding: "utf8", windowsHide: true }));
    assert.ok(fileAccounts.length >= 1 && fileAccounts.every(mine), "file inherits the restriction: " + fileAccounts.join(","));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tasklog: rotation keeps the newest files and a failing folder never throws", async () => {
  const root = tempDir("rotate");
  try {
    let n = 0;
    const writer = new TaskLogWriter({ dir: root, maxBytes: 200, keep: 2, secure: { platform: "linux" }, now: () => 1_700_000_000_000 + n++ * 1000 });
    for (let i = 0; i < 40; i++) writer.append(JSON.stringify({ i, pad: "p".repeat(40) }));
    await writer.close();
    const files = readdirSync(root).filter((f) => f.endsWith(".jsonl")).sort();
    assert.ok(files.includes("tasklog.jsonl"));
    assert.equal(files.length, 3, files.join(","));
    const last = readFileSync(join(root, "tasklog.jsonl"), "utf8").trim().split("\n");
    assert.equal(JSON.parse(last[last.length - 1]).i, 39, "newest record in the active file");

    const errors = [];
    const bad = new TaskLogWriter({ dir: join(root, "tasklog.jsonl", "sub"), secure: { platform: "linux" }, onError: (e) => errors.push(e) });
    bad.append("{}");
    await bad.close();
    assert.ok(errors.length >= 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tasklog: createTaskLog puts the file under <data root>/logs", async () => {
  const root = tempDir("root");
  try {
    const platform = { platform: process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux", env: { WWT_DATA_ROOT: root }, homedir: root, username: "t" };
    const { log, writer } = createTaskLog({ platform, writer: { secure: { platform: "linux" } }, log: { usageIntervalMs: 0 } });
    log.event("daemon.start", { version: "t", pid: 1 });
    await log.close();
    assert.equal(writer.path, join(root, "logs", "tasklog.jsonl"));
    assert.ok(readFileSync(writer.path, "utf8").includes("daemon.start"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
