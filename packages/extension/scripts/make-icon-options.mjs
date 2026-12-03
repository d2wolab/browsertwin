// Renders neon icon options side by side to choose from (does NOT touch ext/icons):
//   an icon-options.png sheet: options A/B/C × states, light and dark toolbars, 16/32/48 px at 1× and 16 px zoomed ×4
// Run: node packages/extension/scripts/make-icon-options.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STYLES, raster, png } from "./icon-render.mjs";
import { NEON as N, TOOLBAR, contrast } from "./palette.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const STATES = ["agent", "user", "attention", "idle"];
const OPTS = ["A", "B", "C"];
const SIZES = [16, 32, 48];
const Z = 4; // zoom of the 16 px icon

// 5×7 bitmap letters for the option labels (no fonts).
const FONT = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
};

const pad = 10;
const cellW = SIZES.reduce((a, n) => a + n + pad, 0) + 16 * Z + pad; // one toolbar cell
const blockW = cellW * 2 + pad; // light + dark
const labelW = 10;
const rowH = 16 * Z + pad;
const blockH = rowH * STATES.length + pad;
const W = labelW + blockW * OPTS.length + pad;
const HEAD = 56;
const H = HEAD + blockH;
const img = Buffer.alloc(W * H * 4, 255);
const put = (x, y, rgb, a = 255) => {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const o = (y * W + x) * 4; const t = a / 255;
  for (let i = 0; i < 3; i++) img[o + i] = img[o + i] * (1 - t) + rgb[i] * t;
  img[o + 3] = 255;
};
const fill = (x0, y0, w, h, rgb) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) put(x, y, rgb); };
const blit = (r, n, x0, y0, z = 1) => {
  for (let yy = 0; yy < n * z; yy++) for (let xx = 0; xx < n * z; xx++) {
    const o = ((Math.floor(yy / z)) * n + Math.floor(xx / z)) * 4;
    if (r[o + 3]) put(x0 + xx, y0 + yy, [r[o], r[o + 1], r[o + 2]], r[o + 3]);
  }
};
const letter = (ch, x0, y0, s, rgb) => FONT[ch].forEach((row, j) => [...row].forEach((b, i) => { if (b === "1") fill(x0 + i * s, y0 + j * s, s, s, rgb); }));

// Rows: agent, user, attention, idle. Per option: light toolbar cell, dark toolbar cell.
OPTS.forEach((opt, oi) => {
  const bx = labelW + oi * blockW;
  letter(opt, bx + Math.round(blockW / 2) - 15, 8, 6, [20, 20, 28]);
  STATES.forEach((st, si) => {
    const y0 = HEAD + si * rowH;
    ["light", "dark"].forEach((theme, ti) => {
      const x0 = bx + ti * cellW;
      fill(x0, y0, cellW, rowH, TOOLBAR[theme]);
      let x = x0 + pad;
      for (const n of SIZES) {
        blit(raster(STYLES[opt](st, n <= 16), n), n, x, y0 + (rowH - n) / 2);
        x += n + pad;
      }
      blit(raster(STYLES[opt](st, true), 16), 16, x, y0 + pad / 2, Z);
    });
  });
});
const out = path.join(REPO, "docs", "ui", "icon-options.png");
fs.writeFileSync(out, png(img, W, H));

const rows = [
  ["A/C glyph·rim vs dark card (min)", Math.min(...[N.hotPink, N.purple, N.cyan, N.mint, N.alertA, N.alertB].map((c) => contrast(c, N.night)))],
  ["A/C neon rim vs dark toolbar (min)", Math.min(...[N.hotPink, N.purple, N.cyan, N.mint, N.alertA, N.alertB].map((c) => contrast(c, TOOLBAR.dark)))],
  ["A/C dark card vs light toolbar", contrast(N.night, TOOLBAR.light)],
  ["B glyph vs neon card (min)", Math.min(...[N.hotPink, N.purple, N.cyan, N.mint, N.alertA, N.alertB].map((c) => contrast(N.night, c)))],
  ["B white gap vs dark toolbar", contrast(N.white, TOOLBAR.dark)],
  ["C white glyph vs dark card", contrast(N.white, N.night2)],
  ["idle glyph vs dark card (A/C)", contrast(N.idleGlyph, N.night)],
];
for (const [k, v] of rows) console.log(`contrast ${k}: ${v.toFixed(2)}`);
console.log(`options → ${out}`);
