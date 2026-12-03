/**
 * Local chaos fixture HTTP server only (no real-service / public diagnostic sites).
 */
import http from "node:http";
import { URL } from "node:url";

const PAGES = {
  "/": `<!doctype html><html><head><title>chaos-home</title></head>
<body style="font:16px system-ui;padding:24px">
  <h1 id="title">chaos home</h1>
  <a id="to-form" href="/form">form</a>
  <a id="to-weird" href="/weird">weird</a>
  <a id="to-huge" href="/huge">huge</a>
  <a id="to-iframe" href="/iframe">iframe</a>
  <a id="to-mutate" href="/mutate">mutate</a>
  <a id="to-scroll" href="/scroll">scroll</a>
  <button id="btn">press</button>
  <input id="q" value="seed"/>
  <div id="out"></div>
  <script>
    document.getElementById('btn').onclick = () => {
      document.getElementById('out').textContent = 'clicked-' + Date.now();
    };
  </script>
</body></html>`,

  "/form": `<!doctype html><html><head><title>chaos-form</title></head>
<body style="padding:20px">
  <h1>form</h1>
  <input id="name" placeholder="name"/>
  <textarea id="bio"></textarea>
  <button id="submit">submit</button>
  <div id="status"></div>
  <script>
    document.getElementById('submit').onclick = () => {
      document.getElementById('status').textContent =
        'ok:' + document.getElementById('name').value.length;
    };
  </script>
</body></html>`,

  "/weird": `<!doctype html><html><head><title>chaos-weird</title></head>
<body>
  <div id="host"></div>
  <script>
    const host = document.getElementById('host');
    const shadow = host.attachShadow({mode:'open'});
    shadow.innerHTML = '<button id="inner">shadow-btn</button><span id="lab">lab</span>';
    const canvas = document.createElement('canvas');
    canvas.width = 200; canvas.height = 80; canvas.id = 'cv';
    document.body.appendChild(canvas);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#246'; ctx.fillRect(0,0,200,80);
  </script>
</body></html>`,

  "/huge": (() => {
    const rows = Array.from({ length: 400 }, (_, i) => `<div class="row" data-i="${i}">row-${i} <button class="b">b${i}</button></div>`).join("\n");
    return `<!doctype html><html><head><title>chaos-huge</title>
<style>.row{padding:4px;border-bottom:1px solid #ddd}</style></head>
<body><h1>huge</h1>${rows}</body></html>`;
  })(),

  "/iframe": `<!doctype html><html><head><title>chaos-iframe</title></head>
<body>
  <h1>outer</h1>
  <iframe id="f1" src="/form" width="480" height="240"></iframe>
  <iframe id="f2" src="/weird" width="480" height="200"></iframe>
</body></html>`,

  "/mutate": `<!doctype html><html><head><title>chaos-mutate</title></head>
<body>
  <h1>mutate</h1>
  <div id="slot"><button id="live">live</button></div>
  <script>
    setInterval(() => {
      const s = document.getElementById('slot');
      s.innerHTML = '<button id="live">live-' + Date.now() + '</button>';
    }, 400);
  </script>
</body></html>`,

  "/scroll": `<!doctype html><html><head><title>chaos-scroll</title>
<style>body{margin:0}.pad{height:120vh;background:linear-gradient(#fff,#cdf)}.item{height:40px;border:1px solid #999}</style>
</head><body>
  <div class="pad"><h1 id="top">top</h1></div>
  ${Array.from({ length: 80 }, (_, i) => `<div class="item" id="i${i}">item ${i}</div>`).join("")}
  <div id="bottom">bottom</div>
</body></html>`,

  "/alert": `<!doctype html><html><head><title>chaos-alert</title></head>
<body><button id="go" onclick="alert('chaos-alert')">alert</button>
<button id="confirm" onclick="confirm('ok?')">confirm</button></body></html>`,

  "/csp": `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'">
<title>chaos-csp</title></head>
<body><h1 id="ok">csp-strict</h1><p>no scripts</p></body></html>`,
};

export function createChaosServer() {
  /** @type {'normal'|'slow'|'offline'|'flaky'|'redirect-loop'} */
  let mode = "normal";
  let hit = 0;

  const server = http.createServer(async (req, res) => {
    hit++;
    const u = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const path = u.pathname;

    if (mode === "offline") {
      res.destroy();
      return;
    }
    if (mode === "redirect-loop" && path === "/loop") {
      res.writeHead(302, { Location: "/loop" });
      res.end();
      return;
    }
    if (mode === "slow") {
      await new Promise((r) => setTimeout(r, 800 + (hit % 5) * 200));
    }
    if (mode === "flaky" && hit % 3 === 0) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("flaky");
      return;
    }

    if (path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, mode, hit }));
      return;
    }
    if (path === "/mode") {
      const next = u.searchParams.get("set");
      if (next) mode = next;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ mode }));
      return;
    }

    const body = PAGES[path];
    if (body === undefined) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("missing " + path);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(body);
  });

  return {
    server,
    get mode() {
      return mode;
    },
    setMode(m) {
      mode = m;
    },
    async listen(port = 0) {
      await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
      const addr = server.address();
      const p = typeof addr === "object" && addr ? addr.port : port;
      return { port: p, baseUrl: `http://127.0.0.1:${p}` };
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
