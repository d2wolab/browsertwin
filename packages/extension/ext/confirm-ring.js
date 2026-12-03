// Ghost approval ring: a 2 px border in the "need" orange around the one control the engine asks the person
// about (layer state `confirmRing: { x, y, width, height }` in viewport px, or null). Drawn by the rich layer inside its
// own closed shadow root (layer.js calls draw on each render): nothing is added to the page, it takes no clicks, and
// it shows only while the agent's space waits for that answer. Kept in its own file so the layer's code is not touched.
(() => {
  const g = globalThis;
  if (g.__wwtConfirmRing) return;
  const NEED = "#ffab5c"; // apps/menubar/ui/bar.css --need
  const PAD = 3;
  let box = null;
  g.__wwtConfirmRing = {
    draw(root, rect) {
      const ok = rect && [rect.x, rect.y, rect.width, rect.height].every((n) => typeof n === "number" && Number.isFinite(n)) && rect.width > 0 && rect.height > 0;
      if (!ok || !root) {
        if (box) box.remove();
        box = null;
        return;
      }
      if (!box || box.parentNode !== root) {
        box = document.createElement("div");
        box.style.cssText = `position:fixed;pointer-events:none;box-sizing:border-box;border:2px solid ${NEED};border-radius:6px;z-index:2147483647;margin:0;padding:0`;
        root.appendChild(box);
      }
      box.style.left = `${Math.round(rect.x - PAD)}px`;
      box.style.top = `${Math.round(rect.y - PAD)}px`;
      box.style.width = `${Math.round(rect.width + 2 * PAD)}px`;
      box.style.height = `${Math.round(rect.height + 2 * PAD)}px`;
    },
  };
})();
