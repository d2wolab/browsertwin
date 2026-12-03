#!/usr/bin/env node
/**
 * Menu bar app icons: the wwt-lite globe mark.
 * The drawing lives in scripts/logo/mark.mjs.
 *
 *   node apps/menubar/scripts/gen-icons.mjs
 *
 * 1. Runs scripts/logo/apply.mjs --only menubar: icons/tray-{running,stopped,error}.png (36 px macOS
 *    templates), icons/tray-*-color.png (32 px, Windows, light taskbar), icons/icon.png, icons/icon.ico.
 * 2. Writes the tray icons this file draws:
 *    icons/tray-turn.png              36 px macOS template: "your turn" (the mark a little smaller, a dot
 *                                     in the cut-away top right corner)
 *    icons/tray-turn-color.png        32 px Windows, light taskbar: black tile, white dot with a black ring
 *    icons/tray-<state>-color-dark.png 32 px Windows, dark taskbar: the light set with black and white swapped
 *                                     (running/error = white tile, black mark; stopped = black tile, white line mark;
 *                                     turn = white tile, black dot with a white ring)
 * Needs Playwright (PLAYWRIGHT_DIR) for the SVG raster. Importing this file only gives the SVG builders.
 * @module
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { G20, G512, INK, PAPER, mark } from "../../../scripts/logo/mark.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const KIND = "A";

/** macOS template, "your turn": the mark at 92 % with a dot top right and a clear gap round it. */
export function macTurn() {
  const s = 0.92, o = 10 * (1 - s);
  const [cx, cy, r, gap] = [15.4, 4.6, 2.2, 1.0];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="2.4 2.4 15.2 15.2"><mask id="tm"><rect x="-10" y="-10" width="40" height="40" fill="#fff"/><circle cx="${cx}" cy="${cy}" r="${r + gap}" fill="#000"/></mask>` +
    `<g mask="url(#tm)"><g transform="translate(${o} ${o}) scale(${s})">${mark(KIND, "#000", G20, "running")}</g></g><circle cx="${cx}" cy="${cy}" r="${r}" fill="#000"/></svg>`;
}

/**
 * Windows tray tile. `dark` = the set for a dark taskbar (black and white swapped).
 * state: running | stopped | error | turn. Light set running/stopped/error match apply.mjs.
 */
export function winTile(state, dark = false) {
  const [ink, paper] = dark ? [PAPER, INK] : [INK, PAPER];
  // stopped: the tile takes the taskbar's own tone (white on light, black on dark) and the mark is a line drawing
  const ground = state === "stopped" ? paper : ink;
  const fg = state === "stopped" ? ink : paper;
  const shape = state === "turn" ? "running" : state;
  const body = `<rect x="30" y="30" width="452" height="452" rx="108" fill="${ground}"/>${mark(KIND, fg, G512, shape)}`;
  // "your turn": a dot on the tile corner, the tile's opposite tone, ringed in the tile's tone so it
  // stays apart from the taskbar of either tone
  const dot = state === "turn" ? `<circle cx="418" cy="94" r="94" fill="${ink}"/><circle cx="418" cy="94" r="62" fill="${paper}"/>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${body}${dot}</svg>`;
}

export const STATES = ["stopped", "running", "turn", "error"];

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = spawnSync(process.execPath, [join(repo, "scripts/logo/apply.mjs"), "--only", "menubar"], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
  const { launchHeadless, raster } = await import("../../../scripts/logo/mark.mjs");
  const icons = join(repo, "apps/menubar/icons");
  const browser = await launchHeadless();
  await raster(browser, macTurn(), 36, join(icons, "tray-turn.png"));
  await raster(browser, winTile("turn"), 32, join(icons, "tray-turn-color.png"));
  for (const st of STATES) await raster(browser, winTile(st, true), 32, join(icons, `tray-${st}-color-dark.png`));
  await browser.close();
  console.log("tray turn and dark taskbar icons written");
}
