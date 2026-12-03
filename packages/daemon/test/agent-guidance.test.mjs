import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTemp, startTestDaemon } from "./runner-helpers.mjs";

test("runner: help() takes short names; handOff and waitForControl tell the agent what to do", async () => {
  const t = await startTestDaemon();
  // Working folder for the relative-path runs. Removed after the daemon closed: the worker that ran
  // there may still be exiting when the run settles (Windows refuses to remove a process's cwd).
  const dir = mkdtempSync(join(tmpdir(), "wwt-rel-"));
  try {
    const h = await t.cli(["nodejs"], { stdin: 'const a = help("handOff"); const b = help("TaskSpace.handOff"); console.log("SAME", a === b);' });
    assert.equal(h.code, 0, h.stderr);
    assert.doesNotMatch(h.stdout, /Unknown helper/);
    assert.match(h.stdout, /SAME true/);

    const r = await t.cli(["nodejs"], {
      stdin: [
        'const task = await taskSpace("guide check");',
        "await task.handOff();",
        'const s = await task.waitForControl({ timeout: 300, interval: 50, onTimeout: "return" });',
        "console.log(JSON.stringify(s));",
        "await task.waitForControl({ timeout: 300, interval: 50 });",
      ].join("\n"),
    });
    assert.equal(r.code, 1);
    assert.match(r.stdout, /btwin: the user has control of task space (\d+)\. Do not take control back\./);
    const id = /task space (\d+)/.exec(r.stdout)[1];
    assert.match(r.stdout, new RegExp(`"control":"user","ownership":"agentDelegatedToUser","spaceId":${id}`));
    assert.match(r.stderr, new RegExp(`task\\.waitForControl timed out after 300ms\\. ownership: agentDelegatedToUser\\. btwin: the user has control of task space ${id}\\.`));
    assert.equal(r.stderr.match(/the user has control/g).length, 1, "the guidance is not repeated");

    const shot = await t.cli(["nodejs"], {
      cwd: dir,
      stdin: 'const task = await taskSpace("rel path"); const page = await task.page("p1"); await page.screenshot({ path: "shots/a.png" }); await task.finish();',
    });
    // The fake host cannot capture pixels; what matters is that the SDK's absolute-path check passes.
    assert.doesNotMatch(shot.stderr, /must be an absolute file path/);
    const fetchRel = await t.cli(["nodejs"], { cwd: dir, stdin: 'const task = await taskSpace("rel2"); const page = await task.page("p1"); await page.fetch("about:blank", { saveAs: "~/x.bin" }).catch((e) => console.log("ERR", e.message)); await task.finish();' });
    assert.doesNotMatch(fetchRel.stdout + fetchRel.stderr, /must be an absolute file path/);
  } finally {
    await t.close();
    removeTemp(dir);
  }
});
