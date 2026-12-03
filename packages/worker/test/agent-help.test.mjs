import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PUBLIC_HELP_NAMES, expandPath, installHelpAliases, patchPagePaths, patchTaskPrototype, resolveHelpName } from "../dist/index.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

test("agent-help: the public name list matches the vendored SDK schema", () => {
  const src = readFileSync(join(repoRoot, "packages", "sdk", "src", "public-api-schema.ts"), "utf8");
  const body = src.slice(src.indexOf("export const PUBLIC_API_SCHEMA"), src.indexOf("] as const;"));
  const names = [...body.matchAll(/^ {4}name: "([^"]+)",$/gm)].map((m) => m[1]);
  assert.ok(names.length > 50);
  assert.deepEqual([...PUBLIC_HELP_NAMES], names);
});

test("agent-help: short and lower-case names resolve to the public entries", () => {
  assert.deepEqual(resolveHelpName("handOff"), ["TaskSpace.handOff"]);
  assert.deepEqual(resolveHelpName("waitForControl"), ["TaskSpace.waitForControl"]);
  assert.deepEqual(resolveHelpName("task.handOff"), ["TaskSpace.handOff"]);
  assert.deepEqual(resolveHelpName("page.goto"), ["Page.goto"]);
  assert.deepEqual(resolveHelpName("goto"), ["Page.goto"]);
  assert.deepEqual(resolveHelpName("press"), ["Page.press", "Page.keyboard.press"]);
  assert.deepEqual(resolveHelpName("TaskSpace.handOff"), ["TaskSpace.handOff"]);
  assert.deepEqual(resolveHelpName("taskSpace"), ["taskSpace"]);
  assert.deepEqual(resolveHelpName("nope"), []);
});

test("agent-help: help() wrapper passes full names to the SDK help, except for callable legacy globals", () => {
  const calls = [];
  const target = { help: (...n) => (calls.push(n), "ok"), click: () => {} };
  installHelpAliases(target);
  installHelpAliases(target); // idempotent
  target.help("handOff");
  target.help("press");
  target.help("nope");
  target.help();
  target.help("legacy", "click");
  target.help("click"); // a legacy global helper: the SDK answers it itself (hidden from default help)
  assert.deepEqual(calls, [["TaskSpace.handOff"], ["Page.press", "Page.keyboard.press"], ["nope"], [], ["legacy", "click"], ["click"]]);
});

test("agent-help: ~ and relative paths expand, absolute paths stay", () => {
  assert.equal(expandPath("~"), homedir());
  assert.equal(expandPath("~/shots/a.png"), join(homedir(), "shots", "a.png"));
  assert.equal(expandPath("a.png"), resolve(process.cwd(), "a.png"));
  assert.equal(expandPath("/tmp/a.png"), "/tmp/a.png");
  assert.equal(expandPath(""), "");
  assert.equal(expandPath(undefined), undefined);
});

test("agent-help: Page, Download and FileChooser methods receive expanded paths", async () => {
  const seen = {};
  class Download { saveAs(p) { seen.saveAs = p; } }
  class FileChooser { setFiles(p) { seen.setFiles = p; } }
  class Page {
    screenshot(o) { seen.screenshot = o; }
    fetch(url, o) { seen.fetch = o; }
    setInputFiles(sel, p) { seen.input = p; }
    async waitForEvent() { return new Download(); }
    async waitForFileChooser() { return new FileChooser(); }
  }
  patchPagePaths(Page.prototype);
  patchPagePaths(Page.prototype);
  const page = new Page();
  page.screenshot();
  assert.equal(seen.screenshot, undefined, "no options stays no options");
  page.screenshot({ path: "~/a.png", fullPage: true });
  page.fetch("https://x", { saveAs: "out.bin" });
  page.setInputFiles("#f", ["~/a.txt", "/abs/b.txt"]);
  (await page.waitForEvent("download")).saveAs("~/d.zip");
  (await page.waitForFileChooser()).setFiles("c.txt");
  assert.deepEqual(seen.screenshot, { path: join(homedir(), "a.png"), fullPage: true });
  assert.deepEqual(seen.fetch, { saveAs: resolve("out.bin") });
  assert.deepEqual(seen.input, [join(homedir(), "a.txt"), "/abs/b.txt"]);
  assert.equal(seen.saveAs, join(homedir(), "d.zip"));
  assert.equal(seen.setFiles, resolve("c.txt"));
});

test("agent-help: waitForControl timeout says the ownership and what to do; onTimeout: 'return' returns state", async () => {
  const passed = [];
  let free = false;
  class TaskSpace {
    constructor() { this.spaceId = 4; }
    async waitForControl(o) {
      passed.push(o);
      if (o && "onTimeout" in o) throw new TypeError("unknown option onTimeout");
      if (!free) throw new Error(`task.waitForControl timed out after ${o?.timeout ?? 600000}ms`);
    }
  }
  patchTaskPrototype(TaskSpace.prototype);
  globalThis.listTaskSpaces = async () => [{ id: 4, ownership: "agentDelegatedToUser" }];
  try {
    const task = new TaskSpace();
    await assert.rejects(task.waitForControl({ timeout: 10 }), (e) => {
      assert.match(e.message, /^task\.waitForControl timed out after 10ms\. ownership: agentDelegatedToUser\. btwin: the user has control of task space 4\. Do not take control back\./);
      assert.equal(e.ownership, "agentDelegatedToUser");
      assert.equal(e.spaceId, 4);
      assert.equal(e.control, "user");
      return true;
    });
    assert.deepEqual(await task.waitForControl({ timeout: 10, onTimeout: "return" }), { control: "user", ownership: "agentDelegatedToUser", spaceId: 4 });
    assert.deepEqual(passed.at(-1), { timeout: 10 }, "onTimeout is not passed to the SDK");
    free = true;
    globalThis.listTaskSpaces = async () => [{ id: 4, ownership: "agent" }];
    assert.equal(await task.waitForControl(), undefined, "default form still resolves to undefined");
    assert.deepEqual(await task.waitForControl({ onTimeout: "return" }), { control: "agent", ownership: "agent", spaceId: 4 });
    await assert.rejects(task.waitForControl({ onTimeout: "later" }), TypeError);
  } finally {
    delete globalThis.listTaskSpaces;
  }
});

test("task.handOff({ message, wait }): validates options, parks the message for one call, waits when asked", async () => {
  const { takeHandOffMessage } = await import("../dist/handoff-message.js");
  const seen = [];
  const waits = [];
  class TaskSpace {
    constructor() { this.spaceId = 9; }
    async handOff() { seen.push(takeHandOffMessage()); }
    async waitForControl(o) { waits.push(o); }
  }
  patchTaskPrototype(TaskSpace.prototype);
  globalThis.listTaskSpaces = async () => [{ id: 9, ownership: "agent" }];
  try {
    const task = new TaskSpace();
    assert.equal(await task.handOff(), undefined);
    assert.equal(await task.handOff({ message: "  Sign in to the bank  " }), undefined);
    assert.deepEqual(seen, [undefined, "Sign in to the bank"]);
    assert.equal(takeHandOffMessage(), undefined, "cleared after the call");
    await assert.rejects(task.handOff({ text: "x" }), /unknown option text/);
    await assert.rejects(task.handOff({ message: 3 }), TypeError);
    await assert.rejects(task.handOff({ wait: -1 }), TypeError);
    await assert.rejects(task.handOff("x"), TypeError);
    const r = await task.handOff({ message: "m", wait: 1234 });
    assert.deepEqual(waits.at(-1), { timeout: 1234, interval: 1000 }, "the wrapped waitForControl gets the timeout");
    assert.deepEqual(r, { control: "agent", ownership: "agent", spaceId: 9 });
  } finally {
    delete globalThis.listTaskSpaces;
  }
});
