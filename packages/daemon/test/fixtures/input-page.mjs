// Local input-event recorder page on an ephemeral 127.0.0.1 port (so sessions do not collide).
import http from "node:http";

export const INPUT_PAGE = `<!doctype html><html><head><meta charset=utf-8><title>input-test</title>
<style>body{margin:0;font:14px sans-serif;height:3000px} #b{position:absolute;left:400px;top:300px;width:160px;height:50px} #t{position:absolute;left:400px;top:420px;width:300px;height:30px}</style></head>
<body><button id=b>Target</button><input id=t>
<script>
window.__log = [];
const P = ['clientX','clientY','screenX','screenY','movementX','movementY','pointerType','pressure','width','height','buttons','detail','isTrusted','pointerId'];
for (const ty of ['mousemove','mousedown','mouseup','click','pointermove','pointerdown','pointerup','pointerover','mouseover','wheel','scroll','focus','keydown','keypress','keyup','input','touchstart']) {
  window.addEventListener(ty, e => {
    const o = { ty, t: Math.round(e.timeStamp * 10) / 10, tr: e.isTrusted };
    for (const k of P) if (k in e) o[k] = e[k];
    if (e.key !== undefined) { o.key = e.key; o.code = e.code; }
    if (ty === 'wheel') { o.dy = e.deltaY; o.mode = e.deltaMode; }
    if (ty === 'scroll') o.sy = scrollY;
    o.wsx = window.screenX; o.wsy = window.screenY;
    window.__log.push(o);
  }, true);
}
</script></body></html>`;

/** Starts the page; resolves `{ url, close }`. */
export function startInputPage() {
  return new Promise((resolve) => {
    const srv = http.createServer((q, s) => {
      s.writeHead(200, { "content-type": "text/html" });
      s.end(INPUT_PAGE);
    });
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      resolve({ url: `http://127.0.0.1:${port}/`, close: () => new Promise((r) => srv.close(() => r())) });
    });
  });
}

/** Button centre and text-input centre in CSS px. */
export const BUTTON = { x: 480, y: 325 };
export const TEXT_INPUT = { x: 550, y: 435 };

/** Verdict from the page log. */
export function judgeG5(log, metrics) {
  const firstDown = log.findIndex((e) => e.ty === "mousedown");
  const movesBeforeClick = log.slice(0, firstDown < 0 ? 0 : firstDown).filter((e) => e.ty === "mousemove").length;
  const pointerdowns = log.filter((e) => e.ty === "pointerdown");
  const keydowns = log.filter((e) => e.ty === "keydown").map((e) => e.t);
  const keyIntervals = keydowns.slice(1).map((t, i) => t - keydowns[i]);
  const keyMean = keyIntervals.length ? keyIntervals.reduce((a, b) => a + b, 0) / keyIntervals.length : 0;
  const wheels = log.filter((e) => e.ty === "wheel");
  const chromeTop = metrics.outerHeight - metrics.innerHeight;
  const offsets = log.filter((e) => e.ty === "mousemove" || e.ty === "mousedown").map((e) => e.screenY - e.clientY - e.wsy);
  const checks = {
    pressure: pointerdowns.length > 0 && pointerdowns.every((e) => e.pressure === 0.5),
    movesBeforeClick: movesBeforeClick >= 15,
    keyMean: keyMean >= 80,
    wheel100: wheels.length > 0 && wheels.every((e) => Math.abs(e.dy) % 100 === 0),
    windowTop: offsets.length > 0 && offsets.every((o) => o >= chromeTop - 16 && o <= chromeTop),
    hasFocus: metrics.hasFocus === true,
    trusted: log.length > 0 && log.every((e) => e.tr === true),
  };
  return {
    pass: Object.values(checks).every(Boolean),
    checks,
    values: {
      pressure: [...new Set(pointerdowns.map((e) => e.pressure))],
      movesBeforeClick,
      keyMean: Math.round(keyMean * 10) / 10,
      wheelDy: wheels.map((e) => e.dy),
      chromeTop,
      offsets: [...new Set(offsets)],
      hasFocus: metrics.hasFocus,
      events: log.length,
    },
  };
}
