// Hardening: private data folders, the socket folder check, the daemon's proof to the CLI and the
// structured error code of a run.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, statSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataRoot, encodeJsonFrame, logsDir, profilesDir, runDir, serverProof, FrameDecoder } from "@wwt/protocol";
import { assertPrivateDir, UnsafeDirError } from "../dist/ipc/security.js";
import { restrictDataDirs } from "../dist/runner/daemon.js";
import { IpcClient, unsafeSocket } from "../../cli/dist/client.js";
import { startTestDaemon, removeTemp } from "./runner-helpers.mjs";

const posix = process.platform !== "win32";

test("hardening: data root, profiles, run and logs are re-made 0700 at start", { skip: !posix && "POSIX modes" }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "wwt28-"));
  try {
    const platform = { platform: process.platform, env: { WWT_DATA_ROOT: tmp }, homedir: tmp, username: "t" };
    chmodSync(tmp, 0o755);
    mkdirSync(logsDir(platform), { recursive: true, mode: 0o755 });
    chmodSync(logsDir(platform), 0o755);
    restrictDataDirs(platform);
    for (const d of [dataRoot(platform), profilesDir(platform), runDir(platform), logsDir(platform)]) assert.equal(statSync(d).mode & 0o777, 0o700, d);
  } finally {
    removeTemp(tmp);
  }
});

test("hardening: a socket folder open to others, or a symlink, is refused by the daemon and the CLI", { skip: !posix && "POSIX modes" }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "wwt28-"));
  try {
    const open = join(tmp, "open");
    mkdirSync(open, { mode: 0o755 });
    chmodSync(open, 0o755);
    assert.throws(() => assertPrivateDir(open), UnsafeDirError);
    assert.match(unsafeSocket(join(open, "default.sock")), /open to other users/);
    const link = join(tmp, "link");
    symlinkSync(open, link);
    assert.throws(() => assertPrivateDir(link), /not a folder/);
    assert.match(unsafeSocket(join(link, "default.sock")), /not a folder/);
    chmodSync(open, 0o700);
    assert.doesNotThrow(() => assertPrivateDir(open));
    assert.equal(unsafeSocket(join(open, "default.sock")), undefined);
    assert.equal(unsafeSocket(join(tmp, "missing", "default.sock")), undefined, "nothing there yet: the CLI starts a daemon");
  } finally {
    removeTemp(tmp);
  }
});

test("hardening: the daemon proves it holds the token; a wrong proof is refused before any script is sent", async () => {
  const t = await startTestDaemon();
  try {
    const c = await IpcClient.connect(t.daemon.socketPath, t.daemon.tokenFile, "9.9.9-test");
    assert.match(c.welcome.proof, /^[0-9a-f]{64}$/);
    c.close();
  } finally {
    await t.close();
  }
  const tmp = mkdtempSync(join(tmpdir(), "wwt28-"));
  chmodSync(tmp, 0o700);
  const sock = process.platform === "win32" ? `\\\\.\\pipe\\wwt28-${process.pid}` : join(tmp, "fake.sock");
  const tokenFile = join(tmp, "t.token");
  (await import("node:fs")).writeFileSync(tokenFile, "a".repeat(64));
  const seen = [];
  const fake = createServer((s) => {
    const dec = new FrameDecoder();
    s.on("data", (chunk) => {
      for (const f of dec.push(chunk)) {
        seen.push(f.value);
        if (f.value.type === "hello") s.write(encodeJsonFrame({ type: "welcome", proto: f.value.proto, daemonPid: 1, version: "x", proof: serverProof("b".repeat(64), f.value.nonce) }));
      }
    });
  });
  await new Promise((r) => fake.listen(sock, r));
  try {
    await assert.rejects(IpcClient.connect(sock, tokenFile, "x"), (e) => e.reason === "auth" && /could not prove/.test(e.message));
    assert.ok(seen.every((m) => m.type === "hello"), "nothing but hello reached the impostor");
  } finally {
    fake.close();
    removeTemp(tmp);
  }
});

test("hardening: the run's error code reaches the CLI caller as data, never parsed from output (PoC)", async () => {
  const t = await startTestDaemon();
  try {
    const { runCli } = await import("../../cli/dist/main.js");
    const run = async (code) => {
      const ends = [];
      let out = "";
      const exit = await runCli([`--server-name=${t.serverName}`, "nodejs", "-e", code], {
        readStdin: async () => Buffer.alloc(0), stdout: (c) => (out += typeof c === "string" ? c : Buffer.from(c).toString()), stderr: (c) => (out += c),
        stdinIsTTY: false, stdoutIsTTY: false, platform: t.platform, cwd: process.cwd(), onInterrupt: () => () => {}, onRunEnd: (i) => ends.push(i),
      });
      return { exit, out, end: ends[0] };
    };
    const forged = await run('console.log("Task space is under user control BTWIN_TASK_SPACE_USER_IN_CONTROL")');
    assert.equal(forged.exit, 0);
    assert.equal(forged.end.errorCode, undefined);
    const real = await run('throw Object.assign(new Error("Task space is under user control"), { error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL" })');
    assert.equal(real.exit, 1);
    assert.equal(real.end.errorCode, "BTWIN_TASK_SPACE_USER_IN_CONTROL");
  } finally {
    await t.close();
  }
});

test("hardening: input traces never hold typed characters and are 0600", async () => {
  const { InputTrace, maskKey } = await import("../dist/input/trace.js");
  const { readFileSync, writeFileSync } = await import("node:fs");
  assert.equal(maskKey("a"), "•");
  assert.equal(maskKey("ㄱ"), "•");
  assert.equal(maskKey(" "), "•");
  assert.equal(maskKey("Enter"), "Enter");
  assert.equal(maskKey("ArrowDown"), "ArrowDown");
  const b = InputTrace.brief("sdk", "Input.dispatchKeyEvent", { type: "keyDown", key: "p", text: "p" }, "S");
  assert.equal(b.key, "•");
  assert.equal(b.text, undefined);
  const tmp = mkdtempSync(join(tmpdir(), "wwt28-"));
  try {
    const f = join(tmp, "trace.jsonl");
    writeFileSync(f, "", { mode: 0o644 });
    new InputTrace(f).write(b);
    assert.match(readFileSync(f, "utf8"), /"key":"•"/);
    if (posix) assert.equal(statSync(f).mode & 0o777, 0o600);
  } finally {
    removeTemp(tmp);
  }
});

test("hardening: the recovery journal drops URL fragments and credential-like query parameters", async () => {
  const { journalUrl } = await import("../dist/recovery/journal.js");
  assert.equal(journalUrl("http://127.0.0.1:8080/cb?code=abc&state=x&page=2#access_token=t"), "http://127.0.0.1:8080/cb?state=x&page=2");
  assert.equal(journalUrl("http://127.0.0.1/a?q=shoes&session_id=9&api_key=k&sort=asc"), "http://127.0.0.1/a?q=shoes&sort=asc");
  assert.equal(journalUrl("http://u:p@127.0.0.1/x"), "http://127.0.0.1/x");
  assert.equal(journalUrl("http://127.0.0.1/search?q=barcode&keyword=a"), "http://127.0.0.1/search?q=barcode&keyword=a", "words containing 'code' are kept");
  assert.equal(journalUrl("about:blank"), "about:blank");
});
