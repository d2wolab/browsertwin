// BrowserTwin companion — MV3 service worker.
//
// Bridge between Chrome's extension APIs and the daemon. The daemon attaches
// to this worker over CDP (it is the extension's own target, invisible to
// pages), adds the binding `__wwtEmit`, and calls `globalThis.wwt.*` with
// `Runtime.evaluate`. Events go out through the binding; while the daemon is
// not attached they are queued (bounded) and drained by `wwt.flush()`.
//
// Tab ids are bridged to CDP target ids with `chrome.debugger.getTargets()`
// (no attach, so no infobar).
"use strict";

const QUEUE_MAX = 2000;
const queue = [];
const badges = new Map(); // windowId -> {text, color, title}
const tabToTarget = new Map(); // tabId -> targetId
const targetToTab = new Map(); // targetId -> tabId

function emit(msg) {
  msg.at = msg.at || Date.now();
  const fn = globalThis.__wwtEmit;
  queue.push(msg);
  if (queue.length > QUEUE_MAX) queue.shift();
  if (typeof fn !== "function") return;
  try {
    while (queue.length) {
      fn(JSON.stringify(queue[0]));
      queue.shift();
    }
  } catch {
    // binding gone (daemon detached); keep the rest queued
  }
}

// One chrome.debugger.getTargets at a time, shared by every caller that is waiting for a tab's target id
// (tab events, createTab, queryTabs). Windows 19: these lookups piled up (createTab and the new tab's
// `activated` report both waited ~1.6 s for the same lookup; listTabs hit its 1.5 s cap).
let refreshing = null;
async function refreshTargets() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const list = await chrome.debugger.getTargets();
    for (const t of list) {
      if (typeof t.tabId === "number" && t.id) {
        tabToTarget.set(t.tabId, t.id);
        targetToTab.set(t.id, t.tabId);
      }
    }
  })();
  try {
    return await refreshing;
  } finally {
    refreshing = null;
  }
}

async function targetOf(tabId, tries = 10) {
  for (let i = 0; i < tries; i++) {
    const hit = tabToTarget.get(tabId);
    if (hit) return hit;
    await refreshTargets();
    if (tabToTarget.has(tabId)) return tabToTarget.get(tabId);
    await new Promise((r) => setTimeout(r, 30));
  }
  return undefined;
}

async function tabOf(targetId) {
  let hit = targetToTab.get(targetId);
  if (hit !== undefined) return hit;
  await refreshTargets();
  hit = targetToTab.get(targetId);
  if (hit === undefined) throw new Error(`wwt: no tab for target ${targetId}`);
  return hit;
}

function forget(tabId) {
  const t = tabToTarget.get(tabId);
  tabToTarget.delete(tabId);
  if (t) targetToTab.delete(t);
}

// Toolbar icon states (scripts/make-icons.mjs): the globe mark on a state tile.
const ICON_STATES = ["agent", "user", "idle", "attention"];
const iconPaths = (state) => Object.fromEntries([16, 32, 48, 128].map((n) => [n, `icons/${state}-${n}.png`]));

// Toolbar paint. Windows 19 (2nd run): each chrome.action call took 0.8–1.6 s there and they share Chrome's
// extension API queue with tabs.create / tabs.query, so a repaint could hold createTab, listTabs and popup
// adoption. Painting is therefore (1) per field: a title change sends only setTitle, never setIcon (which loads
// four PNGs); (2) diffed per tab against what this worker already applied; (3) coalesced: requests only mark
// windows/tabs dirty and one paint runs after PAINT_DELAY_MS; (4) yielded: it waits while a tab call
// (createTab, queryTabs, ...) is in flight, up to PAINT_MAX_DEFER_MS. Chrome clears a tab's action values when it
// navigates, so a navigation forgets what was applied to that tab.
const PAINT_DELAY_MS = 40;
const PAINT_MAX_DEFER_MS = 1000;
const applied = new Map(); // tabId -> {icon, text, color, title} as last sent
const activeTab = new Map(); // windowId -> active tabId (blink paints only the tab whose icon is seen)
const dirtyWindows = new Set();
const dirtyTabs = new Map(); // tabId -> windowId
let paintTimer = null;
let painting = null;
let priorityCalls = 0;
let paintStats = { runs: 0, calls: 0, deferredMs: 0, blinks: 0 };

// "Agent at work" dot: while the agent works in a window, a small dot at the
// bottom-right of the toolbar icon blinks; the icon body stays the agent icon. No dot when the person is in
// control or idle. Slow on purpose (Windows: one chrome.action call 0.8-1.6 s): one phase change per
// BLINK_MS, only the active tab of each agent window is repainted, and it goes through the same coalesced,
// diffed, deferred paint path. A tick is skipped while a tab call or a paint is still running.
// The dot icon is drawn here from icons/agent-*.png (OffscreenCanvas), so no second PNG set is needed;
// without OffscreenCanvas there is simply no dot.
const BLINK_MS = 2500;
const DOT_ICON = "agent:dot";
const DOT_FILL = "#ffffff";
const DOT_RING = "#111111";
let blinkOn = false;
let blinkTimer = null;
let dotImages = null; // {16: ImageData, 32: ImageData} once drawn
let dotLoading = null;

function loadDotIcon() {
  if (dotImages || dotLoading) return;
  if (typeof OffscreenCanvas !== "function" || typeof createImageBitmap !== "function" || typeof fetch !== "function") return;
  dotLoading = (async () => {
    const out = {};
    for (const n of [16, 32]) {
      const blob = await (await fetch(chrome.runtime.getURL(`icons/agent-${n}.png`))).blob();
      const bmp = await createImageBitmap(blob);
      const c = new OffscreenCanvas(n, n);
      const x = c.getContext("2d");
      x.drawImage(bmp, 0, 0, n, n);
      const r = n * 0.2;
      const cx = n - r - n * 0.03;
      const cy = n - r - n * 0.03;
      x.beginPath();
      x.arc(cx, cy, r, 0, Math.PI * 2);
      x.fillStyle = DOT_RING;
      x.fill();
      x.beginPath();
      x.arc(cx, cy, r - Math.max(1, n / 16), 0, Math.PI * 2);
      x.fillStyle = DOT_FILL;
      x.fill();
      out[n] = x.getImageData(0, 0, n, n);
    }
    dotImages = out;
  })()
    .catch(() => {})
    .finally(() => (dotLoading = null));
}

/** Icon key a tab of this window should show now. */
function iconOf(b) {
  return b.icon === "agent" && blinkOn && dotImages ? DOT_ICON : b.icon;
}

function agentWindows() {
  return [...badges].filter(([, b]) => b.icon === "agent").map(([w]) => w);
}

function updateBlink() {
  const any = agentWindows().length > 0;
  if (any) loadDotIcon();
  if (any && !blinkTimer) blinkTimer = later(blinkTick, BLINK_MS);
  if (!any && blinkTimer) {
    clearTimeout(blinkTimer);
    blinkTimer = null;
  }
}

function blinkTick() {
  blinkTimer = null;
  const wins = agentWindows();
  if (!wins.length) return;
  // Never add work while the daemon waits on a tab call or the last paint is still out.
  if (dotImages && priorityCalls === 0 && !painting && !paintTimer) {
    blinkOn = !blinkOn;
    paintStats.blinks += 1;
    for (const w of wins) {
      const t = activeTab.get(w);
      markPaint(w, t);
    }
  }
  blinkTimer = later(blinkTick, BLINK_MS);
}

/** setTimeout that does not hold a Node test process open (`unref` does not exist in the worker). */
function later(fn, ms) {
  const t = setTimeout(fn, ms);
  t?.unref?.();
  return t;
}

function markPaint(windowId, tabId) {
  if (tabId === undefined) dirtyWindows.add(windowId);
  else dirtyTabs.set(tabId, windowId);
  if (!paintTimer && !painting) paintTimer = setTimeout(runPaint, PAINT_DELAY_MS);
}

/** Waits while a tab call is in flight (bounded from `since`). */
async function yieldToTabCalls(since) {
  while (priorityCalls > 0 && Date.now() - since < PAINT_MAX_DEFER_MS) {
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 25));
    paintStats.deferredMs += Date.now() - t0;
  }
}

function runPaint() {
  paintTimer = null;
  painting = (async () => {
    const since = Date.now();
    while (dirtyWindows.size || dirtyTabs.size) {
      await yieldToTabCalls(since);
      const work = new Map(dirtyTabs);
      dirtyTabs.clear();
      const windows = [...dirtyWindows];
      dirtyWindows.clear();
      for (const windowId of windows) {
        let tabs = [];
        try {
          tabs = await chrome.tabs.query({ windowId });
        } catch {
          // window gone
        }
        for (const t of tabs) {
          work.set(t.id, windowId);
          if (t.active) activeTab.set(windowId, t.id);
        }
      }
      paintStats.runs += 1;
      for (const [tabId, windowId] of work) {
        await yieldToTabCalls(since);
        await applyBadge(tabId, windowId);
      }
    }
  })().finally(() => {
    painting = null;
    if ((dirtyWindows.size || dirtyTabs.size) && !paintTimer) paintTimer = setTimeout(runPaint, PAINT_DELAY_MS);
  });
}

async function applyBadge(tabId, windowId) {
  const b = badges.get(windowId);
  if (!b) return;
  const a = applied.get(tabId) || {};
  applied.set(tabId, a);
  try {
    const icon = iconOf(b);
    if (icon && a.icon !== icon) {
      if (icon === DOT_ICON) await chrome.action.setIcon({ tabId, imageData: dotImages });
      else await chrome.action.setIcon({ tabId, path: iconPaths(icon) });
      a.icon = icon;
      paintStats.calls += 1;
    }
    if (b.text !== undefined && a.text !== b.text) {
      await chrome.action.setBadgeText({ tabId, text: b.text });
      a.text = b.text;
      paintStats.calls += 1;
    }
    if (b.color && a.color !== b.color) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: b.color });
      a.color = b.color;
      paintStats.calls += 1;
    }
    if (b.title !== undefined && a.title !== b.title) {
      await chrome.action.setTitle({ tabId, title: b.title });
      a.title = b.title;
      paintStats.calls += 1;
    }
  } catch {
    // tab gone
    applied.delete(tabId);
  }
}

async function tabEvent(kind, tabId, windowId, extra) {
  const targetId = await targetOf(tabId);
  if (!targetId) return;
  emit({ ev: "tab", kind, targetId, tabId, windowId, ...extra });
}

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  activeTab.set(windowId, tabId);
  // The tab now in front may show an older blink phase; the diff sends nothing when it is current.
  if (badges.get(windowId)?.icon === "agent") markPaint(windowId, tabId);
  void tabEvent("activated", tabId, windowId);
});
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.active) activeTab.set(tab.windowId, tab.id);
  markPaint(tab.windowId, tab.id);
  void (async () => {
    let openerTargetId;
    if (typeof tab.openerTabId === "number") openerTargetId = await targetOf(tab.openerTabId, 3);
    await tabEvent("created", tab.id, tab.windowId, openerTargetId ? { openerTargetId } : {});
  })();
});
chrome.tabs.onRemoved.addListener((tabId, info) => {
  const targetId = tabToTarget.get(tabId);
  forget(tabId);
  applied.delete(tabId);
  dirtyTabs.delete(tabId);
  if (activeTab.get(info.windowId) === tabId) activeTab.delete(info.windowId);
  if (targetId) emit({ ev: "tab", kind: "removed", targetId, tabId, windowId: info.windowId, windowClosing: info.isWindowClosing });
});
// A closed window keeps no toolbar state (and stops its blink).
chrome.windows?.onRemoved?.addListener((windowId) => {
  badges.delete(windowId);
  activeTab.delete(windowId);
  dirtyWindows.delete(windowId);
  updateBlink();
});
chrome.tabs.onMoved.addListener((tabId, info) => {
  void tabEvent("moved", tabId, info.windowId, { index: info.toIndex });
});
chrome.tabs.onAttached.addListener((tabId, info) => {
  void (async () => {
    await tabEvent("moved", tabId, info.newWindowId, { index: info.newPosition });
    markPaint(info.newWindowId, tabId);
  })();
});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === "loading" || change.url !== undefined) {
    applied.delete(tabId); // Chrome resets a tab's action values on navigation
    markPaint(tab.windowId, tabId);
  }
  if (change.url !== undefined || change.title !== undefined) void tabEvent("updated", tabId, tab.windowId, {});
});
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  void (async () => {
    let windowId = -1;
    try {
      windowId = (await chrome.tabs.get(d.tabId)).windowId;
    } catch {
      return;
    }
    applied.delete(d.tabId); // the committed document starts with Chrome's default action values
    markPaint(windowId, d.tabId);
    await tabEvent("committed", d.tabId, windowId, {
      transitionType: d.transitionType,
      transitionQualifiers: d.transitionQualifiers,
      url: d.url,
    });
  })();
});

async function toolbar(tab, via) {
  let t = tab;
  if (!t) [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const targetId = t && typeof t.id === "number" ? await targetOf(t.id, 3) : undefined;
  emit({ ev: "toolbar", action: "toggle", via, windowId: t ? t.windowId : -1, targetId });
}
chrome.action.onClicked.addListener((tab) => void toolbar(tab, "icon"));
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "wwt-toggle-control") void toolbar(tab, "shortcut");
});

// Manifest content scripts only reach documents loaded after the extension;
// tabs that already exist (user windows, restored tabs) get the same file here.
async function injectExisting() {
  const tabs = await chrome.tabs.query({});
  let n = 0;
  for (const t of tabs) {
    if (!t.url || !/^(https?|file):/.test(t.url)) continue;
    try {
      await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ["content.js"] });
      n++;
    } catch {
      // restricted page or tab gone
    }
  }
  return n;
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.wwt !== "input" || !sender.tab) return;
  const tabId = sender.tab.id;
  void (async () => {
    const targetId = await targetOf(tabId, 3);
    if (!targetId) return;
    emit({ ev: "input", targetId, tabId, windowId: sender.tab.windowId, frameId: sender.frameId, rec: msg.rec });
  })();
});

chrome.runtime.onInstalled.addListener(() => {
  void injectExisting().then((injected) => emit({ ev: "ready", reason: "installed", injected }));
});

// "Rich" in-page layer (opt-in). layer.js is NOT a manifest content script: it is
// injected only into tabs the daemon sends a layer state to, and re-sent after
// each main-frame navigation, so the default (quiet) mode puts nothing in pages.
const layerStates = new Map(); // tabId -> state

async function pushLayer(tabId) {
  const st = layerStates.get(tabId);
  if (!st) return false;
  const msg = { wwt: "layer", state: st };
  try {
    await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
    return true;
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["palette.js", "icon-svg.js", "bar-css.js", "i18n.js", "mesh-pace.js", "confirm-ring.js", "layer.js"] });
      await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
      return true;
    } catch {
      return false; // restricted page (chrome://, Web Store, PDF viewer): the Overlay fallback stays
    }
  }
}

// After a navigation the layer is pushed again, and the daemon is told whether it shows on the new page: only then can
// it put its Overlay frame (the fallback for pages the layer cannot script) on or off for that page (36-blue-frame).
// The daemon makes no call of its own here: calls made while the page commits stalled this worker for seconds.
async function repushLayer(tabId) {
  const ok = await pushLayer(tabId);
  if (!layerStates.has(tabId)) return;
  const targetId = tabToTarget.get(tabId) || (await targetOf(tabId, 3).catch(() => undefined));
  if (targetId) emit({ ev: "layerShown", targetId, tabId, ok });
}
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId === 0 && layerStates.has(d.tabId)) setTimeout(() => void repushLayer(d.tabId), 0);
});
chrome.webNavigation.onDOMContentLoaded.addListener((d) => {
  if (d.frameId === 0 && layerStates.has(d.tabId)) void repushLayer(d.tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => layerStates.delete(tabId));

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.wwt !== "layer" || !sender.tab || sender.frameId !== 0) return;
  const tabId = sender.tab.id;
  if (msg.local && typeof msg.local === "object") {
    // The person's bar position / fold for this tab: re-sent with the state after navigations.
    const st = layerStates.get(tabId);
    if (st) st.local = { pos: msg.local.pos ?? null, collapsed: !!msg.local.collapsed };
    return;
  }
  void (async () => {
    const targetId = await targetOf(tabId, 3);
    if (!targetId) return;
    if (typeof msg.action === "string") emit({ ev: "layerAction", action: msg.action, targetId, tabId, windowId: sender.tab.windowId });
    else if (msg.hover) emit({ ev: "layerHover", targetId, tabId, x: msg.hover.x, y: msg.hover.y, hoverAt: msg.hover.at });
    else if ("geo" in msg) emit({ ev: "layerGeo", targetId, tabId, geo: msg.geo && typeof msg.geo === "object" ? msg.geo : null });
  })();
});

// Toolbar panel (popup.html, opt-in with wwt.setPanel(true)): status per window + buttons.
const windowStatus = new Map(); // windowId -> {mode, title, label, lang}

// Confirm windows of site rules: one popup window per question, answered only from our confirm page.
const confirmPage = () => chrome.runtime.getURL("confirm.html");
const confirmWindows = new Map(); // id -> windowId
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.wwt !== "confirm" || sender.id !== chrome.runtime.id || !String(sender.url || "").startsWith(confirmPage())) return;
  const id = String(msg.id || "");
  if (!confirmWindows.has(id)) return;
  const windowId = confirmWindows.get(id);
  confirmWindows.delete(id);
  emit({ ev: "confirm", id, answer: msg.answer === "approve" ? "approve" : "deny" });
  void chrome.windows.remove(windowId).catch(() => {});
});
if (chrome.windows && chrome.windows.onRemoved) {
  chrome.windows.onRemoved.addListener((windowId) => {
    for (const [id, w] of confirmWindows) {
      if (w !== windowId) continue;
      confirmWindows.delete(id);
      emit({ ev: "confirm", id, answer: "deny" });
    }
  });
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || msg.wwt !== "panel" || sender.tab) return; // only our own extension page
  void (async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) return respond(null);
    if (msg.q === "status") return respond(windowStatus.get(tab.windowId) || null);
    const targetId = await targetOf(tab.id, 3);
    if (msg.action === "takeOver" || msg.action === "giveBack") emit({ ev: "toolbar", action: msg.action, via: "panel", windowId: tab.windowId, targetId });
    else if (msg.action === "stop" && targetId) emit({ ev: "layerAction", action: "stop", targetId, tabId: tab.id, windowId: tab.windowId });
    respond(true);
  })();
  return true;
});

// Hand-off notifications (standalone mode, no host app): one per Space.
const NOTIFY_PREFIX = "wwt-space-";
function notificationClicked(id) {
  if (!id.startsWith(NOTIFY_PREFIX)) return;
  const spaceId = Number(id.slice(NOTIFY_PREFIX.length));
  if (!Number.isFinite(spaceId)) return;
  emit({ ev: "notification", spaceId });
  void chrome.notifications.clear(id);
}
if (chrome.notifications) {
  chrome.notifications.onClicked.addListener(notificationClicked);
  if (chrome.notifications.onButtonClicked) chrome.notifications.onButtonClicked.addListener((id) => notificationClicked(id));
}

function tabInfo(t, targetId) {
  return { targetId, tabId: t.id, index: t.index, active: t.active, url: t.url || t.pendingUrl || "", title: t.title || "", windowId: t.windowId };
}

// Command surface for the daemon (Runtime.evaluate on this worker).
globalThis.wwt = {
  version: chrome.runtime.getManifest().version,
  ping() {
    return { ok: true, queued: queue.length, at: Date.now() };
  },
  flush() {
    const out = queue.splice(0, queue.length);
    return out;
  },
  async createTab(windowId, url, active) {
    // R4: always create in the background, then activate inside the window with tabs.update.
    // tabs.create({active:true}) opens a foreground tab, which Chrome may show (raise) the window for;
    // tabs.update({active}) only switches the tab strip and never focuses the window.
    const t = await chrome.tabs.create({ windowId, url, active: false });
    if (active) await chrome.tabs.update(t.id, { active: true });
    const targetId = await targetOf(t.id, 50);
    if (!targetId) throw new Error("wwt: target of new tab not found");
    return targetId;
  },
  async activateTab(targetId) {
    const tabId = await tabOf(targetId);
    await chrome.tabs.update(tabId, { active: true });
    return true;
  },
  /**
   * Whether a tab is the one in front of its window and, when it is not, which tab is (`tabs.query`,
   * one cheap call). The daemon uses it when an action on a tab fails as "not visible": a tab behind another tab.
   */
  async tabState(targetId) {
    const tab = await chrome.tabs.get(await tabOf(targetId));
    if (tab.active) return { windowId: tab.windowId, active: true };
    const [front] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
    const out = { windowId: tab.windowId, active: false };
    if (front) out.front = { tabId: front.id, targetId: tabToTarget.get(front.id) || null, title: front.title || "", url: front.url || front.pendingUrl || "" };
    return out;
  },
  async moveTab(targetId, windowId, index) {
    const tabId = await tabOf(targetId);
    await chrome.tabs.move(tabId, { windowId, index });
    return true;
  },
  // knownTargets: targets the daemon already tracks in this window. A new window's own tab often
  // is not in chrome.debugger.getTargets() yet; waiting for it (3 tries, ~95 ms) bought nothing, because the
  // daemon already has it. The wait stays for tabs the daemon does not know (popups, user tabs).
  async queryTabs(windowId, knownTargets) {
    const tabs = await chrome.tabs.query({ windowId });
    if (tabs.some((t) => !tabToTarget.has(t.id))) await refreshTargets();
    const known = Array.isArray(knownTargets) ? knownTargets : null;
    const unmapped = tabs.filter((t) => !tabToTarget.has(t.id)).length;
    const knownUnmapped = known ? known.filter((id) => !targetToTab.has(id)).length : 0;
    const wait = !known || unmapped > knownUnmapped;
    const out = [];
    for (const t of tabs) {
      const targetId = wait ? await targetOf(t.id, 3) : tabToTarget.get(t.id);
      if (targetId) out.push(tabInfo(t, targetId));
    }
    return out;
  },
  // WWT_TAB_GROUPS (default on): the agent's tabs in one tab group (browser UI
  // only, nothing in pages, document.title untouched). Diffed: tabs already in the group are not regrouped and
  // an unchanged title/colour is not re-sent (Windows: extension API calls are slow and share one queue).
  async groupTabs(windowId, targetIds, title, color, groupId) {
    const tabs = [];
    for (const t of targetIds) {
      try {
        const tab = await chrome.tabs.get(await tabOf(t));
        if (tab.windowId === windowId) tabs.push(tab);
      } catch {}
    }
    if (!tabs.length) return null;
    const tabIds = tabs.map((t) => t.id);
    let gid = null;
    let group = null;
    if (typeof groupId === "number") {
      try {
        group = await chrome.tabGroups.get(groupId);
        gid = groupId;
      } catch {}
    }
    if (gid === null) gid = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
    else if (tabs.some((t) => t.groupId !== gid)) await chrome.tabs.group({ tabIds, groupId: gid });
    if (!group || group.title !== title || group.color !== color || group.collapsed) await chrome.tabGroups.update(gid, { title, color, collapsed: false });
    return gid;
  },
  async ungroupTabs(targetIds) {
    const tabIds = [];
    for (const t of targetIds) {
      try {
        const id = await tabOf(t);
        if ((await chrome.tabs.get(id)).groupId !== -1) tabIds.push(id);
      } catch {}
    }
    if (tabIds.length) await chrome.tabs.ungroup(tabIds);
    return tabIds.length;
  },
  async groupOf(targetId) {
    const t = await chrome.tabs.get(await tabOf(targetId));
    if (t.groupId === -1) return null;
    const g = await chrome.tabGroups.get(t.groupId);
    return { groupId: g.id, title: g.title, color: g.color, collapsed: g.collapsed };
  },
  async windowOf(targetId) {
    const tabId = await tabOf(targetId);
    return (await chrome.tabs.get(tabId)).windowId;
  },
  async setBadge(windowId, text, color) {
    const prev = badges.get(windowId) || {};
    badges.set(windowId, { ...prev, text, color });
    markPaint(windowId);
    return true;
  },
  /** Icon state of a window's tabs: agent | user | idle | attention. */
  async setIconState(windowId, state) {
    if (!ICON_STATES.includes(state)) throw new Error(`wwt: unknown icon state ${state}`);
    const prev = badges.get(windowId) || {};
    badges.set(windowId, { ...prev, icon: state });
    markPaint(windowId);
    updateBlink();
    return true;
  },
  async setTitle(windowId, title) {
    const prev = badges.get(windowId) || { text: "" };
    badges.set(windowId, { ...prev, title });
    markPaint(windowId);
    return true;
  },
  injectExisting,
  /** Status of a window shown by the toolbar panel. */
  setStatus(windowId, info) {
    if (info && info.mode) windowStatus.set(windowId, info);
    else windowStatus.delete(windowId);
    return true;
  },
  /** Icon click opens the panel (true) or toggles control directly (false, default). */
  async setPanel(on) {
    await chrome.action.setPopup({ popup: on ? "popup.html" : "" });
    return true;
  },
  /** Sets (merges) the rich layer state of a tab; `{mode:"hidden"}` removes the layer. Returns whether the page shows it. */
  async layer(targetId, state) {
    const tabId = await tabOf(targetId);
    const next = { ...(layerStates.get(tabId) || {}), ...state };
    layerStates.set(tabId, next);
    const ok = await pushLayer(tabId);
    if (next.mode === "hidden") layerStates.delete(tabId);
    return ok;
  },
  /** Hides (`on`) or restores the layer of a tab; resolves after a frame without it (screenshots). */
  async layerSuspend(targetId, on) {
    const tabId = await tabOf(targetId);
    if (!layerStates.has(tabId)) return false;
    try {
      return !!(await chrome.tabs.sendMessage(tabId, { wwt: "layer", suspend: !!on }, { frameId: 0 }));
    } catch {
      return false;
    }
  },
  async notify(spaceId, title, message) {
    await chrome.notifications.create(NOTIFY_PREFIX + spaceId, {
      type: "basic",
      iconUrl: "icons/icon-128.png",
      title: String(title),
      message: String(message),
      priority: 2,
    });
    return true;
  },
  async clearNotification(spaceId) {
    return chrome.notifications.clear(NOTIFY_PREFIX + spaceId);
  },
  async notifications() {
    return Object.keys(await chrome.notifications.getAll());
  },
  /** Diagnostics/tests: runs the notification click handler (OS notifications cannot be clicked over CDP). */
  simulateNotificationClick(spaceId) {
    notificationClicked(NOTIFY_PREFIX + spaceId);
    return true;
  },
  /** Opens the confirm window of a site rule over `req.windowId`. The answer comes as `{ev:"confirm"}`. */
  async confirmAction(req) {
    const width = 440;
    const height = 330;
    let left;
    let top;
    try {
      if (typeof req.windowId === "number") {
        const w = await chrome.windows.get(req.windowId);
        left = Math.round((w.left || 0) + Math.max(0, ((w.width || width) - width) / 2));
        top = Math.round((w.top || 0) + 90);
      }
    } catch {}
    const url = `${confirmPage()}#${encodeURIComponent(JSON.stringify(req))}`;
    const win = await chrome.windows.create({ url, type: "popup", width, height, focused: true, ...(left !== undefined ? { left, top } : {}) });
    confirmWindows.set(String(req.id), win.id);
    return true;
  },
  /** Closes a confirm window that timed out (no answer is sent). */
  async closeConfirm(id) {
    const windowId = confirmWindows.get(String(id));
    confirmWindows.delete(String(id));
    if (windowId !== undefined) await chrome.windows.remove(windowId).catch(() => {});
    return true;
  },
  /** Brings a window to the front (only on a user request: notification click). */
  async showWindow(windowId, targetId) {
    const w = await chrome.windows.get(windowId);
    const update = { focused: true };
    if (w.state === "minimized") update.state = "normal";
    await chrome.windows.update(windowId, update);
    if (targetId) await chrome.tabs.update(await tabOf(targetId), { active: true });
    return true;
  },
  /** Diagnostics/tests: runs the toolbar-icon handler for the active tab of a window (CDP keys cannot reach extension shortcuts). */
  async simulateToolbar(windowId) {
    const [t] = await chrome.tabs.query({ active: true, windowId });
    await toolbar(t, "icon");
    return true;
  },
  /** Tests/diagnostics: waits for the dot icon, runs one blink tick now, then waits for its paint. */
  async blinkNow() {
    loadDotIcon();
    if (dotLoading) await dotLoading;
    if (blinkTimer) clearTimeout(blinkTimer);
    blinkTimer = null;
    blinkTick();
    return globalThis.wwt.paintIdle();
  },
  /** Tests/diagnostics: resolves once queued toolbar paints are sent; returns the paint counters. */
  async paintIdle() {
    for (let i = 0; i < 400 && (paintTimer || painting || dirtyWindows.size || dirtyTabs.size); i++) {
      await (painting || new Promise((r) => setTimeout(r, 10)));
    }
    return { ...paintStats, pending: dirtyWindows.size + dirtyTabs.size };
  },
  async isPinned() {
    try {
      const s = await chrome.action.getUserSettings();
      return !!s.isOnToolbar;
    } catch {
      return undefined;
    }
  },
};

// Tab calls the daemon waits on go before toolbar paints (see PAINT_MAX_DEFER_MS).
for (const name of ["createTab", "activateTab", "moveTab", "queryTabs", "groupTabs", "ungroupTabs", "windowOf", "groupOf"]) {
  const fn = globalThis.wwt[name];
  if (typeof fn !== "function") continue;
  globalThis.wwt[name] = async function (...args) {
    priorityCalls += 1;
    try {
      return await fn.apply(this, args);
    } finally {
      priorityCalls -= 1;
    }
  };
}
