// Which way the floating bar's card opens (apps/menubar/ui/bar-open.js): upwards by default,
// downwards when the room above is too small and the room below larger, the message list cut when neither side fits.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../../apps/menubar/ui/bar-open.js", import.meta.url), "utf8");
const box = {};
vm.runInNewContext(src, { globalThis: box });
const { openWay } = box.WWT_BAR_OPEN;

test("upwards when there is room above", () => {
  assert.deepEqual({ ...openWay({ above: 600, below: 14 }, 250, false) }, { down: false, cut: 0 });
  assert.deepEqual({ ...openWay({ above: 250, below: 900 }, 250, false) }, { down: false, cut: 0 });
});

test("downwards when the room above is too small and the room below larger", () => {
  assert.deepEqual({ ...openWay({ above: 20, below: 700 }, 250, false) }, { down: true, cut: 0 });
});

test("stays upwards (and cuts) when below is not larger", () => {
  assert.deepEqual({ ...openWay({ above: 200, below: 150 }, 250, false) }, { down: false, cut: 50 });
});

test("a small window: the side with more room, the list cut by what is missing", () => {
  assert.deepEqual({ ...openWay({ above: 40, below: 180 }, 250, false) }, { down: true, cut: 70 });
  assert.deepEqual({ ...openWay({ above: 180, below: 40 }, 250, false) }, { down: false, cut: 70 });
});

test("open downwards, it stays downwards while it fits (no flip on a tab switch)", () => {
  assert.deepEqual({ ...openWay({ above: 300, below: 300 }, 250, true) }, { down: true, cut: 0 });
  assert.deepEqual({ ...openWay({ above: 300, below: 200 }, 250, true) }, { down: false, cut: 0 });
});

test("nothing to open keeps its side; no room known yet: upwards as before", () => {
  assert.deepEqual({ ...openWay({ above: 0, below: 900 }, 0, false) }, { down: false, cut: 0 });
  // closing keeps its side (no flip for a frame while the window still holds the card)
  assert.deepEqual({ ...openWay({ above: 20, below: 900 }, 0, true) }, { down: true, cut: 0 });
  assert.deepEqual({ ...openWay(null, 250, false) }, { down: false, cut: 0 });
});

test("the bar screen loads it before bar.js", () => {
  const html = readFileSync(new URL("../../apps/menubar/ui/bar.html", import.meta.url), "utf8");
  assert.ok(html.indexOf('src="bar-open.js"') > 0 && html.indexOf('src="bar-open.js"') < html.indexOf('src="bar.js"'));
});
