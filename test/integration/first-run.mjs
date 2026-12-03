/**
 * First real run (milestone D4, minimal form): the composed daemon on a real Chrome.
 * `wwt-browser nodejs` reads a script from stdin: taskSpace → page.goto (local fixture page)
 * → page.snapshot → page.evaluate, and prints the results.
 *
 *   node test/integration/first-run.mjs [--keep-data]
 *
 * Takes the real-browser lock, uses a temporary WWT_DATA_ROOT (so a temporary Chrome profile),
 * a unique server name and small windows; shuts the daemon down and removes the folder at the end.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { startFixtureServer } from "../corpus/fixture-server.mjs";
import { withRealBrowserLock } from "../lib/realbrowser-lock.mjs";
import { cliEnv, runWwt, shutdownDaemon } from "./lib/wwt.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

await withRealBrowserLock({ owner: "first-run", timeoutMs: 10 * 60_000 }, async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "wwt11-first-"));
  const serverName = `wwt11-first-${process.pid}`;
  const env = cliEnv({ dataRoot });
  const srv = await startFixtureServer();
  try {
    const script = `
const task = await taskSpace("wwt11 first run");
const page = task.page("p1");
await page.goto(${JSON.stringify(srv.url("/index.html"))});
console.log("space", task.spaceId, "page", page.label, "url", await page.url());
console.log(await page.snapshot());
console.log("evaluate:", JSON.stringify(await page.evaluate(() => ({ title: document.title, links: document.links.length, ua: navigator.userAgent, webdriver: navigator.webdriver }))));
await task.close?.();
`;
    const t0 = Date.now();
    const r = await runWwt(["--server-name=" + serverName, "nodejs"], { stdin: script, env, timeoutMs: 120_000 });
    process.stdout.write(`--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}\n--- exit ${r.code} in ${Date.now() - t0} ms ---\n`);
    process.exitCode = r.code === 0 && /evaluate:/.test(r.stdout) ? 0 : 1;
  } finally {
    await shutdownDaemon(serverName, env);
    await srv.close();
    if (!process.argv.includes("--keep-data")) {
      for (let i = 0; i < 10; i++) {
        try {
          rmSync(dataRoot, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    }
  }
});
void repo;
