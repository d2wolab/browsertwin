/**
 * The viewer page (inline HTML + JS, no external resources).
 * @module
 */

export const PAGE_HTML = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>wwt-lite viewer</title>
<style>
:root { color-scheme: light dark; --bd: #8884; --agent: #f76707; --user: #2f9e44; }
body { font: 13px system-ui, sans-serif; margin: 0; display: grid; grid-template-columns: 1fr 360px; height: 100vh; }
main { overflow: auto; padding: 8px; }
aside { border-left: 1px solid var(--bd); overflow: auto; padding: 8px; font-family: ui-monospace, monospace; font-size: 11px; }
#grid { display: flex; flex-wrap: wrap; gap: 8px; }
.card { border: 2px solid var(--bd); border-radius: 6px; padding: 6px; width: 330px; }
.card.agent { border-color: var(--agent); } .card.agentDelegatedToUser { border-color: var(--user); }
.card img { width: 320px; background: #0003; min-height: 60px; display: block; cursor: pointer; }
.card .meta { display: flex; justify-content: space-between; gap: 4px; margin: 4px 0; }
.badge { padding: 0 4px; border-radius: 3px; background: var(--bd); }
.pending { color: #e03131; font-weight: bold; }
button { font: inherit; margin: 1px; }
#mainwrap { margin-top: 10px; border: 1px solid var(--bd); padding: 6px; display: none; }
#mainwrap:focus { outline: 2px solid var(--agent); }
#main { max-width: 100%; cursor: crosshair; display: block; user-select: none; }
.tabs { margin: 2px 0; } .tabs button { max-width: 300px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tabs button.front { font-weight: bold; }
#text { width: 60%; }
</style></head><body>
<main>
  <div><b>wwt-lite viewer</b> <span id="status">connecting…</span> <button id="refresh">Refresh</button></div>
  <div id="grid"></div>
  <div id="mainwrap" tabindex="0">
    <div class="meta"><span id="maintitle"></span><span id="mainstat"></span></div>
    <img id="main" draggable="false" alt="">
    <div>Input: click the screen, then press keys. Type composed (e.g. Korean) text in the box below and press Enter (only committed characters are sent).
      <input id="text" placeholder="Send committed text"> <button id="close">Close</button></div>
  </div>
</main>
<aside><div><b>Notices</b></div><div id="log"></div></aside>
<script>
"use strict";
const base = location.pathname;
const $ = (s) => document.querySelector(s);
const spaces = new Map();      // id -> HostSpace
const thumbs = new Map();      // spaceId -> streamId
const streams = new Map();     // streamId -> { spaceId, kind, img, frames, lagSum }
let mainSpace = null;
let mainStream = null;

async function rpc(method, params = {}) {
  const r = await fetch(base + "rpc", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method, params }) });
  const j = await r.json();
  if (j.error) { log("error " + method + ": " + j.error.message); throw new Error(j.error.message); }
  return j.result;
}
function log(text) {
  const d = document.createElement("div");
  d.textContent = new Date().toLocaleTimeString() + " " + text;
  $("#log").prepend(d);
  while ($("#log").childElementCount > 300) $("#log").lastChild.remove();
}
function front(s) { return s.realActiveTargetId || s.activeTargetId || (s.tabs[0] && s.tabs[0].targetId); }

function render(s) {
  let card = document.getElementById("space-" + s.id);
  if (!card) {
    card = document.createElement("div");
    card.id = "space-" + s.id;
    card.innerHTML = '<div class="meta"><b class="name"></b><span class="badge own"></span></div>' +
      '<img class="thumb" alt="">' +
      '<div class="meta"><span class="state"></span><span class="pend"></span></div>' +
      '<div class="tabs"></div>' +
      '<div><button data-a="big">Enlarge</button><button data-a="take">Take over</button><button data-a="give">Give back (done)</button>' +
      '<button data-a="show">Show window</button><button data-a="ack">Acknowledge resume</button></div>';
    card.addEventListener("click", (e) => {
      const a = e.target.dataset && e.target.dataset.a;
      const id = Number(card.id.slice(6));
      if (e.target.classList.contains("thumb") || a === "big") return openMain(id);
      if (a === "take") rpc("ownership.takeOver", { spaceId: id });
      if (a === "give") rpc("ownership.giveBack", { spaceId: id }).then((r) => log("giveBack waiters=" + r.waiters));
      if (a === "show") rpc("window.show", { spaceId: id });
      if (a === "ack") rpc("control.ack", { spaceId: id });
      if (e.target.dataset && e.target.dataset.t) rpc("tabs.activate", { spaceId: id, targetId: e.target.dataset.t });
    });
    $("#grid").append(card);
  }
  card.className = "card " + s.ownership;
  card.querySelector(".name").textContent = "#" + s.id + " " + s.name + (s.createdBy === "user" ? " (user window)" : "");
  card.querySelector(".own").textContent = s.ownership + (s.reason ? "/" + s.reason : "");
  card.querySelector(".state").textContent = (s.minimized ? "[minimized] " : "") + (s.stateText || "");
  card.querySelector(".pend").textContent = s.resumePending ? "resume pending" : "";
  card.querySelector(".pend").className = "pend" + (s.resumePending ? " pending" : "");
  const tabs = card.querySelector(".tabs");
  tabs.textContent = "";
  for (const t of s.tabs) {
    const b = document.createElement("button");
    b.dataset.t = t.targetId;
    b.textContent = (t.title || t.url || t.targetId).slice(0, 60);
    b.title = t.url;
    if (t.targetId === front(s)) b.className = "front";
    tabs.append(b);
  }
}

async function startThumb(id) {
  if (thumbs.has(id)) return;
  thumbs.set(id, "pending");
  try {
    const r = await rpc("screencast.start", { spaceId: id, maxWidth: 320, maxHeight: 240, format: "jpeg", quality: 50, fps: 1 });
    thumbs.set(id, r.streamId);
    streams.set(r.streamId, { spaceId: id, kind: "thumb", img: document.querySelector("#space-" + id + " .thumb"), frames: 0, lagSum: 0 });
  } catch { thumbs.delete(id); }
}

async function openMain(id) {
  if (mainStream) { streams.delete(mainStream); rpc("screencast.stop", { streamId: mainStream }).catch(() => {}); mainStream = null; }
  mainSpace = id;
  $("#mainwrap").style.display = "block";
  $("#maintitle").textContent = "#" + id + " " + ((spaces.get(id) || {}).name || "");
  const r = await rpc("screencast.start", { spaceId: id, maxWidth: 1280, maxHeight: 800, format: "jpeg", quality: 60, fps: 15 });
  mainStream = r.streamId;
  streams.set(r.streamId, { spaceId: id, kind: "main", img: $("#main"), frames: 0, lagSum: 0, since: performance.now() });
  $("#mainwrap").focus();
}

function onFrame(ev) {
  const st = streams.get(ev.header.streamId);
  if (!st || !st.img) { rpc("screencast.ack", { streamId: ev.header.streamId, seq: ev.header.seq }).catch(() => {}); return; }
  st.img.onload = () => {
    rpc("screencast.ack", { streamId: ev.header.streamId, seq: ev.header.seq }).catch(() => {});
    st.frames++;
    const lag = Date.now() - ev.header.ts;
    st.lagSum += lag;
    if (st.kind === "main") {
      const secs = (performance.now() - st.since) / 1000;
      $("#mainstat").textContent = "frame " + ev.header.seq + " · capture→shown " + lag + " ms · avg " + Math.round(st.lagSum / st.frames) + " ms · " + (st.frames / secs).toFixed(1) + " fps · css " + ev.header.deviceWidth + "×" + ev.header.deviceHeight + " scroll " + ev.header.scrollY;
    }
  };
  st.img.src = "data:image/jpeg;base64," + ev.jpeg;
}

function onNote(method, p) {
  if (method === "space.changed") { spaces.set(p.space.id, p.space); render(p.space); startThumb(p.space.id); return; }
  if (method === "space.closed") { spaces.delete(p.spaceId); const c = document.getElementById("space-" + p.spaceId); if (c) c.remove(); thumbs.delete(p.spaceId); log("space.closed #" + p.spaceId); return; }
  if (method === "screencast.changed") {
    if (p.ended) { streams.delete(p.streamId); for (const [k, v] of thumbs) if (v === p.streamId) thumbs.delete(k); }
    log("screencast.changed " + JSON.stringify(p)); return;
  }
  if (method === "control.returned" && p.waiters === 0) log("resume signal: Space #" + p.spaceId + " (waiters 0) → the app sends control.ack after resuming");
  if (method === "dialog.opened") log("JS dialog (" + p.type + "): " + p.message + " → answer it with Show window");
  log(method + " " + JSON.stringify(p));
}

// ---- input on the main view (image pixels; the daemon converts to CSS px)
function pos(e) { const img = $("#main"); return { x: e.offsetX * img.naturalWidth / img.clientWidth, y: e.offsetY * img.naturalHeight / img.clientHeight }; }
function mods(e) { return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0); }
const BTN = ["left", "middle", "right"];
let lastMove = 0;
const mainImg = $("#main");
mainImg.addEventListener("mousedown", (e) => { e.preventDefault(); $("#mainwrap").focus(); if (!mainStream) return; const p = pos(e); rpc("input.mouse", { streamId: mainStream, type: "mousePressed", x: p.x, y: p.y, button: BTN[e.button] || "left", clickCount: e.detail || 1, modifiers: mods(e) }).catch(() => {}); });
mainImg.addEventListener("mouseup", (e) => { if (!mainStream) return; const p = pos(e); rpc("input.mouse", { streamId: mainStream, type: "mouseReleased", x: p.x, y: p.y, button: BTN[e.button] || "left", clickCount: e.detail || 1, modifiers: mods(e) }).catch(() => {}); });
mainImg.addEventListener("mousemove", (e) => { if (!mainStream || Date.now() - lastMove < 40) return; lastMove = Date.now(); const p = pos(e); rpc("input.mouse", { streamId: mainStream, type: "mouseMoved", x: p.x, y: p.y, button: e.buttons & 1 ? "left" : "none", clickCount: 0, modifiers: mods(e) }).catch(() => {}); });
mainImg.addEventListener("wheel", (e) => { e.preventDefault(); if (!mainStream) return; const p = pos(e); rpc("input.wheel", { streamId: mainStream, x: p.x, y: p.y, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: mods(e) }).catch(() => {}); }, { passive: false });
mainImg.addEventListener("contextmenu", (e) => e.preventDefault());
const wrap = $("#mainwrap");
function key(e, type) {
  if (e.target === $("#text") || !mainStream) return;
  if (e.isComposing || e.keyCode === 229) return; // IME: use the text box (committed text only)
  e.preventDefault();
  const params = { streamId: mainStream, type, key: e.key, code: e.code, modifiers: mods(e) };
  if (type === "keyDown" && e.key.length === 1 && !(e.ctrlKey || e.metaKey)) params.text = e.key;
  if (type === "keyDown" && !params.text) params.type = "rawKeyDown";
  rpc("input.key", params).catch(() => {});
}
wrap.addEventListener("keydown", (e) => key(e, "keyDown"));
wrap.addEventListener("keyup", (e) => key(e, "keyUp"));
$("#text").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.isComposing || !mainStream) return;
  const t = $("#text").value; if (!t) return;
  rpc("input.text", { streamId: mainStream, text: t }).then(() => { $("#text").value = ""; }).catch(() => {});
});
$("#close").addEventListener("click", () => { if (mainStream) rpc("screencast.stop", { streamId: mainStream }).catch(() => {}); streams.delete(mainStream); mainStream = null; $("#mainwrap").style.display = "none"; });

async function refresh() {
  const r = await rpc("spaces.list");
  $("#status").textContent = r.version + " · Space " + r.spaces.length;
  for (const s of r.spaces) { spaces.set(s.id, s); render(s); startThumb(s.id); }
}
$("#refresh").addEventListener("click", refresh);

const es = new EventSource(base + "events");
es.onmessage = (m) => { const ev = JSON.parse(m.data); if (ev.kind === "frame") onFrame(ev); else onNote(ev.method, ev.params); };
es.onerror = () => { $("#status").textContent = "disconnected"; };
rpc("spaces.subscribe", {}).catch(() => {});
refresh().then(() => rpc("spaces.list").then((r) => { for (const s of r.spaces) if (s.resumePending) log("resume pending at start: Space #" + s.id); }));
</script></body></html>`;
