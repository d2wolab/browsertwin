#!/usr/bin/env node
/**
 * `wwt-viewer` — host API viewer for manual checks.
 *
 *   node tools/viewer/dist/cli.js [--server-name=<name>] [--port=<n>] [--list] [--no-launch]
 *
 * Default: connects to the daemon (starting it through the CLI's discovery if needed),
 * serves the viewer page on 127.0.0.1 and prints its URL (open it yourself).
 * `--list`: prints Spaces and then every notification as JSON lines (no page, no frames).
 *
 * @module
 */

import { HostApiClient } from "@wwt/hostapi-client";

import { startViewer } from "./server.js";

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : "";
}

async function main(): Promise<void> {
  const serverName = arg("server-name") || undefined;
  const api = await HostApiClient.connect({ serverName, version: "viewer", launch: arg("no-launch") === undefined });
  api.onClose(() => {
    process.stderr.write("daemon connection closed\n");
    process.exit(1);
  });
  await api.call("spaces.subscribe", {});
  if (arg("list") !== undefined) {
    const list = await api.call("spaces.list", {});
    process.stdout.write(JSON.stringify(list) + "\n");
    const names = ["space.changed", "space.closed", "control.changed", "control.returned", "dialog.opened", "download.started", "setup.completed"] as const;
    for (const n of names) api.on(n, (p) => process.stdout.write(JSON.stringify({ method: n, params: p }) + "\n"));
    return;
  }
  const port = arg("port");
  const viewer = await startViewer({ client: api, port: port ? Number(port) : undefined });
  process.stdout.write(`viewer: ${viewer.url}\n(loopback only; the URL carries a one-time token — do not share it)\n`);
  const stop = async () => {
    await viewer.close();
    api.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}

main().catch((error) => {
  process.stderr.write(`wwt-viewer: ${(error as Error).message}\n`);
  process.exit(1);
});
