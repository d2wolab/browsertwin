// BrowserTwin companion — content script (isolated world).
//
// Rules (the page cannot read or tamper with it): runs only in the extension's isolated world, never
// touches the DOM, defines nothing in the page's world, has no
// web_accessible_resources. It only listens (capture phase, passive) to
// trusted user-level input and forwards a small record to the service worker.
// Agent/user reconciliation happens in the daemon (InputWatcher).
(() => {
  "use strict";
  const g = globalThis;
  if (g.__wwtContent) return;
  g.__wwtContent = true;

  const isTop = (() => {
    try {
      return window.top === window;
    } catch {
      return false;
    }
  })();
  const WHEEL_GAP_MS = 400;
  let lastWheel = 0;
  let alive = true;

  function send(rec) {
    if (!alive) return;
    try {
      const p = chrome.runtime.sendMessage({ wwt: "input", rec });
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
      // Extension context invalidated (reloaded); stop listening.
      alive = false;
    }
  }

  // Diagnostics only (WWT_CONTROL_DIAG): whether the page had focus when the event arrived. Reads, never writes.
  function pageState() {
    try {
      return { focus: document.hasFocus(), vis: document.visibilityState };
    } catch {
      return {};
    }
  }

  function base(e, type) {
    return {
      type,
      at: Date.now(),
      top: isTop,
      x: typeof e.clientX === "number" ? e.clientX : undefined,
      y: typeof e.clientY === "number" ? e.clientY : undefined,
      sx: typeof e.screenX === "number" ? e.screenX : undefined,
      sy: typeof e.screenY === "number" ? e.screenY : undefined,
      ...pageState(),
    };
  }

  const opts = { capture: true, passive: true };

  // Events on the rich layer (ext/layer.js, same isolated world) are the layer's own
  // buttons, not page input: they must not count as a take-over by themselves.
  const ours = (e) => {
    const l = g.__wwtLayer;
    return !!(l && typeof l.owns === "function" && l.owns(e.target));
  };

  window.addEventListener(
    "pointerdown",
    (e) => {
      if (!e.isTrusted || ours(e)) return;
      const r = base(e, "pointerdown");
      r.button = e.button;
      r.pointerType = e.pointerType;
      send(r);
    },
    opts,
  );

  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.isTrusted || ours(e)) return;
      send({
        type: "keydown",
        at: Date.now(),
        top: isTop,
        key: e.key,
        code: e.code,
        keyCode: e.keyCode,
        mods: (e.ctrlKey ? 1 : 0) | (e.shiftKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0),
        repeat: e.repeat,
        composing: e.isComposing,
        ...pageState(),
      });
    },
    opts,
  );

  window.addEventListener(
    "wheel",
    (e) => {
      if (!e.isTrusted || ours(e)) return;
      const now = Date.now();
      if (now - lastWheel < WHEEL_GAP_MS) return;
      lastWheel = now;
      send(base(e, "wheel"));
    },
    opts,
  );

  for (const type of ["paste", "drop", "dragstart"]) {
    window.addEventListener(
      type,
      (e) => {
        if (!e.isTrusted || ours(e)) return;
        send(base(e, type));
      },
      opts,
    );
  }
})();
