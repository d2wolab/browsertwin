import test from "node:test";
import assert from "node:assert/strict";

import { parseArgs } from "../dist/args.js";
import { generalHelp } from "../dist/main.js";

const cmd = (...argv) => parseArgs(argv).command;

test("args: nodejs sources", () => {
  assert.deepEqual(cmd("nodejs"), { kind: "nodejs", source: { kind: "stdin" }, sdkPath: undefined, session: undefined, timeoutMs: undefined });
  assert.equal(cmd("nodejs", "-e", "1").source.text, "1");
  assert.equal(cmd("nodejs", "--eval=2").source.text, "2");
  assert.match(cmd("nodejs", "a", "b").message, /runs one script: give -e\/--eval or one positional argument/);
  assert.match(cmd("nodejs", "--no-such-flag", "-e", "1").message, /runs one script: give -e\/--eval or one positional argument/);
  assert.equal(cmd("nodejs", "--zzz").source.text, "--zzz", "unknown tokens are script text");
});

test("args: options and their errors", () => {
  const ok = cmd("nodejs", "--session", "my-1", "--timeout-ms", "5000", "--sdk-path", "x/index.js", "-e", "1");
  assert.equal(ok.session, "my-1");
  assert.equal(ok.timeoutMs, 5000);
  assert.equal(ok.sdkPath, "x/index.js");
  assert.match(cmd("nodejs", "--session", "BAD").message, /invalid --session value "BAD"/);
  assert.match(cmd("nodejs", "--timeout-ms", "10").message, /--timeout-ms needs --session/);
  assert.match(cmd("nodejs", "--session", "a", "--timeout-ms", "0").message, /invalid --timeout-ms/);
  assert.match(cmd("nodejs", "--session", "a", "--timeout-ms", "600001").message, /invalid --timeout-ms/);
  assert.equal(cmd("nodejs", "-e").showUsage, true);
  assert.match(cmd("nodejs", "-e", "1", "-e", "2").message, /--eval was given more than once/);
  assert.equal(cmd("nodejs", "--session", "a".repeat(64), "-e", "1").kind, "nodejs");
  assert.equal(cmd("nodejs", "--session", "a".repeat(65), "-e", "1").kind, "usage-error");
});

test("args: --new-session", () => {
  const ok = cmd("nodejs", "--new-session", "--timeout-ms", "5000", "-e", "1");
  assert.equal(ok.kind, "nodejs");
  assert.equal(ok.newSession, true);
  assert.equal(ok.session, undefined);
  assert.equal(ok.timeoutMs, 5000, "--timeout-ms works with --new-session");
  assert.equal(cmd("nodejs", "-e", "1").newSession, undefined, "absent unless asked");
  assert.match(cmd("nodejs", "--new-session", "--session", "a", "-e", "1").message, /--new-session cannot be used with --session/);
});

test("args: global options, help, version, unknown", () => {
  assert.equal(parseArgs(["--server-name=app-a", "nodejs"]).serverName, "app-a");
  assert.equal(parseArgs(["nodejs", "--server-name=app-a"]).serverName, "app-a");
  assert.equal(cmd("--server-name=BAD!", "nodejs").kind, "usage-error");
  assert.equal(cmd().kind, "usage-error");
  assert.equal(cmd("-v").kind, "version");
  assert.equal(cmd("--version").kind, "version");
  assert.deepEqual(cmd("help", "skill"), { kind: "help", topic: "skill" });
  assert.equal(cmd("-h").kind, "help");
  assert.deepEqual(cmd("frob"), { kind: "unknown", command: "frob" });
  assert.equal(cmd("skill", "extra").kind, "usage-error");
  assert.equal(cmd("skill", "--sdk-path", "p").sdkPath, "p");
});

test("args: extension commands parse", () => {
  assert.deepEqual(cmd("window", "show", "3"), { kind: "window", action: "show", args: ["3"], help: false });
  assert.equal(cmd("profile", "delete", "work", "--no-backup").args[1], "--no-backup");
});

test("help: branded, no stray upstream names except protocol markers", () => {
  const text = generalHelp();
  assert.match(text, /btwin nodejs/);
  assert.match(text, /--server-name=<name>/);
  assert.doesNotMatch(text, /server-name[^=]/, "only the --server-name=<name> form is shown");
  assert.match(text, /window show/);
});

test("args: mcp", () => {
  assert.deepEqual(cmd("mcp"), { kind: "mcp" });
  assert.deepEqual(cmd("mcp", "--help"), { kind: "mcp", help: true });
  assert.match(cmd("mcp", "extra").message, /unknown argument 'extra'/);
});

test("caller: WWT_CALLER, then Claude Code's environment, then the wwTwin app bundle; otherwise none", async () => {
  const { callerOf } = await import("../dist/main.js");
  assert.equal(callerOf({ WWT_CALLER: " wwTwin ", CLAUDECODE: "1" }), "wwTwin");
  assert.equal(callerOf({ CLAUDECODE: "1" }), "Claude Code");
  assert.equal(callerOf({ __CFBundleIdentifier: "com.d2wolab.workworktwin" }), "wwTwin");
  assert.equal(callerOf({ __CFBundleIdentifier: "com.apple.Terminal" }), undefined);
  assert.equal(callerOf({}), undefined);
  assert.equal(callerOf({ WWT_CALLER: "x".repeat(80) }).length, 40);
});

test("args: wait-control <spaceId> [--timeout <minutes>]", () => {
  assert.deepEqual(cmd("wait-control", "7"), { kind: "wait-control", spaceId: 7, timeoutMin: 15 });
  assert.equal(cmd("wait-control", "7", "--timeout", "3").timeoutMin, 3);
  assert.equal(cmd("wait-control", "--timeout=30", "7").timeoutMin, 30);
  assert.equal(cmd("wait-control").kind, "usage-error");
  assert.equal(cmd("wait-control", "7", "--timeout", "0").kind, "usage-error");
  assert.equal(cmd("wait-control", "7", "8").kind, "usage-error");
  assert.equal(cmd("wait-control", "--help").help, true);
});

test("args: listen [--timeout <minutes>]", () => {
  assert.deepEqual(cmd("listen"), { kind: "listen", timeoutMin: 30 });
  assert.equal(cmd("listen", "--timeout", "5").timeoutMin, 5);
  assert.equal(cmd("listen", "7").kind, "usage-error");
  assert.equal(cmd("listen", "--help").help, true);
});

test("stderrDiscarded: only /dev/null-like devices count as discarded (files, pipes and terminals are read)", async () => {
  const { stderrDiscarded } = await import("../dist/main.js");
  const { openSync, closeSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const nul = openSync(process.platform === "win32" ? "\\\\.\\NUL" : "/dev/null", "w");
  const dir = mkdtempSync(join(tmpdir(), "btwin-stderr-"));
  const file = openSync(join(dir, "err.log"), "w");
  try {
    assert.equal(stderrDiscarded(nul, false), true, "2>/dev/null");
    assert.equal(stderrDiscarded(file, false), false, "2>file: an agent's shell tool may read it");
    assert.equal(stderrDiscarded(nul, true), false, "a terminal is read");
    assert.equal(stderrDiscarded(987654, false), false, "unknown counts as read");
  } finally {
    closeSync(nul);
    closeSync(file);
    rmSync(dir, { recursive: true, force: true });
  }
});
