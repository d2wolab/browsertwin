/**
 * Contract adapter for the real script-process side:
 * - `connect` builds a real SdkProxy (packages/worker) and bridges its I2 messages to a
 *   FakeSdkHost in-process (what the daemon-side ScriptWorker does over the fork channel).
 * - `runScript` runs the source through the real stack: IPC server → RunnerService →
 *   ScriptPool → forked worker process (so process.ppid is the daemon = this test process).
 * Both use the same FakeSdkHost, so Spaces created by one are visible to the other.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { FakeSdkHost } from "@wwt/protocol/testing";
import { currentPlatform, socketPath, tokenFile } from "@wwt/protocol";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const sdkEntry = join(root, "dist", "sdk", "index.js");
const daemonModule = join(root, "packages", "daemon", "dist", "runner", "daemon.js");
const workerModule = join(root, "packages", "worker", "dist", "index.js");
const clientModule = join(root, "packages", "cli", "dist", "client.js");
let counter = 0;

export default {
  name: "worker",
  async available() {
    for (const file of [sdkEntry, daemonModule, workerModule, clientModule]) {
      if (!existsSync(file)) return `missing ${file}; run npm run build:sdk && npm run build`;
    }
    return true;
  },
  async setup() {
    const { startRunnerDaemon } = await import(pathToFileURL(daemonModule).href);
    const tmp = mkdtempSync(join(tmpdir(), "wwt-contract-worker-"));
    const serverName = `c${randomBytes(5).toString("hex")}`;
    const platform = { ...currentPlatform(), env: { ...process.env, WWT_DATA_ROOT: tmp } };
    const host = new FakeSdkHost();
    const daemon = await startRunnerDaemon({ host, serverName, platform, sdkPath: sdkEntry, poolSize: 1 });
    return { host, daemon, tmp, serverName, platform };
  },
  async connect(env, label = "client") {
    const { createSdkProxy } = await import(pathToFileURL(workerModule).href);
    const { SDK_METHODS } = await import("@wwt/protocol");
    const clientId = `${label}-${++counter}`;
    let proxy;
    env.host.openClient(
      clientId,
      {
        cdpMessage: (payload) => proxy.handleMessage({ type: "cdpMessage", payload }),
        cdpSendError: (message, error_code) => proxy.handleMessage({ type: "cdpSendError", message, error_code }),
      },
      { pid: process.pid },
    );
    proxy = createSdkProxy({
      send(message) {
        if (message.type === "sdkCall") {
          Promise.resolve()
            .then(() => env.host[message.method](clientId, ...message.args))
            .then(
              (value) => proxy.handleMessage({ type: "sdkResult", callId: message.callId, value }),
              (e) => proxy.handleMessage({ type: "sdkReject", callId: message.callId, message: String(e?.message ?? e), error_code: e?.error_code ?? "BTWIN_OPERATION_FAILED" }),
            );
        } else if (message.type === "cdpSend") {
          try {
            env.host.sendCDPMessage(clientId, message.payload);
          } catch (e) {
            proxy.handleMessage({ type: "cdpSendError", message: String(e?.message ?? e), error_code: e?.error_code ?? "BTWIN_CDP_SEND_FAILED" });
          }
        } else if (message.type === "selectSpace") {
          env.host.useTaskSpace(clientId, message.spaceId);
        }
      },
    });
    const rt = proxy.runtime;
    void SDK_METHODS;
    Object.defineProperty(rt, "close", { value: () => env.host.closeClient(clientId), enumerable: false, configurable: true, writable: true });
    return rt;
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
  async runScript(env, source) {
    const { IpcClient } = await import(pathToFileURL(clientModule).href);
    const client = await IpcClient.connectPatiently(socketPath(env.platform, env.serverName), tokenFile(env.platform, env.serverName), "contract");
    const runId = `run-${++counter}`;
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      client.subscribe((m) => {
        if (m.type === "stdout") stdout += m.chunk;
        else if (m.type === "stderr") stderr += m.chunk;
        else if (m.type === "exit") {
          client.close();
          resolve({ code: m.code, stdout, stderr });
        }
      });
      client.send({ type: "run", runId, code: source, cwd: process.cwd(), argv: [], tty: false });
    });
  },
  async teardown(env) {
    await env.daemon.close();
    rmSync(env.tmp, { recursive: true, force: true });
  },
};
