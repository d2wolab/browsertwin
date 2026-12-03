/**
 * Agent steps + chaos injections as wwt-browser nodejs scripts (local fixtures only).
 * API: taskSpace / useOrCreateTaskSpace / takeOverTaskSpace + Page (goto, snapshot, click, cdp, …).
 */
import { chromePid, killHard, alive, readState, writeState, runScript } from "./harness.mjs";

function esc(s) {
  return JSON.stringify(s);
}

/**
 * Shared preamble: open/resume the chaos task space and ensure a page handle.
 * Prefer taskSpace(name|id) — useOrCreateTaskSpace returns a plain locator object
 * without Page methods in this SDK build.
 */
/** Same as RecoveryManager's quickCrashMs default (30 s). */
const CRASH_LOOP_WINDOW_MS = 30_000;
let lastChromeKillAt = 0;

function openTaskPreamble() {
  return `
async function openChaos() {
  let task;
  try {
    task = await taskSpace("chaos");
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/with the user|_TASK_SPACE_USER_IN_CONTROL|NAME_IN_USE|ownership/i.test(msg)) {
      task = await taskSpace("chaos-" + Date.now());
    } else {
      throw e;
    }
  }
  let page;
  const pages = await task.pages();
  if (pages && pages.length) page = pages[0];
  else {
    const tabs = await task.tabs();
    const active = tabs.find((t) => t.active) || tabs[0];
    if (active && !active.label) page = await task.adopt(active.page);
    else page = task.page("p1");
  }
  console.log("::space::" + JSON.stringify({ spaceId: task.spaceId, ownership: task.ownership }));
  return { task, page };
}
`;
}

function resultPrint(expr) {
  return `console.log("::result::" + JSON.stringify(${expr}));`;
}

export function bootstrapScript(baseUrl) {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
await page.goto(${esc(baseUrl + "/")});
const snap = await page.snapshot();
${resultPrint(`{ ok: true, spaceId: task.spaceId, snapLen: String(snap).length, url: await page.url() }`)}
`;
}

export function agentGoto(baseUrl, path) {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
await page.goto(${esc(baseUrl + path)});
${resultPrint(`{ kind: "agent.goto", path: ${esc(path)}, url: await page.url(), spaceId: task.spaceId }`)}
`;
}

export function agentSnapshot() {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
const snap = await page.snapshot();
${resultPrint(`{ kind: "agent.snapshot", spaceId: task.spaceId, snapLen: String(snap).length }`)}
`;
}

export function agentClick() {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
try {
  await page.click("#btn");
  ${resultPrint(`{ kind: "agent.click", ok: true, sel: "#btn", spaceId: task.spaceId }`)}
} catch (e1) {
  try {
    await page.click("button");
    ${resultPrint(`{ kind: "agent.click", ok: true, sel: "button", spaceId: task.spaceId }`)}
  } catch (e2) {
    ${resultPrint(`{ kind: "agent.click", ok: false, err: String(e2 && e2.message || e2) }`)}
  }
}
`;
}

export function agentType(text) {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
try {
  await page.fill("#q", ${esc(text)});
  ${resultPrint(`{ kind: "agent.type", ok: true, sel: "#q", spaceId: task.spaceId }`)}
} catch (e1) {
  try {
    await page.fill("input", ${esc(text)});
    ${resultPrint(`{ kind: "agent.type", ok: true, sel: "input" }`)}
  } catch (e2) {
    ${resultPrint(`{ kind: "agent.type", ok: false, err: String(e2 && e2.message || e2) }`)}
  }
}
`;
}

export function agentScroll() {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
await page.mouse.wheel(0, 400);
${resultPrint(`{ kind: "agent.scroll", ok: true, spaceId: task.spaceId }`)}
`;
}

export function agentEvaluate(exprSrc) {
  // exprSrc is a JS expression string evaluated in page
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
try {
  const v = await page.evaluate(() => (${exprSrc}));
  ${resultPrint(`{ kind: "agent.evaluate", ok: true, v: String(v).slice(0, 200), spaceId: task.spaceId }`)}
} catch (e) {
  ${resultPrint(`{ kind: "agent.evaluate", ok: false, err: String(e && e.message || e) }`)}
}
`;
}

export function humanMouseScript() {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
await page.mouse.click(40, 40);
${resultPrint(`{ kind: "human.click", ok: true, spaceId: task.spaceId }`)}
`;
}

export function humanKeyScript() {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
await page.keyboard.type("a");
${resultPrint(`{ kind: "human.key", ok: true, spaceId: task.spaceId }`)}
`;
}

export function humanWheelScript() {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
await page.mouse.wheel(0, 120);
${resultPrint(`{ kind: "human.wheel", ok: true, spaceId: task.spaceId }`)}
`;
}

export function handOffScript() {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
await task.handOff();
${resultPrint(`{ kind: "human.handoff", spaceId: task.spaceId }`)}
`;
}

export function takeOverScript(spaceId) {
  const resume = spaceId
    ? `const task = await takeOverTaskSpace(${Number(spaceId)});`
    : `let task;
try { task = await taskSpace("chaos"); }
catch {
  const listed = typeof listTaskSpaces === "function" ? await listTaskSpaces() : [];
  const id = listed[0]?.spaceId ?? listed[0]?.id;
  task = id != null ? await takeOverTaskSpace(id) : await taskSpace("chaos-" + Date.now());
}`;
  return `
${resume}
${resultPrint(`{ kind: "human.takeover", spaceId: task.spaceId, ownership: task.ownership }`)}
`;
}

export function handOffBurstScript() {
  return `${openTaskPreamble()}
const { task } = await openChaos();
const id = task.spaceId;
const out = [];
await task.handOff();
out.push("handoff");
const t2 = await takeOverTaskSpace(id);
out.push("takeover:" + t2.spaceId);
await t2.handOff();
out.push("handoff2");
const t3 = await takeOverTaskSpace(id);
out.push("takeover2:" + t3.spaceId);
${resultPrint(`{ kind: "human.handoff-burst", out, spaceId: id }`)}
`;
}

export function windowBoundsScript(bounds) {
  const b = JSON.stringify(bounds);
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
let via = "page-fallback";
try {
  const win = await task.cdp("Browser.getWindowForTarget", {});
  if (win && win.windowId != null) {
    await task.cdp("Browser.setWindowBounds", { windowId: win.windowId, bounds: ${b} });
    via = "Browser.setWindowBounds";
  } else {
    throw new Error("no windowId");
  }
} catch (e) {
  await page.evaluate((b) => {
    try {
      if (b.width && b.height) window.resizeTo(b.width, b.height);
      if (b.left != null && b.top != null) window.moveTo(b.left, b.top);
    } catch {}
  }, ${b});
}
${resultPrint(`{ kind: "win.bounds", via, bounds: ${b}, spaceId: task.spaceId }`)}
`;
}

export function tabOpsScript(op, baseUrl) {
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
const op = ${esc(op)};
if (op === "create") {
  const p2 = await task.newPage();
  await p2.goto(${esc(baseUrl + "/form")});
  ${resultPrint(`{ kind: "tab.create", label: p2.label, spaceId: task.spaceId }`)}
} else {
  const tabs = await task.tabs();
  if (op === "switch" && tabs.length > 1) {
    const other = tabs.find((t) => !t.active) || tabs[tabs.length - 1];
    if (other.label) {
      const p = task.page(other.label);
      await p.bringToFront?.();
      await p.evaluate(() => 1);
    } else if (other.page) {
      const p = await task.adopt(other.page);
      await p.evaluate(() => 1);
    }
    ${resultPrint(`{ kind: "tab.switch", n: tabs.length, spaceId: task.spaceId }`)}
  } else if (op === "close" || op === "close-active") {
    const pages = await task.pages();
    const target = op === "close-active" ? pages[0] : pages[pages.length - 1];
    if (!target || pages.length < 2) {
      ${resultPrint(`{ kind: "tab.close", skipped: true, n: pages.length }`)}
    } else {
      await target.close();
      ${resultPrint(`{ kind: "tab.close", ok: true, left: (await task.pages()).length }`)}
    }
  } else if (op === "reorder") {
    for (const t of tabs.slice(0, 3)) {
      if (t.label) await task.page(t.label).evaluate(() => 1);
    }
    ${resultPrint(`{ kind: "tab.reorder", n: tabs.length }`)}
  } else {
    ${resultPrint(`{ kind: "tab." + op, n: tabs.length }`)}
  }
}
`;
}

export function navScript(op) {
  if (op.startsWith("zoom")) {
    const factor = op === "zoom-in" ? 1.25 : op === "zoom-out" ? 0.8 : 1;
    return `${openTaskPreamble()}
const { task, page } = await openChaos();
try {
  await page.cdp("Emulation.setPageScaleFactor", { pageScaleFactor: ${factor} });
} catch {
  await page.evaluate((f) => { document.body.style.zoom = String(f); }, ${factor});
}
${resultPrint(`{ kind: "nav.${op}", factor: ${factor}, spaceId: task.spaceId }`)}
`;
  }
  if (op === "reload") {
    return `${openTaskPreamble()}
const { task, page } = await openChaos();
await page.reload();
${resultPrint(`{ kind: "nav.reload", url: await page.url() }`)}
`;
  }
  if (op === "back") {
    return `${openTaskPreamble()}
const { task, page } = await openChaos();
try { await page.goBack(); } catch (e) { /* no history */ }
${resultPrint(`{ kind: "nav.back", url: await page.url() }`)}
`;
  }
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
try { await page.goForward(); } catch (e) { /* no history */ }
${resultPrint(`{ kind: "nav.forward", url: await page.url() }`)}
`;
}

export function fuzzScript(mode) {
  if (mode === "empty") {
    return `${openTaskPreamble()}
const { task, page } = await openChaos();
try {
  await page.goto("");
  ${resultPrint(`{ kind: "fuzz.empty", unexpectedOk: true }`)}
} catch (e) {
  ${resultPrint(`{ kind: "fuzz.empty", ok: true, err: String(e && e.message || e) }`)}
}
`;
  }
  if (mode === "long") return agentType("한".repeat(4000));
  if (mode === "unicode") return agentType("한글🎉RTL\u202Etest combo");
  if (mode === "bad-ref") {
    return `${openTaskPreamble()}
const { task, page } = await openChaos();
try {
  await page.click("@99999");
  ${resultPrint(`{ kind: "fuzz.bad-ref", unexpectedOk: true }`)}
} catch (e) {
  ${resultPrint(`{ kind: "fuzz.bad-ref", ok: true, err: String(e && e.message || e) }`)}
}
`;
  }
  return `${openTaskPreamble()}
const { task, page } = await openChaos();
try {
  await page.mouse.click(-50, -50);
  ${resultPrint(`{ kind: "fuzz.neg-coord", ok: true }`)}
} catch (e) {
  ${resultPrint(`{ kind: "fuzz.neg-coord", ok: true, err: String(e && e.message || e) }`)}
}
`;
}

export function raceScript(baseUrl, nSpaces) {
  return `
const outs = [];
for (let i = 0; i < ${nSpaces}; i++) {
  const task = await taskSpace("chaos-race-" + i + "-" + Date.now());
  const page = task.page("p1");
  await page.goto(${esc(baseUrl + "/")});
  outs.push({ spaceId: task.spaceId, title: await page.title() });
}
const last = await taskSpace("chaos");
const lp = (await last.pages())[0] || last.page("p1");
await lp.snapshot();
${resultPrint(`{ kind: "race.multi-space", n: ${nSpaces}, outs: outs.map(o => o.spaceId) }`)}
`;
}

export function weirdPageScript(baseUrl, which) {
  const paths = {
    "huge-dom": "/huge",
    "nested-iframe": "/iframe",
    shadow: "/weird",
    mutating: "/mutate",
    alerts: "/alert",
    canvas: "/weird",
    "infinite-scroll": "/scroll",
  };
  return agentGoto(baseUrl, paths[which] || "/");
}

function parseResult(r) {
  const text = (r.stdout || "") + "\n" + (r.stderr || "");
  const m = /::result::(.*)$/m.exec(r.stdout || "");
  let parsed = null;
  try {
    parsed = m ? JSON.parse(m[1]) : null;
  } catch {
    parsed = null;
  }
  const sm = /::space::(.*)$/m.exec(r.stdout || "");
  let space = null;
  try {
    space = sm ? JSON.parse(sm[1]) : null;
  } catch {
    space = null;
  }
  return {
    code: r.code,
    timedOut: r.timedOut,
    ms: r.ms,
    parsed,
    space,
    stdoutTail: (r.stdout || "").slice(-800),
    stderrTail: (r.stderr || "").slice(-800),
    crashLike: /segfault|fatal error|panic|daemon.*(dead|crash)/i.test(text),
  };
}

/**
 * Execute one chaos kind against the session / fixture server.
 * Catalog kinds carry `impl` → legacy action key; null → skipped:not_impl.
 */
export async function executeKind(ctx, kind) {
  const { session, baseUrl, server, rng, step } = ctx;
  const catalogId = kind.id;
  const id = kind.impl || kind.id; // action key
  const name = `s${step}-${catalogId.replace(/[^a-z0-9.-]+/gi, "_")}`;
  const t0 = Date.now();
  const state = readState(session);

  if (!kind.impl && kind.impl !== undefined && kind.group?.startsWith("G-")) {
    // Catalog entry with explicit null impl
    return {
      id: catalogId,
      action: null,
      ms: 0,
      skipped: "not_impl",
      result: { skipped: "not_impl" },
    };
  }
  // Also skip when impl is explicitly null
  if (kind.impl === null) {
    return {
      id: catalogId,
      action: null,
      ms: 0,
      skipped: "not_impl",
      result: { skipped: "not_impl" },
    };
  }

  if (id === "net.slow") {
    server.setMode("slow");
    return { id: catalogId, action: id, ms: Date.now() - t0, result: { mode: "slow" } };
  }
  if (id === "net.offline") {
    server.setMode("offline");
    // Wait here instead of a timer: a timer let the next kind (e.g. KILL.chrome's recovery goto) run while the
    // server still dropped connections -> net::ERR_EMPTY_RESPONSE.
    await new Promise((r) => setTimeout(r, 1200));
    server.setMode("normal");
    return { id: catalogId, action: id, ms: Date.now() - t0, result: { mode: "offline-brief" } };
  }
  if (id === "net.redirect-loop") {
    server.setMode("redirect-loop");
    const r = await runScript(session, name, agentGoto(baseUrl, "/loop"), { timeoutMs: 20_000 });
    server.setMode("normal");
    const result = parseResult(r);
    if (result.space?.spaceId) writeState(session, { spaceId: result.space.spaceId });
    return { id: catalogId, action: id, ms: Date.now() - t0, cli: { ...r, result }, result };
  }
  if (id === "net.flaky") {
    server.setMode("flaky");
    const r = await runScript(session, name, agentGoto(baseUrl, "/form"), { timeoutMs: 25_000 });
    server.setMode("normal");
    const result = parseResult(r);
    if (result.space?.spaceId) writeState(session, { spaceId: result.space.spaceId });
    return { id: catalogId, action: id, ms: Date.now() - t0, cli: { ...r, result }, result };
  }

  if (id === "kill.chrome") {
    const pid = await chromePid(session);
    const killedAt = Date.now();
    if (pid) {
      killHard(pid);
      for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    }
    const goneMs = Date.now() - killedAt;
    server.setMode("normal"); // the recovery goto must not hit a leftover net.slow/offline mode
    // Product rule (recovery/manager.ts): Chrome dying twice within 30 s of a restore is a crash loop and its
    // pending Spaces are dropped on purpose. Chaos kills Chrome on a schedule, so two kills can land that close;
    // the script then holds a Space that is gone ("Task space N does not exist"). That is the documented guard,
    // not a defect: retry once, which creates a fresh Space, and mark the event so the run shows it happened.
    const sinceLastKillMs = lastChromeKillAt > 0 ? killedAt - lastChromeKillAt : null;
    const quick = sinceLastKillMs !== null && sinceLastKillMs < CRASH_LOOP_WINDOW_MS;
    lastChromeKillAt = killedAt;
    let r = await runScript(session, name + "-recover", agentGoto(baseUrl, "/"), { timeoutMs: 90_000 });
    let crashLoopRetry = false;
    if (quick && r.code !== 0 && /does not exist|_TASK_SPACE_NOT_FOUND/.test(`${r.stderrTail ?? ""}${r.stderr ?? ""}${r.stdout ?? ""}`)) {
      crashLoopRetry = true;
      r = await runScript(session, name + "-recover2", agentGoto(baseUrl, "/"), { timeoutMs: 90_000 });
    }
    const result = parseResult(r);
    if (result.space?.spaceId) writeState(session, { spaceId: result.space.spaceId });
    return { id: catalogId, action: id, ms: Date.now() - t0, killed: pid ? [pid] : [], crashLoopRetry, quick, sinceLastKillMs, goneMs, killedAt, cli: { ...r, result }, result };
  }

  if (id === "kill.daemon-soft") {
    return { id: catalogId, action: id, ms: 0, skipped: "soft-skip-short-budget", result: { skipped: "soft-skip-short-budget" } };
  }

  if (id === "ui.toggle-rich") {
    // Runtime flip is env-bound at daemon start; approximate with evaluate + snapshot (U12 observe).
    const r = await runScript(
      session,
      name,
      `${openTaskPreamble()}
const { task, page } = await openChaos();
await page.evaluate(() => document.documentElement.dataset.chaosUiFlip = String(Date.now()));
const snap = await page.snapshot();
${resultPrint(`{ kind: "ui.toggle-rich", snapLen: String(snap).length, spaceId: task.spaceId }`)}
`,
      { timeoutMs: 30_000 },
    );
    const result = parseResult(r);
    if (result.space?.spaceId) writeState(session, { spaceId: result.space.spaceId });
    return { id: catalogId, action: id, ms: Date.now() - t0, cli: { ...r, result }, result };
  }

  if (id === "https.self-signed") {
    return { id: catalogId, action: id, ms: 0, skipped: "no-https-fixture", result: { skipped: "no-https-fixture" } };
  }

  let source;
  if (id === "agent.goto") source = agentGoto(baseUrl, rng.pick(["/", "/form", "/weird", "/scroll", "/huge"]));
  else if (id === "agent.snapshot") source = agentSnapshot();
  else if (id === "agent.click") source = agentClick();
  else if (id === "agent.type") source = agentType("chaos-" + rng.int(9999));
  else if (id === "agent.scroll") source = agentScroll();
  else if (id === "agent.screenshot") {
    source = `${openTaskPreamble()}
const { task, page } = await openChaos();
const shot = await page.screenshot();
${resultPrint(`{ kind: "agent.screenshot", bytes: (shot && shot.length) || 0, spaceId: task.spaceId }`)}
`;
  } else if (id === "agent.evaluate") source = agentEvaluate("document.title");
  else if (id === "human.click") source = humanMouseScript();
  else if (id === "human.key") source = humanKeyScript();
  else if (id === "human.wheel") source = humanWheelScript();
  else if (id === "human.handoff") source = handOffScript();
  else if (id === "human.takeover") source = takeOverScript(state.spaceId);
  else if (id === "human.handoff-burst") source = handOffBurstScript();
  else if (id.startsWith("page.")) source = weirdPageScript(baseUrl, id.slice(5));
  else if (id === "race.multi-space") source = raceScript(baseUrl, 3 + rng.int(2));
  else if (id === "race.same-space") source = raceScript(baseUrl, 1);
  else if (id.startsWith("fuzz.")) source = fuzzScript(id.slice(5));
  else if (id === "win.resize-tiny") source = windowBoundsScript({ left: 10, top: 10, width: 220, height: 180, windowState: "normal" });
  else if (id === "win.resize-huge") source = windowBoundsScript({ left: 0, top: 0, width: 1400, height: 900, windowState: "normal" });
  else if (id === "win.move-offscreen") source = windowBoundsScript({ left: -400, top: -200, width: 800, height: 600, windowState: "normal" });
  else if (id === "win.minimize") source = windowBoundsScript({ windowState: "minimized" });
  else if (id === "win.restore-bounds") source = windowBoundsScript({ left: 80, top: 60, width: 900, height: 700, windowState: "normal" });
  else if (id === "win.close-agent") source = tabOpsScript("close-active", baseUrl);
  else if (id === "win.new") source = tabOpsScript("create", baseUrl);
  else if (id === "tab.switch") source = tabOpsScript("switch", baseUrl);
  else if (id === "tab.create") source = tabOpsScript("create", baseUrl);
  else if (id === "tab.close" || id === "tab.close-active") source = tabOpsScript(id === "tab.close-active" ? "close-active" : "close", baseUrl);
  else if (id === "tab.reorder") source = tabOpsScript("reorder", baseUrl);
  else if (id.startsWith("nav.")) source = navScript(id.slice(4));
  else if (id.startsWith("emu.") || id === "emu.reduced-motion") {
    const rate = id === "emu.cpu-throttle" ? 4 : 1;
    source = `${openTaskPreamble()}
const { task, page } = await openChaos();
await page.cdp("Emulation.setCPUThrottlingRate", { rate: ${rate} });
if (${esc(id)} === "emu.dpr") {
  await page.cdp("Emulation.setDeviceMetricsOverride", { width: 800, height: 600, deviceScaleFactor: 2, mobile: false });
}
if (${esc(id)} === "emu.dark") {
  await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
}
if (${esc(id)} === "emu.reduced-motion") {
  await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
}
${resultPrint(`{ kind: ${esc(id)}, spaceId: task.spaceId }`)}
`;
  } else if (id.startsWith("dom.")) {
    source = agentGoto(baseUrl, "/mutate");
  } else if (id === "eval.throw") {
    source = `${openTaskPreamble()}
const { task, page } = await openChaos();
try {
  await page.evaluate(() => { throw new Error("chaos-eval"); });
  ${resultPrint(`{ kind: "eval.throw", unexpectedOk: true }`)}
} catch (e) {
  ${resultPrint(`{ kind: "eval.throw", ok: true, err: String(e && e.message || e) }`)}
}
`;
  } else if (id === "eval.big-return") {
    source = `${openTaskPreamble()}
const { task, page } = await openChaos();
const v = await page.evaluate(() => "x".repeat(20000));
${resultPrint(`{ kind: "eval.big-return", len: String(v).length }`)}
`;
  } else if (id.startsWith("hist.")) {
    source = `${openTaskPreamble()}
const { task, page } = await openChaos();
await page.evaluate(() => history.pushState({}, "", "#chaos" + Date.now()));
${resultPrint(`{ kind: ${esc(id)}, url: await page.url() }`)}
`;
  } else if (id === "csp.strict") source = agentGoto(baseUrl, "/csp");
  else source = agentSnapshot();

  const r = await runScript(session, name, source, { timeoutMs: 55_000 });
  const result = parseResult(r);
  if (result.space?.spaceId) writeState(session, { spaceId: result.space.spaceId });
  else if (result.parsed?.spaceId) writeState(session, { spaceId: result.parsed.spaceId });

  // After handoff without immediate takeover, schedule soft recovery next steps via state
  if (id === "human.handoff" && result.parsed?.spaceId) {
    writeState(session, { spaceId: result.parsed.spaceId, needsTakeover: true });
  }
  if (id === "human.takeover" || id === "human.handoff-burst") {
    writeState(session, { needsTakeover: false });
  }

  return { id: catalogId, action: id, ms: Date.now() - t0, cli: { ...r, result }, result };
}

export { parseResult };
