/**
 * Local fixture server shared by the corpus, diff and integration tests.
 * Serves fixed pages from `test/corpus/pages/*.html` plus a few dynamic endpoints.
 * No login pages, no external requests.
 *
 *   const srv = await startFixtureServer();   // 127.0.0.1:<random port>
 *   srv.url("/index.html"); await srv.close();
 *
 * Dynamic endpoints: /search?q=…  (GET form results), /slow?ms=N, /hang (never answers),
 * /file.csv (attachment), /count (hit counter, JSON), /blocked.png (counts hits in /hits).
 */
import http from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PAGES = join(dirname(fileURLToPath(import.meta.url)), "pages");

/** @param {{port?: number}} [opts] */
export async function startFixtureServer(opts = {}) {
  const hits = new Map();
  const hang = new Set();
  const reports = new Map();
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    hits.set(u.pathname, (hits.get(u.pathname) ?? 0) + 1);
    const send = (status, type, body, headers = {}) => { res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...headers }); res.end(body); };
    try {
      if (u.pathname === "/hang") { hang.add(res); req.on("close", () => hang.delete(res)); return; }
      if (u.pathname === "/slow") { setTimeout(() => send(200, "text/html; charset=utf-8", `<title>slow</title><p id="done">done</p>`), Number(u.searchParams.get("ms") ?? 500)); return; }
      if (u.pathname === "/search") {
        const q = u.searchParams.get("q") ?? "";
        const items = ["alpha", "alphabet", "beta", "gamma"].filter((x) => x.includes(q.toLowerCase()));
        return send(200, "text/html; charset=utf-8", `<!doctype html><title>results: ${esc(q)}</title><form method="get" action="/search"><input type="search" name="q" id="q" value="${esc(q)}"><button id="go" type="submit">검색</button></form><p id="result-count">${items.length}</p><ul id="results">${items.map((x) => `<li class="r">${x}</li>`).join("")}</ul>`);
      }
      if (u.pathname === "/file.csv") return send(200, "text/csv", "a,b\n1,2\n", { "content-disposition": 'attachment; filename="file.csv"' });
      if (u.pathname === "/blocked.png") return send(200, "image/png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
      if (u.pathname === "/report") {
        // Pages post their own measurements here: POST /report?id=X (JSON body), GET /report?id=X
        const id = u.searchParams.get("id") ?? "";
        if (req.method === "POST") {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          try { reports.set(id, JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* ignore */ }
          return send(204, "text/plain", "");
        }
        return reports.has(id) ? send(200, "application/json", JSON.stringify(reports.get(id))) : send(404, "text/plain", "no report");
      }
      if (u.pathname === "/hits") return send(200, "application/json", JSON.stringify(Object.fromEntries(hits)));
      const name = u.pathname === "/" ? "index.html" : u.pathname.slice(1);
      if (!/^[\w.-]+$/.test(name)) return send(404, "text/plain", "not found");
      send(200, name.endsWith(".html") ? "text/html; charset=utf-8" : "text/plain", await readFile(join(PAGES, name)));
    } catch { send(404, "text/plain", "not found"); }
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(opts.port ?? 0, "127.0.0.1", ok); });
  const port = server.address().port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    url: (p = "/") => `http://127.0.0.1:${port}${p}`,
    hits: (path) => hits.get(path) ?? 0,
    /** Latest JSON a page posted to /report?id=<id>, or undefined. */
    report: (id) => reports.get(id),
    /** Waits until a page has posted /report?id=<id> (optionally until `until(report)` is true). */
    async waitReport(id, { timeoutMs = 15000, until } = {}) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const r = reports.get(id);
        if (r !== undefined && (!until || until(r))) return r;
        await new Promise((ok) => setTimeout(ok, 100));
      }
      return undefined;
    },
    pages: () => readdir(PAGES),
    close: () => new Promise((ok) => { for (const r of hang) r.destroy(); server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("fixture-server.mjs")) {
  const port = Number(process.argv[2] ?? 0);
  const srv = await startFixtureServer({ port });
  console.log(`fixture server on ${srv.origin} (Ctrl-C to stop)`);
}
