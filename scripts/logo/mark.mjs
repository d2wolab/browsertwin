/**
 * The BrowserTwin mark: two overlapping circles, the front one drawn as a browser globe.
 * Used by apply.mjs (the product icons). Pure SVG strings.
 * @module
 */
import { createRequire } from "node:module";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const INK = "#111111";
export const PAPER = "#ffffff";
let uidN = 0;
/** Element ids: `prefix` keeps several inline copies apart (the bar renames "wwt-" for its chip copy). */
let idPrefix = "u";
export const setIdPrefix = (p) => { idPrefix = p; };
const uid = () => `${idPrefix}${++uidN}`;

/**
 * The mark in one colour `fg`. g = geometry {c1, c2, cy, r, w, cut}; state = running | stopped | error.
 * Returns SVG markup (defs + shapes).
 */
export function mark(kind, fg, g, state = "running") {
  const { c1, c2, cy, r, w, cut } = g;
  const disc = r + w / 2; // front shape's outer radius (ring radius + half the line)
  const gap = w * 0.75;
  const id = uid();
  const square = kind === "C";
  const half = disc * 0.9; // window half size, a little smaller so its area matches the disc
  const corner = half * 0.36;
  const frontShape = (grow, attrs) =>
    square
      ? `<rect x="${c1 - half - grow}" y="${cy - half - grow}" width="${2 * (half + grow)}" height="${2 * (half + grow)}" rx="${corner + grow}" ${attrs}/>`
      : `<circle cx="${c1}" cy="${cy}" r="${disc + grow}" ${attrs}/>`;
  // Back ring, cut away around the front shape.
  const back =
    `<mask id="b${id}"><rect x="-1000" y="-1000" width="3000" height="3000" fill="#fff"/>${frontShape(gap, 'fill="#000"')}</mask>` +
    `<circle cx="${c2}" cy="${cy}" r="${r}" fill="none" stroke="${fg}" stroke-width="${w}" mask="url(#b${id})"/>`;

  // Details drawn as strokes of width `cut` (black in the cut-out mask, or fg on a hollow front).
  const top = square ? cy - half : cy - disc;
  const left = square ? c1 - half : c1 - disc;
  const right = square ? c1 + half : c1 + disc;
  const details = () => {
    if (state === "error") {
      const s = disc / 88;
      return `<line x1="${c1}" y1="${cy - 42 * s}" x2="${c1}" y2="${cy + 14 * s}" stroke-width="${cut * 1.5}" stroke-linecap="round"/>` +
        `<circle cx="${c1}" cy="${cy + 40 * s}" r="${cut * 0.95}" stroke="none"/>`;
    }
    if (kind === "A") {
      return `<line x1="${left - 2}" y1="${cy}" x2="${right + 2}" y2="${cy}" stroke-width="${cut}"/>` +
        `<ellipse cx="${c1}" cy="${cy}" rx="${disc * 0.42}" ry="${disc + 2}" fill="none" stroke-width="${cut}"/>`;
    }
    // B, C: a title bar cut right across the top, with three window dots in it (the dots fade out below ~24 px).
    const h = square ? half : disc;
    const bar = cy - h * 0.38;
    const dotY = (top + bar) / 2 + (square ? 0 : h * 0.06);
    const dots = [-0.5, -0.2, 0.1].map((t) => `<circle cx="${c1 + h * t}" cy="${dotY}" r="${cut * 0.62}" stroke="none"/>`).join("");
    return `<line x1="${left - 2}" y1="${bar}" x2="${right + 2}" y2="${bar}" stroke-width="${cut}"/>` + dots;
  };

  if (state === "stopped") {
    // Same mark as a line drawing: hollow front, details drawn on it. Full opacity (it must stay readable).
    const inner = square
      ? `<rect x="${c1 - half + w / 2}" y="${cy - half + w / 2}" width="${2 * half - w}" height="${2 * half - w}" rx="${corner - w / 2}"/>`
      : `<circle cx="${c1}" cy="${cy}" r="${disc - w / 2}"/>`;
    const clip = `<clipPath id="c${id}">${inner}</clipPath>`;
    return back + clip +
      frontShape(-w / 2, `fill="none" stroke="${fg}" stroke-width="${w}"`) +
      `<g stroke="${fg}" fill="${fg}" clip-path="url(#c${id})">${details()}</g>`;
  }
  const m = `<mask id="f${id}"><rect x="-1000" y="-1000" width="3000" height="3000" fill="#fff"/><g stroke="#000" fill="#000">${details()}</g></mask>`;
  return back + m + frontShape(0, `fill="${fg}" mask="url(#f${id})"`);
}

// 512 grid (tiles) and 20 grid (bare mark), as in the sibling app's mark.
export const G512 = { c1: 256 - 54, c2: 256 + 54, cy: 256, r: 76, w: 24, cut: 15 };
export const G20 = { c1: 10 - 2.7, c2: 10 + 2.7, cy: 10, r: 3.9, w: 1.7, cut: 1.05 };

export const bare = (kind, fg = "currentColor", size, state) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"${size ? ` width="${size}" height="${size}"` : ""}>${mark(kind, fg, G20, state)}</svg>`;
// Menu bar: the mark is wide and short, so the tray image crops the 20 grid to the mark's width (2.4..17.6).
export const trayMark = (kind, fg, size, state) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="2.4 2.4 15.2 15.2"${size ? ` width="${size}" height="${size}"` : ""}>${mark(kind, fg, G20, state)}</svg>`;
export const tile = (kind, dark = true, size) => {
  const [ground, fg] = dark ? [INK, PAPER] : [PAPER, INK];
  const edge = dark ? "" : ' stroke="#00000026" stroke-width="3"';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"${size ? ` width="${size}" height="${size}"` : ""}>` +
    `<rect x="30" y="30" width="452" height="452" rx="108" fill="${ground}"${edge}/>${mark(kind, fg, G512)}</svg>`;
};

export function loadPlaywright() {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const tries = [process.env.PLAYWRIGHT_DIR, repo, join(repo, "../../../../workworktwin/app"), join(repo, "../workworktwin/app")].filter(Boolean);
  for (const d of tries) {
    try { return createRequire(join(d, "/"))("playwright"); } catch { /* next */ }
  }
  throw new Error("playwright not found: set PLAYWRIGHT_DIR to a folder whose node_modules has playwright");
}
// A Playwright build whose own headless shell is missing can borrow another cached one (never the user's Chrome).
export function headlessShell() {
  if (process.env.PW_CHROMIUM) return process.env.PW_CHROMIUM;
  const cache = join(process.env.HOME ?? "", "Library/Caches/ms-playwright");
  if (!existsSync(cache)) return undefined;
  const dirs = readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse();
  for (const d of dirs) {
    const exe = join(cache, d, "chrome-headless-shell-mac-arm64/chrome-headless-shell");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}


/** Playwright's own headless Chromium (never the user's Chrome). */
export async function launchHeadless() {
  const { chromium } = loadPlaywright();
    try { return await chromium.launch(); } catch { return await chromium.launch({ executablePath: headlessShell() }); }
}

/** Rasterises an SVG string to a PNG file at `size` × `size` (transparent background). */
export async function raster(browser, svg, size, file) {
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  const s = svg.replace(/^<svg ([^>]*?)( width="\d+" height="\d+")?>/, `<svg $1 width="${size}" height="${size}">`);
  await page.setContent(`<html><body style="margin:0;background:transparent">${s}</body></html>`);
  await page.screenshot({ path: file, omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  await page.close();
}

/** A coloured tile (any `ground`) with the white mark in a state: extension toolbar states, Windows tray. */
export const stateTile = (kind, ground, state = "running", size) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"${size ? ` width="${size}" height="${size}"` : ""}>` +
  `<rect x="30" y="30" width="452" height="452" rx="108" fill="${ground}"/>${mark(kind, PAPER, G512, state)}</svg>`;
