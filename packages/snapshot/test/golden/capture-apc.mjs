// Captures raw Page.getAnnotatedPageContent payloads for the golden pages with our Chrome,
// at the viewport size recorded in the golden (golden `title` = "<innerWidth>x<innerHeight>").
// Output: test/golden/apc/<page>.json { port, viewport, content(base64) } for offline render tests.
// usage: node test/golden/capture-apc.mjs [page ...]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "../lib/chrome.mjs";
import { startServer } from "../lib/server.mjs";
import { GOLDEN_PAGES, emulateViewport } from "../lib/golden.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pages = process.argv.slice(2).length ? process.argv.slice(2) : GOLDEN_PAGES;
const outDir = path.join(here, "apc");
fs.mkdirSync(outDir, { recursive: true });
const srv = await startServer(path.join(here, "..", "fixtures"));
const C = await launchChrome();
try {
  for (const name of pages) {
    const golden = JSON.parse(fs.readFileSync(path.join(here, "compat", `${name}.json`), "utf8"));
    const page = await C.newPage(null);
    const viewport = await emulateViewport(C.cdp, page.sessionId, golden.title);
    await C.navigate(page.sessionId, `${srv.origin}/${name}.html`, 1500);
    const r = await C.cdp("Page.getAnnotatedPageContent", {}, page.sessionId);
    fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify({ port: srv.port, viewport, content: r.content }) + "\n");
    await C.cdp("Target.closeTarget", { targetId: page.targetId });
    console.log(name, viewport, r.content.length);
  }
} finally {
  await C.close();
  await srv.close();
}
