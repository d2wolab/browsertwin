/**
 * Contract adapter for the reference fakes (FakeSdkHost over FakeMux over FakeChrome).
 * Each `connect` is one simulated script process (an in-process SdkProxy stand-in).
 * `runScript` forks a real child process (test/contract/fake-script-host.mjs) that
 * hosts its own FakeSdkHost, so ppid/dispose behave like a real script process.
 */
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FakeSdkHost, createFakeSdkRuntime } from "@wwt/protocol/testing";

const here = dirname(fileURLToPath(import.meta.url));
let counter = 0;

export default {
  name: "fake",
  async available() {
    return true;
  },
  async setup() {
    const host = new FakeSdkHost();
    const dir = mkdtempSync(join(tmpdir(), "wwt-contract-"));
    return { host, dir };
  },
  async connect(env, label = "client") {
    return createFakeSdkRuntime(env.host, `${label}-${++counter}`, { pid: process.pid });
  },
  async disconnect(env, rt) {
    await rt.close();
  },
  async createUserSpace(env, name) {
    return env.host.createUserSpace(name, "https://example.test/user");
  },
  chromeCommands(env) {
    return env.host.chrome.log.map((c) => ({ method: c.method, sessionId: c.sessionId }));
  },
  async runScript(env, source, { sdkPath } = {}) {
    const file = join(env.dir, `run-${++counter}.mjs`);
    writeFileSync(file, source);
    const args = [file, ...(sdkPath ? ["--sdk", sdkPath] : [])];
    const child = fork(join(here, "..", "fake-script-host.mjs"), args, { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const code = await new Promise((resolve) => child.on("exit", (c) => resolve(c ?? 1)));
    return { code, stdout, stderr };
  },
  async teardown(env) {
    rmSync(env.dir, { recursive: true, force: true });
  },
};
