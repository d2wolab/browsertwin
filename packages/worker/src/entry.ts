/**
 * Script process entry point. The daemon forks this file with
 * `serialization: 'advanced'`; argv: `--sdk <index.js>`.
 * @module
 */

import { startWorker } from "./worker-main.js";

const index = process.argv.indexOf("--sdk");
const sdkPath = index >= 0 ? process.argv[index + 1] : undefined;

if (typeof process.send !== "function") {
  console.error("wwt worker entry must be started with an IPC channel (child_process.fork).");
  process.exit(2);
}

const worker = startWorker({ sdkPath });
process.on("disconnect", () => {
  worker.proxy.failPending("The wwt daemon went away.", "BTWIN_TASK_HOST_DISCONNECTED");
  process.exit(1);
});
