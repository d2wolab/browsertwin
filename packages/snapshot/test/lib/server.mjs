// Static fixture server. "__PORT__" in HTML is replaced with the actual port.
// /gen/big?n=1500 generates n rows of link + button + input (3n interactive elements).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

export function bigPage(n) {
  let rows = "";
  for (let i = 0; i < n; i++) rows += `<div class="row"><a href="/item/${i}">Link ${i}</a> <button>Btn ${i}</button> <input name="f${i}" value="v${i}"></div>\n`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>big ${n}</title></head><body>\n${rows}</body></html>`;
}

/**
 * A wiki-article-like page (local, generated): headings, paragraphs with many inline links, infobox and data
 * tables, link lists, a reference list. `n` sections of about 120 elements each (n=100 ≈ 12k elements, ≈ 3k links).
 */
export function wikiPage(n) {
  const w = (s, i) => `${s} ${i}`;
  let body = `<div id="mw-navigation"><ul>${Array.from({ length: 30 }, (_, i) => `<li><a href="/nav/${i}">Menu ${i}</a></li>`).join("")}</ul></div><main id="content"><h1>Large article ${n}</h1>`;
  body += `<table class="infobox"><caption>Infobox</caption>${Array.from({ length: 25 }, (_, i) => `<tr><th>${w("Field", i)}</th><td>${w("Value", i)} <a href="/f/${i}">link</a></td></tr>`).join("")}</table>`;
  for (let s = 0; s < n; s++) {
    body += `<section><h2 id="s${s}">Section ${s}</h2>`;
    for (let p = 0; p < 4; p++) {
      body += `<p>${Array.from({ length: 8 }, (_, k) => `Some text of the article ${s}.${p}.${k} <a href="/wiki/Topic_${s}_${p}_${k}" title="Topic ${s}.${p}.${k}">Topic ${s}.${p}.${k}</a><sup class="ref"><a href="#cite${s}_${p}">[${p + 1}]</a></sup>`).join(", ")}.</p>`;
    }
    body += `<table class="wikitable"><thead><tr><th>Year</th><th>Name</th><th>Score</th></tr></thead><tbody>${Array.from({ length: 6 }, (_, r) => `<tr><td>${1990 + r}</td><td><a href="/wiki/N${s}_${r}">Name ${s}-${r}</a></td><td>${r * 3}.${s}</td></tr>`).join("")}</tbody></table>`;
    body += `<ul>${Array.from({ length: 5 }, (_, k) => `<li><a href="/see/${s}_${k}">See also ${s}-${k}</a></li>`).join("")}</ul></section>`;
  }
  body += `<ol class="references">${Array.from({ length: n * 2 }, (_, i) => `<li id="cite${i}"><a href="#back${i}">^</a> <cite>Source ${i}</cite>, <a href="https://example.test/src/${i}">example.test/src/${i}</a>.</li>`).join("")}</ol></main>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>wiki ${n}</title><style>body{font:14px sans-serif}.infobox{float:right;width:300px}a{color:#36c}</style></head><body>${body}</body></html>`;
}

export async function startServer(roots) {
  const dirs = (Array.isArray(roots) ? roots : [roots]).map((d) => path.resolve(d));
  let port = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/gen/big") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(bigPage(Number(u.searchParams.get("n") || 1500)));
    }
    if (u.pathname === "/gen/wiki") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(wikiPage(Number(u.searchParams.get("n") || 100)));
    }
    for (const dir of dirs) {
      const f = path.join(dir, decodeURIComponent(u.pathname));
      if (!f.startsWith(dir)) break;
      let st; try { st = fs.statSync(f); } catch { continue; }
      const file = st.isDirectory() ? path.join(f, "index.html") : f;
      if (!fs.existsSync(file)) continue;
      const ext = path.extname(file);
      const type = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml" }[ext] || "application/octet-stream";
      let body = fs.readFileSync(file);
      if (ext === ".html") body = Buffer.from(body.toString("utf8").replaceAll("__PORT__", String(port)));
      res.writeHead(200, { "content-type": type });
      return res.end(body);
    }
    res.writeHead(404, { "content-type": "text/plain" }); res.end("not found");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  return { port, origin: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}
