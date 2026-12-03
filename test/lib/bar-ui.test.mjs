// The in-page bar (packages/extension/ext/layer.js) and the floating bar window (apps/menubar/ui) share one look:
// packages/extension/bar-ui/bar.css → scripts/make-bar-ui.mjs. These check the generated copies are current.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { barCssJs } from "../../scripts/make-bar-ui.mjs";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const STALE = "stale: run node scripts/make-bar-ui.mjs";

test("one bar look for the page layer and the bar window", () => {
  const css = read("packages/extension/bar-ui/bar.css");
  assert.equal(read("packages/extension/ext/bar-css.js"), barCssJs(css), `ext/bar-css.js ${STALE}`);
  assert.equal(read("apps/menubar/ui/bar-ui.css"), css, `apps/menubar/ui/bar-ui.css ${STALE}`);
  assert.equal(read("apps/menubar/ui/icon-svg.js"), read("packages/extension/ext/icon-svg.js"), `icon-svg.js ${STALE}`);
  // both hosts use it: the layer through BAR_CSS, the window through its stylesheet
  assert.match(read("packages/extension/ext/layer.js"), /\$\{BAR_CSS\}/);
  assert.match(read("apps/menubar/ui/bar.html"), /href="bar-ui\.css"/);
  // bar-css.js goes in before layer.js (mesh-pace.js, the cloth mesh pacer, sits just before layer.js: 35-e2e-rest)
  assert.match(read("packages/extension/ext/sw.js"), /"bar-css\.js", "i18n\.js", "mesh-pace\.js", "confirm-ring\.js", "layer\.js"/);
  // the look itself is not repeated in the hosts
  for (const host of ["packages/extension/ext/layer.js", "apps/menubar/ui/bar.css"]) {
    assert.doesNotMatch(read(host), /\.bar button\.give \{/, `${host} repeats the shared look`);
  }
});

test("bar window words exist in every language table", () => {
  const keys = [...read("apps/menubar/ui/bar.js").matchAll(/t\("(bar\.[A-Za-z]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length >= 10);
  const en = JSON.parse(read("i18n/en.json"));
  for (const k of new Set(keys)) assert.ok(en[k], `${k} missing in i18n/en.json`);
});
