// Icon drawing engine shared by the icon scripts: shapes in a 128-unit space, solid or
// linear-gradient fills with opacity, 4×4 supersampled raster, PNG and SVG output.
// Styles (`STYLES`) turn a state into shapes. No external images or fonts.
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NEON as N, SAGE as G, APRICOT as A, BLUE as B, hex } from "./palette.mjs";

// ---------------------------------------------------------------- geometry (128-unit space)
export const rr = (x, y, w, h, r) => ({ kind: "rr", x, y, w, h, r });
export const grow = (s, d) => ({ ...s, x: s.x - d, y: s.y - d, w: s.w + 2 * d, h: s.h + 2 * d, r: Math.max(0, s.r + d) });
export const star = (cx, cy, R, r) => ({ kind: "poly", pts: Array.from({ length: 8 }, (_, i) => { const a = (i * Math.PI) / 4 - Math.PI / 2; const rad = i % 2 ? r : R; return [cx + rad * Math.cos(a), cy + rad * Math.sin(a)]; }) });
export const circle = (cx, cy, r) => ({ kind: "circle", cx, cy, r });
export const ellipseTop = (cx, cy, rx, ry, maxY) => ({ kind: "ellipse", cx, cy, rx, ry, maxY });
/** Diagonal linear gradient across a shape's box. */
export const grad = (s, stops) => ({ x1: s.x, y1: s.y, x2: s.x + s.w, y2: s.y + s.h, stops });

export const BACK = rr(46, 10, 72, 88, 16);
export const FRONT = rr(10, 30, 76, 88, 16);

/** Glyph shapes of a state, centred on the front card, filled with `fill`. */
export function glyphs(state, small, fill) {
  const cx = FRONT.x + FRONT.w / 2;
  const cy = FRONT.y + FRONT.h / 2;
  const k = small ? 1.45 : 1;
  const g = [];
  if (state === "agent") {
    g.push({ ...star(cx, cy, 27 * k, (small ? 10.5 : 7.5) * k), fill });
    if (!small) g.push({ ...star(cx + 23, cy - 25, 9, 3), fill });
  }
  if (state === "user") {
    g.push({ ...circle(cx, cy - 12 * k, 11.5 * k), fill });
    g.push({ ...ellipseTop(cx, cy + 22 * k, 23 * k, 20 * k, cy + 22 * k), fill });
  }
  if (state === "idle") g.push({ ...rr(cx - 18 * k, cy - 4.5 * k, 36 * k, 9 * k, 4.5 * k), fill });
  if (state === "attention") {
    g.push({ ...rr(cx - 5.5 * k, cy - 26 * k, 11 * k, 34 * k, 5.5 * k), fill });
    g.push({ ...circle(cx, cy + 20 * k, 6.5 * k), fill });
  }
  return g;
}

/** Neon gradients per party (front-card diagonal). */
const NG = {
  ai: (s) => grad(s, [[0, N.hotPink], [0.5, N.purple], [1, N.cyan]]),
  human: (s) => grad(s, [[0, N.cyan], [1, N.mint]]),
  alert: (s) => grad(s, [[0, N.alertA], [1, N.alertB]]),
  idle: (s) => grad(s, [[0, N.idleRim], [1, N.idleRim]]),
};
const parties = (state) => ({
  front: { agent: "ai", user: "human", idle: "idle", attention: "alert" }[state],
  back: { agent: "human", user: "ai", idle: "idle", attention: "ai" }[state],
});

/**
 * Icon styles. Each returns shapes in painter's order.
 *  A "neon sign": near-black cards, thick neon gradient rim, neon gradient glyph, soft halo (≥ 32 px).
 *  B "vivid":     saturated neon gradient cards, near-black glyph, thin near-black outline, white gap.
 *  C "dark glass": dark cards, thin neon rim, white glyph; the back card glows faintly in its colour.
 */
export const STYLES = {
  A(state, small) {
    const p = parties(state);
    const rim = small ? 7 : 5;
    const out = [
      { ...grow(BACK, rim), fill: NG[p.back](BACK) },
      { ...BACK, fill: N.night2 },
    ];
    if (!small && state !== "idle") {
      out.push({ ...grow(FRONT, 16), fill: NG[p.front](FRONT), opacity: 0.12 });
      out.push({ ...grow(FRONT, 11), fill: NG[p.front](FRONT), opacity: 0.22 });
    }
    out.push({ ...grow(FRONT, rim + 5), fill: N.night }); // gap
    out.push({ ...grow(FRONT, rim), fill: NG[p.front](FRONT) });
    out.push({ ...FRONT, fill: N.night });
    out.push(...glyphs(state, small, state === "idle" ? N.idleGlyph : NG[p.front](FRONT)));
    return out;
  },
  B(state, small) {
    const p = parties(state);
    const ol = small ? 5 : 3.5;
    const fillOf = (party, s) => (party === "idle" ? grad(s, [[0, N.idleCardA], [1, N.idleCardB]]) : NG[party](s));
    return [
      { ...grow(BACK, ol), fill: N.night },
      { ...BACK, fill: fillOf(p.back, BACK) },
      { ...grow(FRONT, ol + 6), fill: N.white },
      { ...grow(FRONT, ol), fill: N.night },
      { ...FRONT, fill: fillOf(p.front, FRONT) },
      ...glyphs(state, small, N.night),
    ];
  },
  C(state, small) {
    const p = parties(state);
    const rim = small ? 5 : 3;
    return [
      { ...grow(BACK, rim), fill: NG[p.back](BACK) },
      { ...BACK, fill: N.night2 },
      { ...BACK, fill: NG[p.back](BACK), opacity: state === "idle" ? 0 : 0.35 },
      { ...grow(FRONT, rim + 6), fill: N.night },
      { ...grow(FRONT, rim), fill: NG[p.front](FRONT) },
      { ...FRONT, fill: grad(FRONT, [[0, N.night2], [1, N.night]]) },
      ...glyphs(state, small, state === "idle" ? N.idleGlyph : N.white),
    ];
  },
};

/** Sage gradients per party: one green hue, the AI card darker, the person card lighter. */
const GG = {
  ai: (s) => grad(s, [[0, G.mid], [1, G.soft]]),
  human: (s) => grad(s, [[0, G.light], [1, G.pale]]),
  alert: (s) => grad(s, [[0, G.warmA], [1, G.warmB]]),
  idle: (s) => grad(s, [[0, G.idleA], [1, G.idleB]]),
};

/**
 * G "sage" (an earlier option): calm single-green cards — AI darker, person
 * lighter — green-black glyphs and thin outline, white gap; attention is the one warm card.
 */
STYLES.G = function G_(state, small) {
  const p = parties(state);
  const ol = small ? 5 : 3.5;
  const ink = state === "idle" ? G.idleInk : G.ink;
  return [
    { ...grow(BACK, ol), fill: ink },
    { ...BACK, fill: GG[p.back](BACK) },
    { ...grow(FRONT, ol + 6), fill: G.white },
    { ...grow(FRONT, ol), fill: ink },
    { ...FRONT, fill: GG[p.front](FRONT) },
    ...glyphs(state, small, ink),
  ];
};

/**
 * Arrow pointer centred on (cx, cy): the same proportions as the on-screen agent cursor
 * (`cursorQuad` in packages/overlay/src/geometry.ts: 12 × 17 with the notch at 4.5, 12.5).
 */
export function arrow(cx, cy, s) {
  const x = cx - 6 * s;
  const y = cy - 8.5 * s;
  return { kind: "poly", pts: [[x, y], [x + 12 * s, y + 12.5 * s], [x + 4.5 * s, y + 12.5 * s], [x, y + 17 * s]] };
}

/**
 * Glyph of a state centred at (cx, cy), scale k, in a lighter cut than {@link glyphs}
 * (thinner sparkle and bar) for the flat styles.
 */
export function thinGlyph(state, cx, cy, k, fill) {
  const g = [];
  if (state === "agent") g.push({ ...arrow(cx, cy, 3.1 * k), fill });
  if (state === "user") {
    g.push({ ...circle(cx, cy - 11 * k, 9.5 * k), fill });
    g.push({ ...ellipseTop(cx, cy + 21 * k, 20 * k, 17 * k, cy + 21 * k), fill });
  }
  if (state === "idle") g.push({ ...rr(cx - 16 * k, cy - 3.5 * k, 32 * k, 7 * k, 3.5 * k), fill });
  if (state === "attention") {
    g.push({ ...rr(cx - 4.2 * k, cy - 25 * k, 8.4 * k, 32 * k, 4.2 * k), fill });
    g.push({ ...circle(cx, cy + 18 * k, 5.2 * k), fill });
  }
  return g;
}

/**
 * F "flat apricot" (an earlier option): no outline, no gap. Two flat
 * cards — the front one deep orange, the back one light orange — and a thin white glyph.
 * Idle is warm grey; attention is a deeper rust front card with "!".
 */
STYLES.F = function F_(state, small) {
  const front = { agent: A.front, user: A.front, idle: A.idleFront, attention: A.rust }[state];
  const back = state === "idle" ? A.idleBack : A.light;
  const k = small ? 1.45 : 1;
  const cx = FRONT.x + FRONT.w / 2;
  const cy = FRONT.y + FRONT.h / 2;
  return [{ ...BACK, fill: back }, { ...FRONT, fill: front }, ...thinGlyph(state, cx, cy, k, A.white)];
};

/** O "glyph only" (comparison option): no cards, the state glyph alone in the state colour. */
STYLES.O = function O_(state, small) {
  const fill = { agent: A.front, user: A.front, idle: A.idleFront, attention: A.rust }[state];
  return thinGlyph(state, 64, 66, small ? 2.3 : 1.9, fill);
};

// ---------------------------------------------------------------- SVG path glyphs (Tabler Icons)

/** Flattens SVG path data (M L H V C S Q T A Z, absolute and relative) into closed polygons. */
export function flattenPath(d) {
  const toks = d.match(/[a-zA-Z]|-?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?/g) || [];
  const polys = [];
  let cur = null, x = 0, y = 0, sx = 0, sy = 0, cmd = "", lc = null, lq = null, i = 0;
  const num = () => Number(toks[i++]);
  const isNum = () => i < toks.length && !/^[a-zA-Z]$/.test(toks[i]);
  const line = (nx, ny) => { cur.push([nx, ny]); x = nx; y = ny; };
  const cubic = (x1, y1, x2, y2, ex, ey) => {
    for (let k = 1; k <= 12; k++) {
      const t = k / 12, u = 1 - t;
      cur.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * ex, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * ey]);
    }
    x = ex; y = ey;
  };
  const arc = (rx, ry, phi, large, sweep, ex, ey) => {
    // endpoint → centre parameterisation (SVG 1.1 F.6.5)
    if (rx === 0 || ry === 0) return line(ex, ey);
    rx = Math.abs(rx); ry = Math.abs(ry);
    const c = Math.cos((phi * Math.PI) / 180), s2 = Math.sin((phi * Math.PI) / 180);
    const dx = (x - ex) / 2, dy = (y - ey) / 2;
    const x1 = c * dx + s2 * dy, y1 = -s2 * dx + c * dy;
    const lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
    if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
    const num2 = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
    const co = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num2 / (rx * rx * y1 * y1 + ry * ry * x1 * x1)));
    const cx1 = (co * rx * y1) / ry, cy1 = (-co * ry * x1) / rx;
    const cx = c * cx1 - s2 * cy1 + (x + ex) / 2, cy = s2 * cx1 + c * cy1 + (y + ey) / 2;
    const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    const t1 = ang(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
    let dt = ang((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
    if (!sweep && dt > 0) dt -= 2 * Math.PI;
    if (sweep && dt < 0) dt += 2 * Math.PI;
    const n = Math.max(4, Math.ceil(Math.abs(dt) / (Math.PI / 16)));
    for (let k = 1; k <= n; k++) {
      const t = t1 + (dt * k) / n;
      cur.push([c * rx * Math.cos(t) - s2 * ry * Math.sin(t) + cx, s2 * rx * Math.cos(t) + c * ry * Math.sin(t) + cy]);
    }
    x = ex; y = ey;
  };
  while (i < toks.length) {
    if (!isNum()) cmd = toks[i++];
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case "M": { const nx = num() + ox, ny = num() + oy; cur = [[nx, ny]]; polys.push(cur); x = sx = nx; y = sy = ny; cmd = rel ? "l" : "L"; lc = lq = null; break; }
      case "L": line(num() + ox, num() + oy); lc = lq = null; break;
      case "H": line(num() + (rel ? x : 0), y); lc = lq = null; break;
      case "V": line(x, num() + (rel ? y : 0)); lc = lq = null; break;
      case "C": { const a = [num() + ox, num() + oy, num() + ox, num() + oy, num() + ox, num() + oy]; cubic(...a); lc = [a[2], a[3]]; lq = null; break; }
      case "S": { const r1 = lc ? [2 * x - lc[0], 2 * y - lc[1]] : [x, y]; const a = [num() + ox, num() + oy, num() + ox, num() + oy]; cubic(r1[0], r1[1], ...a); lc = [a[0], a[1]]; lq = null; break; }
      case "Q": { const q = [num() + ox, num() + oy]; const e = [num() + ox, num() + oy]; cubic(x + (2 / 3) * (q[0] - x), y + (2 / 3) * (q[1] - y), e[0] + (2 / 3) * (q[0] - e[0]), e[1] + (2 / 3) * (q[1] - e[1]), e[0], e[1]); lq = q; lc = null; break; }
      case "T": { const q = lq ? [2 * x - lq[0], 2 * y - lq[1]] : [x, y]; const e = [num() + ox, num() + oy]; cubic(x + (2 / 3) * (q[0] - x), y + (2 / 3) * (q[1] - y), e[0] + (2 / 3) * (q[0] - e[0]), e[1] + (2 / 3) * (q[1] - e[1]), e[0], e[1]); lq = q; lc = null; break; }
      case "A": { const a = [num(), num(), num(), num(), num()]; arc(a[0], a[1], a[2], a[3], a[4], num() + ox, num() + oy); lc = lq = null; break; }
      case "Z": x = sx; y = sy; cur && cur.push([sx, sy]); lc = lq = null; break;
      default: i++;
    }
  }
  return polys.filter((p2) => p2.length > 2);
}

const TABLER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "icons-tabler");
/** Path data of a copied Tabler icon (24 × 24), without its invisible bounding box path. */
export function tablerPaths(name) {
  const svg = fs.readFileSync(path.join(TABLER_DIR, `${name}.svg`), "utf8");
  return [...svg.matchAll(/<path\b[^>]*>/g)].map((m) => m[0]).filter((tag) => !/fill="none"/.test(tag)).map((tag) => /\bd="([^"]+)"/.exec(tag)[1]);
}
/** Tabler glyph of each state. */
export const TABLER_GLYPH = { agent: "pointer", user: "user", attention: "alert-circle", idle: "player-pause" };

/** A Tabler glyph as one shape: centred on (cx, cy), the 24-unit box scaled to `size` units. */
export function tablerGlyph(state, cx, cy, size, fill) {
  const ds = tablerPaths(TABLER_GLYPH[state]);
  const s2 = size / 24, tx = cx - size / 2, ty = cy - size / 2;
  const polys = ds.flatMap(flattenPath).map((p2) => p2.map(([px, py]) => [tx + px * s2, ty + py * s2]));
  return { kind: "path", polys, ds, s: s2, tx, ty, fill };
}

/**
 * TA "blue cards + Tabler glyph" (applied): two flat cards without outline — back light blue,
 * front blue — and the white Tabler filled glyph. Attention: coral front card; idle: grey.
 */
STYLES.TA = function TA_(state, small) {
  const front = { agent: B.front, user: B.front, idle: B.idleFront, attention: B.coral }[state];
  const back = state === "idle" ? B.idleBack : B.light;
  const cx = FRONT.x + FRONT.w / 2;
  const cy = FRONT.y + FRONT.h / 2;
  return [{ ...BACK, fill: back }, { ...FRONT, fill: front }, tablerGlyph(state, cx, cy, small ? 70 : 56, B.white)];
};

/** TB "Tabler glyph only" (comparison): the filled glyph alone, blue (attention coral, idle grey). */
STYLES.TB = function TB_(state, small) {
  const fill = { agent: B.front, user: B.front, idle: B.idleFront, attention: B.coral }[state];
  return [tablerGlyph(state, 64, 64, small ? 128 : 112, fill)];
};

// ---------------------------------------------------------------- raster
function inside(s, x, y) {
  switch (s.kind) {
    case "rr": {
      if (x < s.x || x > s.x + s.w || y < s.y || y > s.y + s.h) return false;
      const r = Math.min(s.r, s.w / 2, s.h / 2);
      const qx = Math.min(Math.max(x, s.x + r), s.x + s.w - r);
      const qy = Math.min(Math.max(y, s.y + r), s.y + s.h - r);
      return (x - qx) ** 2 + (y - qy) ** 2 <= r * r;
    }
    case "circle":
      return (x - s.cx) ** 2 + (y - s.cy) ** 2 <= s.r * s.r;
    case "ellipse":
      return y <= s.maxY && ((x - s.cx) / s.rx) ** 2 + ((y - s.cy) / s.ry) ** 2 <= 1;
    case "path": {
      let w = 0;
      for (const p2 of s.polys) {
        for (let i = 0, j = p2.length - 1; i < p2.length; j = i++) {
          const [x0, y0] = p2[j], [x1, y1] = p2[i];
          if (y0 <= y) { if (y1 > y && (x1 - x0) * (y - y0) - (x - x0) * (y1 - y0) > 0) w++; }
          else if (y1 <= y && (x1 - x0) * (y - y0) - (x - x0) * (y1 - y0) < 0) w--;
        }
      }
      return w !== 0;
    }
    case "poly": {
      let c = false;
      const p = s.pts;
      for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
        if (p[i][1] > y !== p[j][1] > y && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) c = !c;
      }
      return c;
    }
  }
  return false;
}

/** Colour of a fill (RGB array or gradient) at (x, y). */
export function colorAt(f, x, y) {
  if (Array.isArray(f)) return f;
  const dx = f.x2 - f.x1, dy = f.y2 - f.y1;
  const t = Math.min(1, Math.max(0, ((x - f.x1) * dx + (y - f.y1) * dy) / (dx * dx + dy * dy)));
  const st = f.stops;
  for (let i = 1; i < st.length; i++) {
    if (t <= st[i][0]) {
      const u = (t - st[i - 1][0]) / (st[i][0] - st[i - 1][0] || 1);
      return st[i][1].map((v, j) => st[i - 1][1][j] + (v - st[i - 1][1][j]) * u);
    }
  }
  return st[st.length - 1][1];
}

/** RGBA raster of shapes, 4×4 supersampling, source-over with per-shape opacity. */
export function raster(shapes, size) {
  const S = 4;
  const k = 128 / size;
  const out = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let R = 0, G = 0, B = 0, A = 0; // premultiplied sums
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const x = (px + (sx + 0.5) / S) * k;
          const y = (py + (sy + 0.5) / S) * k;
          let r = 0, g = 0, b = 0, a = 0;
          for (const s of shapes) {
            if (!inside(s, x, y)) continue;
            const c = colorAt(s.fill, x, y);
            const o = s.opacity ?? 1;
            r = c[0] * o + r * (1 - o); g = c[1] * o + g * (1 - o); b = c[2] * o + b * (1 - o); a = o + a * (1 - o);
          }
          R += r; G += g; B += b; A += a;
        }
      }
      const o = (py * size + px) * 4;
      if (A > 0) { out[o] = R / A; out[o + 1] = G / A; out[o + 2] = B / A; out[o + 3] = Math.round((A / (S * S)) * 255); }
    }
  }
  return out;
}

// ---------------------------------------------------------------- PNG
const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
export function png(rgba, w, h) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- SVG
/** SVG body (defs + shapes); gradient ids get the `idp` prefix so inline icons can share a document. */
export function svgBody(shapes, idp) {
  const defs = [];
  const paint = (f) => {
    if (Array.isArray(f)) return hex(f);
    const id = `${idp}g${defs.length}`;
    defs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${f.x1}" y1="${f.y1}" x2="${f.x2}" y2="${f.y2}">${f.stops.map(([o, c]) => `<stop offset="${o}" stop-color="${hex(c)}"/>`).join("")}</linearGradient>`);
    return `url(#${id})`;
  };
  const shape = (s) => {
    const f = `fill="${paint(s.fill)}"${s.opacity !== undefined ? ` fill-opacity="${s.opacity}"` : ""}`;
    switch (s.kind) {
      case "rr": return `<rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" rx="${s.r}" ${f}/>`;
      case "circle": return `<circle cx="${s.cx}" cy="${s.cy}" r="${s.r}" ${f}/>`;
      case "ellipse": return `<path d="M${s.cx - s.rx} ${s.maxY} A${s.rx} ${s.ry} 0 0 1 ${s.cx + s.rx} ${s.maxY} Z" ${f}/>`;
      case "poly": return `<polygon points="${s.pts.map((p) => p.map((v) => +v.toFixed(2)).join(",")).join(" ")}" ${f}/>`;
      case "path": return `<g transform="translate(${+s.tx.toFixed(3)} ${+s.ty.toFixed(3)}) scale(${+s.s.toFixed(4)})">${s.ds.map((d) => `<path d="${d}" ${f}/>`).join("")}</g>`;
    }
    return "";
  };
  const body = shapes.map(shape).join("");
  return `<defs>${defs.join("")}</defs>${body}`;
}
