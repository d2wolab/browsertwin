#!/usr/bin/env node
/**
 * Real end-to-end run of the local MCP server: a small stdio MCP client starts
 * `wwt-browser mcp` (real CLI, real daemon, real Chrome) and drives a page served on
 * 127.0.0.1 only. Never touches live sites.
 *
 *   node test/mcp/e2e.mjs [--cli <wwt-browser binary>] [--mcpb <unpacked .mcpb dir>] [--out <dir>] [--keep-data]
 *
 * Default CLI is the monorepo build (`node packages/cli/dist/bin.js`). The data root is a
 * temporary folder (WWT_DATA_ROOT), so the user's profile and Spaces are untouched; the
 * daemon is shut down at the end. With --mcpb the server is started the way Claude Desktop
 * starts the extension (`node <dir>/server/launch.cjs`), with WWT_BROWSER_BIN pointing at a
 * shim that runs the CLI with `--server-name=mcp-e2e`. Writes `transcript.json` and `screenshot.png` to --out.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { shutdownDaemon } from "../integration/lib/wwt.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const out = resolve(opt("--out") ?? join(tmpdir(), `wwt-mcp-e2e-${Date.now()}`));
mkdirSync(out, { recursive: true });
const SERVER_NAME = "mcp-e2e";
const dataRoot = mkdtempSync(join(tmpdir(), "wwt-mcp-data-"));
const env = { ...process.env, WWT_DATA_ROOT: dataRoot };

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>MCP form</title>
<style>body{font:16px system-ui;margin:40px}input{font:inherit;padding:6px}#echo{margin-top:16px;color:#05a}</style></head>
<body><h1>wwt-lite MCP check</h1><label>Name <input id="name" name="name" placeholder="type here"></label>
<div id="echo">empty</div>
<label>Category <select id="category" name="category"><option value="">Choose</option><option>Kitchen</option><option>Living</option></select></label>
<h2>Products</h2><table><tbody id="list"><tr><td>Mug set</td><td>18,000</td></tr><tr><td>A5 notebook</td><td>4,500</td></tr><tr><td>Cotton rug</td><td>39,000</td></tr></tbody></table>
<h2>Notice</h2><table><tbody id="detail"><tr><th>Project amount</th><td><input id="amount" readonly value="123,450,000"> KRW</td></tr><tr><th>Budget</th><td><input id="budget" readonly></td></tr></tbody></table>
<button id="load">Load budget</button><label>Password <input type="password" id="pw" value="s3cret-pw-9"></label>
<script>document.getElementById("load").addEventListener("click",()=>setTimeout(()=>{document.getElementById("budget").value="98,000,000"},800))</script>
<script>document.getElementById("name").addEventListener("input",(e)=>{document.getElementById("echo").textContent="hello, "+e.target.value})</script>
</body></html>`;

// Two notice popups covering a button, as on some public-sector sites.
const MODAL_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Notices</title>
<style>.pop{position:fixed;inset:0;background:rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center}.pop div{background:#fff;padding:20px}</style></head>
<body><button id="target" onclick="this.textContent='clicked'">Search</button>
<div class="pop" id="notice1"><div>Notice one <p>${"The service stops tonight for an update. ".repeat(30)}</p><button class="close" onclick="this.closest('.pop').remove()">Close</button></div></div>
<div class="pop" id="notice2"><div>Notice two <button class="close" onclick="this.closest('.pop').remove()">Close</button></div></div>
</body></html>`;

const http = createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(req.url === "/modal" ? MODAL_PAGE : PAGE);
});
await new Promise((r) => http.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${http.address().port}/`;

const cli = opt("--cli");
const mcpb = opt("--mcpb");
const cliCommand = cli ? [cli] : [process.execPath, join(repo, "packages", "cli", "dist", "bin.js")];
let child;
if (mcpb) {
  const win = process.platform === "win32";
  const shim = join(dataRoot, win ? "wwt-browser-shim.cmd" : "wwt-browser-shim");
  const quoted = cliCommand.map((c) => `"${c}"`).join(" ");
  writeFileSync(shim, win ? `@echo off\r\n${quoted} --server-name=${SERVER_NAME} %*\r\n` : `#!/bin/sh\nexec ${quoted} --server-name=${SERVER_NAME} "$@"\n`, { mode: 0o755 });
  child = spawn(process.execPath, [join(resolve(mcpb), "server", "launch.cjs")], { env: { ...env, WWT_BROWSER_BIN: shim }, stdio: ["pipe", "pipe", "pipe"], shell: false });
} else {
  child = spawn(cliCommand[0], [...cliCommand.slice(1), `--server-name=${SERVER_NAME}`, "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });
}
let stderr = "";
child.stderr.on("data", (d) => (stderr += d));

let buffer = "";
const waiting = new Map();
child.stdout.on("data", (d) => {
  buffer += d;
  let at;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    const msg = JSON.parse(line); // anything that is not JSON-RPC on stdout fails the run
    waiting.get(msg.id)?.(msg);
  }
});
let nextId = 1;
const transcript = [];
function call(method, params, timeoutMs = 120_000) {
  const id = nextId++;
  const t0 = Date.now();
  return new Promise((resolveCall, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
    waiting.set(id, (msg) => {
      clearTimeout(timer);
      waiting.delete(id);
      transcript.push({ method, params, ms: Date.now() - t0, reply: redactImages(msg) });
      if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
      else resolveCall(msg.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
  });
}
function redactImages(msg) {
  return JSON.parse(JSON.stringify(msg, (k, v) => (k === "data" && typeof v === "string" && v.length > 200 ? `<${v.length} base64 chars>` : v)));
}
const text = (result) => result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

let spaceId;
try {
  const init = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wwt-mcp-e2e", version: "1" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  check("initialize", init.serverInfo.name === "wwt-lite", `protocol ${init.protocolVersion}`);
  const tools = await call("tools/list");
  check("tools/list has 5 tools", tools.tools.length === 5, tools.tools.map((t) => t.name).join(", "));
  const guide = await call("resources/read", { uri: "wwt-lite://guide" });
  check("guide resource", /end of guide/.test(guide.contents[0].text), `${guide.contents[0].text.length} chars`);

  // One batched script: open a space, load the local page, fill the field, print the result.
  const fill = await call("tools/call", {
    name: "run_script",
    arguments: {
      code: `const task = await taskSpace("mcp e2e local form");
const page = task.page("p1");
await page.goto(${JSON.stringify(url)});
await page.fill("#name", "wwt-lite");
await page.waitForFunction(() => document.getElementById("echo").textContent === "hello, wwt-lite");
console.log(JSON.stringify({ taskSpaceId: task.spaceId, page: page.label, value: await page.evaluate(() => document.getElementById("name").value), echo: await page.evaluate(() => document.getElementById("echo").textContent) }));`,
    },
  });
  const filled = JSON.parse(text(fill).trim().split("\n").find((l) => l.startsWith("{")) ?? "{}");
  spaceId = filled.taskSpaceId;
  check("run_script fills the field", !fill.isError && filled.value === "wwt-lite" && filled.echo === "hello, wwt-lite", text(fill).trim().slice(0, 200));

  const shot = await call("tools/call", { name: "screenshot", arguments: { space_id: spaceId } });
  const image = shot.content.find((c) => c.type === "image");
  if (image) writeFileSync(join(out, "screenshot.png"), Buffer.from(image.data, "base64"));
  check("screenshot returns a PNG", !shot.isError && image?.mimeType === "image/png" && Buffer.from(image.data, "base64").subarray(1, 4).toString() === "PNG", text(shot));

  const snap = await call("tools/call", { name: "snapshot", arguments: { space_id: spaceId } });
  check("snapshot", !snap.isError && /wwt-lite MCP check/.test(text(snap)), text(snap).split("\n")[0]);
  const optLine = text(snap).split("\n").find((l) => /^\s*options /.test(l)) ?? "";
  check("snapshot lists dropdown options", /options "Choose" \(selected\), "Kitchen", "Living"/.test(optLine), optLine.trim());
  const sum = await call("tools/call", { name: "snapshot", arguments: { space_id: spaceId, format: "summary" } });
  check(
    "snapshot format summary",
    !sum.isError && /^- h1 "wwt-lite MCP check"$/m.test(text(sum)) && /^- combobox "Category" #category options "Choose" \(selected\), "Kitchen", "Living"$/m.test(text(sum)) && /^- text "Name" #name value="wwt-lite"$/m.test(text(sum)),
    `${text(sum).length} chars vs tree ${text(snap).length}`,
  );

  const rows = await call("tools/call", { name: "snapshot", arguments: { space_id: spaceId, format: "list", selector: "#list tr" } });
  check(
    "snapshot format list",
    !rows.isError && JSON.stringify(rows.structuredContent) === JSON.stringify({ items: ["Mug set | 18,000", "A5 notebook | 4,500", "Cotton rug | 39,000"], total: 3 }),
    `${text(rows).length} chars vs tree ${text(snap).length}: ${JSON.stringify(rows.structuredContent)}`,
  );
  const plain = await call("tools/call", { name: "snapshot", arguments: { space_id: spaceId, format: "text" } });
  check("snapshot format text", !plain.isError && /^wwt-lite MCP check$/m.test(text(plain)) && /^Cotton rug \| 39,000$/m.test(text(plain)), JSON.stringify(text(plain).split("\n").slice(2).join(" / ")));

  // Values of read-only inputs (amounts on notice pages) come back in place; passwords never.
  const vals = await call("tools/call", { name: "snapshot", arguments: { space_id: spaceId, format: "list", selector: "#detail tr" } });
  check(
    "snapshot list reads input values in place",
    !vals.isError && JSON.stringify(vals.structuredContent?.items) === JSON.stringify(["Project amount | 123,450,000 KRW", "Budget"]),
    JSON.stringify(vals.structuredContent),
  );
  check("snapshot text reads input values in place", /^Project amount \| 123,450,000 KRW$/m.test(text(plain)), "");
  check("summary shows the read-only value", /^- text "Project amount" #amount value="123,450,000"$/m.test(text(sum)), "");
  const leaks = [text(plain), text(sum), text(vals), text(snap)].filter((t) => t.includes("s3cret-pw-9")).length;
  check("password value never appears", leaks === 0 && /^- password "Password" #pw \(value hidden\)$/m.test(text(sum)), `${leaks} outputs leak`);

  // A value filled in late: read right away (blank), then wait for digits and read again.
  const late = await call("tools/call", {
    name: "run_script",
    arguments: {
      code: `const task = await taskSpace(${spaceId});
const page = task.page("p1");
const read = (label) => page.evaluate((label) => {
  const th = [...document.querySelectorAll("th")].find((e) => e.innerText.trim() === label);
  const field = th?.nextElementSibling?.querySelector("input, textarea, select");
  return field ? field.value : th?.nextElementSibling?.innerText.trim() ?? null;
}, label);
await page.click("#load");
const before = await read("Budget");
await page.waitForFunction((label) => {
  const th = [...document.querySelectorAll("th")].find((e) => e.innerText.trim() === label);
  return /\\d/.test(th?.nextElementSibling?.querySelector("input")?.value ?? "");
}, "Budget", { timeout: 10000 });
console.log(JSON.stringify({ before, after: await read("Budget") }));`,
    },
  });
  const lateOut = JSON.parse(text(late).trim().split("\n").find((l) => l.startsWith("{")) ?? "{}");
  check("late value: blank at first, read after waitForFunction", !late.isError && lateOut.before === "" && lateOut.after === "98,000,000", text(late).trim().slice(0, 200));

  // The skill doc's modal example: the covered click names the interceptor; close the notices, then click.
  const modal = await call("tools/call", {
    name: "run_script",
    arguments: {
      code: `const task = await taskSpace(${spaceId});
const page = await task.newPage();
await page.goto(${JSON.stringify(url + "modal")});
const longCut = /…" \\(\\+\\d+ chars\\)$/m.test(String(await page.snapshot()));
let blocked = "";
try { await page.click("#target", { timeout: 1500 }); } catch (e) { blocked = String(e.message); }
for (const sel of ["#notice2 .close", "#notice1 .close"]) {
  const open = await page.evaluate((s) => !!document.querySelector(s)?.checkVisibility(), sel);
  if (open) await page.click(sel);
}
await page.click("#target");
console.log(JSON.stringify({ longCut, blocked, after: await page.evaluate(() => document.getElementById("target").textContent) }));`,
    },
  });
  const cutTo = await call("tools/call", { name: "snapshot", arguments: { space_id: spaceId, page: "p1", max_chars: 300 } });
  check("max_chars cuts the tree at a line with a hint", !cutTo.isError && /\[wwt-mcp\] snapshot cut at \d+ of \d+ characters/.test(text(cutTo)), `${text(cutTo).length} chars`);
  const modalOut = JSON.parse(text(modal).trim().split("\n").find((l) => l.startsWith("{")) ?? "{}");
  check("long notice text is cut in the snapshot", modalOut.longCut === true, "");
  check("covered click names the interceptor; closing the notices unblocks it", !modal.isError && /intercepts pointer events/.test(modalOut.blocked ?? "") && modalOut.after === "clicked", (modalOut.blocked ?? text(modal)).slice(0, 160));

  const list = await call("tools/call", { name: "list_spaces", arguments: {} });
  const mine = list.structuredContent?.spaces?.find((s) => s.id === spaceId);
  check("list_spaces shows the space with name, ownership and url", mine?.ownership === "agent" && mine?.name === "mcp e2e local form" && mine?.tabs?.some((t) => t.url === url), JSON.stringify(mine));

  const bad = await call("tools/call", { name: "run_script", arguments: { code: "throw new Error('boom from script')" } });
  check("script errors come back as tool errors", bad.isError === true && /boom from script/.test(text(bad)));

  // Hand control to the user: every tool must stop and say so, and none may take it back.
  const hand = await call("tools/call", { name: "run_script", arguments: { code: `const task = await taskSpace(${spaceId}); await task.handOff(); console.log("handed off");` } });
  check("handOff", !hand.isError && /handed off/.test(text(hand)), text(hand).trim().slice(0, 160));
  const snapUser = await call("tools/call", { name: "snapshot", arguments: { space_id: spaceId } });
  check("snapshot stops under user control", snapUser.isError === true && /under user control/.test(text(snapUser)) && /do not take control back/.test(text(snapUser)), text(snapUser).split("\n")[0]);
  const shotUser = await call("tools/call", { name: "screenshot", arguments: { space_id: spaceId } });
  check("screenshot stops under user control", shotUser.isError === true && !shotUser.content.some((c) => c.type === "image"));
  const act = await call("tools/call", { name: "run_script", arguments: { code: `const task = await taskSpace(${spaceId}); await task.page("p1").fill("#name", "agent again"); console.log("should not get here");` } });
  check("run_script returns the engine's user-control stop", act.isError === true && /[A-Z]+_TASK_SPACE_USER_IN_CONTROL/.test(text(act)) && /\[wwt-mcp\] The user has control/.test(text(act)) && !/should not get here/.test(text(act)), text(act).split("\n").slice(0, 2).join(" | "));
  const after = await call("tools/call", { name: "list_spaces", arguments: {} });
  const stillUser = after.structuredContent?.spaces?.find((s) => s.id === spaceId);
  check("the space stays with the user", stillUser?.ownership === "agentDelegatedToUser" && stillUser.tabs === undefined, stillUser?.ownership);
} catch (error) {
  check("run", false, String(error?.message ?? error));
} finally {
  child.stdin.end();
  await new Promise((r) => (child.exitCode !== null ? r() : child.once("exit", r)));
  check("server exits when stdin closes", child.exitCode === 0, `exit ${child.exitCode}`);
  await shutdownDaemon(SERVER_NAME, env).catch(() => false);
  http.close();
  writeFileSync(join(out, "transcript.json"), JSON.stringify({ url, checks, transcript, stderr }, null, 2));
  if (!argv.includes("--keep-data")) rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5 });
  console.log(`\n${checks.filter((c) => c.ok).length}/${checks.length} passed; transcript and screenshot in ${out}`);
  process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
}
