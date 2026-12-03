// BrowserTwin companion: control bar presses (isolated world, top frame, document_start).
//
// The control bar's buttons ("take over", "give back", ?) must work on every page. A page can stop every click at its
// window in the capture phase (games and canvas apps do); the bar, drawn by layer.js inside the page, then never got
// the click, while the toolbar button and Ctrl/Cmd+Shift+Y still worked (seen on Windows).
// This script is registered at document_start, ahead of any page listener at the window, and does one thing: a trusted
// click on one of the layer's own buttons is handed to the layer (`__wwtLayer.hit`) and kept from the page. Every
// other click is left exactly as it is. Kept apart from content.js, which only listens and never stops an event.
(() => {
  "use strict";
  const g = globalThis;
  if (g.__wwtBarClick) return;
  g.__wwtBarClick = true;
  let top = false;
  try {
    top = window.top === window;
  } catch {
    top = false;
  }
  if (!top) return;
  window.addEventListener(
    "click",
    (e) => {
      if (!e.isTrusted) return;
      const layer = g.__wwtLayer;
      if (!layer || typeof layer.hit !== "function" || !layer.hit(e)) return;
      e.stopImmediatePropagation();
      e.preventDefault();
    },
    true,
  );
})();
