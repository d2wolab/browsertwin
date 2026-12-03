// A second daemon for the same server name must not break the first one's token.
import test from "node:test";
import assert from "node:assert/strict";

import { FakeSdkHost } from "@wwt/protocol/testing";
import { socketPath, tokenFile } from "@wwt/protocol";
import { startRunnerDaemon } from "../dist/runner/daemon.js";
import { startTestDaemon, sdkEntry } from "./runner-helpers.mjs";

test("runner: a second daemon that loses the pipe leaves the running daemon's token file intact", async () => {
  const t = await startTestDaemon();
  try {
    await assert.rejects(
      startRunnerDaemon({ host: new FakeSdkHost(), serverName: t.serverName, platform: t.platform, version: "x", sdkPath: sdkEntry }),
    );
    const { IpcClient } = await import("../../cli/dist/client.js");
    const client = await IpcClient.connectPatiently(socketPath(t.platform, t.serverName), tokenFile(t.platform, t.serverName), "t");
    client.close();
  } finally {
    await t.daemon.close();
  }
});
