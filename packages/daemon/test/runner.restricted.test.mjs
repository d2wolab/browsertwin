/**
 * Restricted script processes (MCP `run_script`, `btwin nodejs --restricted`): Node permission model. The SDK works;
 * child processes, the user's files, the daemon token and the rules file are out of reach; writes only to the
 * temporary folder. Real worker processes around a FakeSdkHost.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { tokenFile } from "@wwt/protocol";
import { startTestDaemon } from "./runner-helpers.mjs";

test("restricted run: the SDK works; child processes, other files, the token and the rules file are refused", async () => {
  const t = await startTestDaemon();
  try {
    writeFileSync(join(t.tmp, "rules.json"), '{"v":1}');
    const probe = (expr) => `try { const v = (${expr}); console.log("ok", typeof v === "string" ? v.slice(0, 20) : String(v)); } catch (e) { console.log("denied", e.code || e.message); }`;
    const script = [
      `console.log("sdk", typeof btwinRuntime, typeof taskSpace);`,
      probe(`require("node:child_process").execSync("echo hi").toString()`),
      probe(`require("node:fs").readFileSync(${JSON.stringify(tokenFile(t.platform, t.serverName))}, "utf8")`),
      probe(`require("node:fs").readFileSync(${JSON.stringify(join(t.tmp, "rules.json"))}, "utf8")`),
      probe(`require("node:fs").writeFileSync(${JSON.stringify(join(t.tmp, "rules.json"))}, "{}")`),
      probe(`require("node:fs").readdirSync(${JSON.stringify(homedir())}).length`),
      probe(`new (require("node:worker_threads").Worker)("1", { eval: true })`),
      probe(`require("node:fs").writeFileSync(require("node:path").join(require("node:os").tmpdir(), "x.txt"), "x") ?? "written"`),
    ].join("\n");
    const r = await t.cli(["nodejs", "--restricted"], { stdin: script });
    const lines = r.stdout.trim().split("\n");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(lines[0], "sdk object function");
    assert.match(lines[1], /^denied ERR_ACCESS_DENIED/, "child process");
    assert.match(lines[2], /^denied ERR_ACCESS_DENIED/, "token file");
    assert.match(lines[3], /^denied ERR_ACCESS_DENIED/, "rules file read");
    assert.match(lines[4], /^denied ERR_ACCESS_DENIED/, "rules file write");
    assert.match(lines[5], /^denied ERR_ACCESS_DENIED/, "home folder");
    assert.match(lines[6], /^denied ERR_ACCESS_DENIED/, "worker threads");
    assert.match(lines[7], /^ok written/, "the temporary folder is writable");
    // without the flag, the same script has full Node.js (btwin nodejs: the agent already has a shell)
    const full = await t.cli(["nodejs"], { stdin: probe(`require("node:child_process").execSync("echo hi").toString().trim()`) });
    assert.equal(full.stdout.trim(), "ok hi");
  } finally {
    await t.close();
  }
});
