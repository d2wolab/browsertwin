#!/usr/bin/env node
/**
 * Writes the product icons from the mark (the globe).
 *
 *   node scripts/logo/apply.mjs [--only menubar|extension]
 *
 * Menu bar app (apps/menubar/icons/):
 *   tray-running|stopped|error.png   36 px black + alpha macOS templates: filled globe / line globe / "!"
 *   tray-*-color.png                 32 px Windows tray, black / white only: running = black tile,
 *                                    white mark; stopped = white tile, black mark (no edge); error = black tile, white "!"
 *   icon.png                         512 px app icon: white mark on the black tile
 *   icon.ico                         Windows app icon (16·24·32·48·64·256, PNG entries); tauri-build embeds it in the .exe
 * Extension (packages/extension/ext/; file contents only, manifest untouched):
 *   icons/<state>-<16|32|48|128>.png toolbar states on coloured tiles; icons/svg/<state>.svg;
 *   icon-svg.js                      the same as inline SVG, plus the bare marks the control bar shows
 *   icons/icon-<n>.png               default toolbar/store icon: the brand tile
 * States are told apart by the mark's shape as well as the tile colour:
 *   agent = blue tile, filled globe · user = black tile, line globe · idle = grey tile, line globe ·
 *   attention = coral tile, "!" in the front circle.
 * @module
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { G512, INK, PAPER, launchHeadless, mark, raster, setIdPrefix, stateTile, tile, trayMark } from "./mark.mjs";
import { BLUE } from "../../packages/extension/scripts/palette.mjs";

const KIND = "A";
const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
const hex = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
export const STATE_TILES = {
  agent: [hex(BLUE.front), "running"],
  user: [INK, "stopped"],
  idle: [hex(BLUE.idleFront), "stopped"],
  attention: [hex(BLUE.coral), "error"],
};

/** An .ico file holding PNG images (Windows Vista and later; rc.exe and the `ico` crate read them). */
export function ico(sizes, pngs) {
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2); // icon
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((n, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(n >= 256 ? 0 : n, e); // 0 means 256
    head.writeUInt8(n >= 256 ? 0 : n, e + 1);
    head.writeUInt8(0, e + 2); // no palette
    head.writeUInt8(0, e + 3);
    head.writeUInt16LE(1, e + 4); // planes
    head.writeUInt16LE(32, e + 6); // bits per pixel
    head.writeUInt32LE(pngs[i].length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += pngs[i].length;
  });
  return Buffer.concat([head, ...pngs]);
}

const browser = await launchHeadless();
if (!only || only === "menubar") {
  const icons = join(repo, "apps/menubar/icons");
  // Windows tray: black / white only (inverted per state; no border on the white tile)
  const trayTile = (st) => st === "stopped"
    ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect x="30" y="30" width="452" height="452" rx="108" fill="${PAPER}"/>${mark(KIND, INK, G512, st)}</svg>`
    : stateTile(KIND, INK, st); // running and error: black tile, white mark (no red)
  for (const st of ["running", "stopped", "error"]) {
    await raster(browser, trayMark(KIND, "#000", undefined, st), 36, join(icons, `tray-${st}.png`));
    await raster(browser, trayTile(st), 32, join(icons, `tray-${st}-color.png`));
  }
  await raster(browser, tile(KIND, true), 512, join(icons, "icon.png"));
  const sizes = [16, 24, 32, 48, 64, 256];
  const pngs = [];
  for (const n of sizes) {
    const f = join(icons, `.ico-${n}.png`);
    await raster(browser, tile(KIND, true), n, f);
    pngs.push(readFileSync(f));
    rmSync(f);
  }
  writeFileSync(join(icons, "icon.ico"), ico(sizes, pngs));
  console.log("menu bar icons written");
}
if (!only || only === "extension") {
  const ext = join(repo, "packages/extension/ext");
  mkdirSync(join(ext, "icons/svg"), { recursive: true });
  const inline = {};
  for (const [st, [ground, shape]] of Object.entries(STATE_TILES)) {
    for (const n of [16, 32, 48, 128]) await raster(browser, stateTile(KIND, ground, shape), n, join(ext, "icons", `${st}-${n}.png`));
    writeFileSync(join(ext, "icons/svg", `${st}.svg`), stateTile(KIND, ground, shape, 128) + "\n");
    // Ids start with "wwt-" so the bar's chip copy can rename them (layer.js replaces "wwt-" with "wwtc-").
    setIdPrefix(`wwt-${st}-`);
    inline[st] = stateTile(KIND, ground, shape, 20);
    setIdPrefix("u");
  }
  for (const n of [16, 32, 48, 128]) await raster(browser, tile(KIND, true), n, join(ext, "icons", `icon-${n}.png`));
  // The control bar is black: there it shows the bare mark (no tile), white, coral while it waits for the person.
  const marks = {};
  for (const [st, [, shape]] of Object.entries(STATE_TILES)) {
    setIdPrefix(`wwt-m-${st}-`);
    marks[st] = trayMark(KIND, st === "attention" ? "#f2a68f" : "#ffffff", 20, shape);
    setIdPrefix("u");
  }
  writeFileSync(join(ext, "icon-svg.js"), `// Generated by scripts/logo/apply.mjs. Inline SVG for the in-page layer (isolated world):\n// __wwtIconSvg = the toolbar state icons, __wwtMarkSvg = the bare mark the control bar shows.\nglobalThis.__wwtIconSvg = ${JSON.stringify(inline, null, 2)};\nglobalThis.__wwtMarkSvg = ${JSON.stringify(marks, null, 2)};\n`);
  console.log("extension icons written");
}
await browser.close();
