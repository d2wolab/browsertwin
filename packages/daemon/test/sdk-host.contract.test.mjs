/**
 * Native contract suite (test/contract/suite.mjs, 12 items) against the real
 * SdkHost over FakeMux + FakeChrome + FakeExtensionBridge.
 * Run: npm test -w @wwt/daemon -- --test-name-pattern="sdk-host"
 */
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { defineContractSuite } from "../../../test/contract/suite.mjs";
import { connect, makeHost } from "./sdk-host-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
let counter = 0;

for (const withBridge of [true, false]) {
  defineContractSuite({
    name: withBridge ? "sdk-host+bridge" : "sdk-host-nobridge",
    async available() {
      return true;
    },
    async setup() {
      const env = await makeHost({ bridge: withBridge });
      env.dir = mkdtempSync(join(tmpdir(), "wwt6-contract-"));
      return env;
    },
    async connect(env, label = "client") {
      return connect(env.host, label);
    },
    async disconnect(env, rt) {
      await rt.close();
    },
    async createUserSpace(env, name) {
      const t = env.chrome.openWindow("https://example.test/user");
      env.chrome.navigate(t.targetId, "https://example.test/user");
      await new Promise((r) => setTimeout(r, 20));
      await env.host.settle();
      const space = env.host.store.spaceOfTarget(t.targetId);
      space && (env.host.store.record(space.id).name = name);
      return space.id;
    },
    chromeCommands(env) {
      return env.chrome.log.map((c) => ({ method: c.method, sessionId: c.sessionId }));
    },
    async runScript(env, source, { sdkPath } = {}) {
      const file = join(env.dir, `run-${++counter}.mjs`);
      writeFileSync(file, source);
      const child = fork(join(here, "sdk-script-host.mjs"), [file, ...(sdkPath ? ["--sdk", sdkPath] : [])], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      const code = await new Promise((resolve) => child.on("exit", (c) => resolve(c ?? 1)));
      return { code, stdout, stderr };
    },
    async teardown(env) {
      await env.host.dispose();
      rmSync(env.dir, { recursive: true, force: true });
    },
  });
}
