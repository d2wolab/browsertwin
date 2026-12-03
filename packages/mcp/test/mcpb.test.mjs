import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { inflateRawSync } from "node:zlib";

import { bundleFiles, cliVersion, zip } from "../../../packaging/mcpb/build.mjs";

const require = createRequire(import.meta.url);
const { candidates } = require("../../../packaging/mcpb/server/launch.cjs");

test("mcpb launcher: installed paths per OS, optional override first, placeholder ignored", () => {
  assert.deepEqual(candidates({}, "darwin", "/Users/u"), ["/Users/u/Library/Application Support/BrowserTwin/current/btwin", "/Users/u/Library/Application Support/wwt-lite/current/wwt-browser"]);
  const win = candidates({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32", "C:\\Users\\u");
  assert.equal(win[0], "C:\\Users\\u\\AppData\\Local\\Programs\\BrowserTwin\\current\\btwin.exe");
  assert.equal(win[1], "C:\\Users\\u\\AppData\\Local\\Programs\\wwt-lite\\current\\wwt-browser.exe", "an install of 0.1.0-beta.1 not moved yet");
  assert.equal(candidates({}, "win32", "C:\\Users\\u")[0], "C:\\Users\\u\\AppData\\Local\\Programs\\BrowserTwin\\current\\btwin.exe");
  assert.equal(candidates({ BTWIN_BROWSER_BIN: "/opt/b/btwin", WWT_BROWSER_BIN: "/opt/w/wwt-browser" }, "darwin", "/Users/u")[0], "/opt/b/btwin");
  assert.equal(candidates({ WWT_BROWSER_BIN: "/opt/w/wwt-browser" }, "darwin", "/Users/u")[0], "/opt/w/wwt-browser");
  assert.equal(candidates({ WWT_BROWSER_BIN: "${user_config.wwt_browser_path}" }, "darwin", "/Users/u").length, 2);
});

test("mcpb manifest: required fields, five tools, local launcher, logo", () => {
  const files = Object.fromEntries(bundleFiles("9.9.9"));
  const m = JSON.parse(files["manifest.json"]);
  for (const k of ["manifest_version", "name", "version", "description", "author", "server"]) assert.ok(m[k], k);
  assert.equal(m.version, "9.9.9");
  assert.equal(m.server.entry_point, "server/launch.cjs");
  assert.deepEqual(m.server.mcp_config.args, ["${__dirname}/server/launch.cjs"]);
  assert.deepEqual(m.tools.map((t) => t.name), ["run_script", "snapshot", "screenshot", "run_actions", "list_spaces", "wait_for_control"]);
  assert.equal(files["icon.png"].subarray(1, 4).toString(), "PNG");
  assert.doesNotMatch(files["manifest.json"].toString(), /auto.?approv|alwaysAllow/i);
  assert.match(cliVersion(), /^\d+\.\d+\.\d+/);
});

test("mcpb zip: entries round-trip", () => {
  const entries = [["a.txt", Buffer.from("hello")], ["dir/b.json", Buffer.from("{}")]];
  const z = zip(entries);
  assert.equal(z.readUInt32LE(0), 0x04034b50);
  const end = z.length - 22;
  assert.equal(z.readUInt32LE(end), 0x06054b50);
  assert.equal(z.readUInt16LE(end + 10), 2);
  // first entry
  const nameLen = z.readUInt16LE(26);
  const size = z.readUInt32LE(18);
  assert.equal(z.subarray(30, 30 + nameLen).toString(), "a.txt");
  assert.equal(inflateRawSync(z.subarray(30 + nameLen, 30 + nameLen + size)).toString(), "hello");
});
