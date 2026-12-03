/**
 * Development daemon: the real IPC server and runner around a FakeSdkHost (no Chrome).
 * The real composition replaces this. Usage:
 * `node dist/runner/dev-main.js [--server-name=<name>]`. Prints `wwt-browserd ready <pid>` when listening.
 *
 * @module
 */

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { DEFAULT_SERVER_NAME } from "@wwt/protocol";
import { FakeSdkHost } from "@wwt/protocol/testing";

import { startRunnerDaemon } from "./daemon.js";

/** Runs the dev daemon until `shutdown` or a signal. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const nameArg = argv.find((a) => a.startsWith("--server-name="));
  const serverName = nameArg ? nameArg.slice("--server-name=".length) : DEFAULT_SERVER_NAME;
  const host = new FakeSdkHost();
  let daemon: Awaited<ReturnType<typeof startRunnerDaemon>> | undefined;
  const stop = (): void => {
    void (daemon?.close() ?? Promise.resolve()).finally(() => process.exit(0));
  };
  try {
    daemon = await startRunnerDaemon({
      host,
      serverName,
      version: "0.0.0-dev",
      onShutdown: stop,
      runner: { spaceCount: () => host.list().length },
      log: (line) => process.stderr.write(`[wwt-browserd] ${line}\n`),
    });
  } catch (error) {
    process.stderr.write(`wwt-browserd: ${(error as Error).message}\n`);
    return 1;
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stdout.write(`wwt-browserd ready ${process.pid}\n`);
  await new Promise<void>(() => {});
  return 0;
}

const invokedDirectly = !!process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) process.exitCode = await main();
