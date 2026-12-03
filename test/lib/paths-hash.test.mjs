// The tray (apps/menubar/src/paths.rs) and the daemon (packages/protocol/src/paths.ts) name the Windows pipe the same
// way: the values the Rust test `pipe_name_matches_the_daemon` expects come from the daemon's own functions (once the tray used HOME on Windows and the daemon USERPROFILE, so they missed each other).
import test from "node:test";
import assert from "node:assert/strict";
import { userHash, socketPath } from "../../packages/protocol/dist/paths.js";

test("the daemon's pipe name for a fixed user and home is the one the tray's test expects", () => {
  const p = { platform: "win32", env: { HOME: "C:\\tmp\\home" }, homedir: "C:\\Users\\Kim", username: "Kim", exists: () => false };
  assert.equal(userHash(p), "06ea4563d8e7");
  assert.equal(socketPath(p, "default"), "\\\\.\\pipe\\wwt-lite-06ea4563d8e7-default");
});
