// wwt-lite companion — "rich" in-page status layer (isolated world).
//
// Draws, while the agent is in control: a wide, soft monotone glow along the window edges
// that swells gently like a flag seen through frosted glass (blurred wave masks moved by
// transform only), a faint white dot grid (`grid`, on by default) with a slow light band, a brighter
// patch and a short comet tail of dots at the agent's pointer, the agent's cursor (`cursor`, rich style)
// with its label attached, and a control bar at the bottom centre (take over / ■ stop, or resume while
// the user has control).
//
// What a page can see of the layer: exactly one element appended to <html>
// while the layer is shown (a closed shadow root holds everything else), with
// `pointer-events: none` except on the bar. Nothing is defined in the page's
// JS world. The layer is removed entirely when hidden.
(() => {
  "use strict";
  const g = globalThis;
  if (g.__wwtLayer) return;

  const isTop = (() => {
    try {
      return window.top === window;
    } catch {
      return false;
    }
  })();

  /**
   * Every word the bar and chip show, in the UI language (`state.lang`, the daemon's WWT_UI_LANG; twelve languages).
   * The words come from i18n/<lang>.json through ext/i18n.js (injected before this
   * file, `bar.*` keys); a word a language lacks, or a missing table, falls back to English.
   */
  const EN = {
    agent: "Agent in control", user: "You're in control", wait: "Your turn",
    take: "Take over", stop: "Stop", give: "Resume", task: "Task",
    stopTip: "Stop task", stopAsk: "Stop this task?", cancel: "Cancel",
    fold: "Collapse", expand: "Expand", grip: "Drag to move · double-click to reset",
    nav: "Navigating", read: "Reading page",
    shield: "The agent is working. To use the page yourself, press Take over",
    handoffTitle: "The agent asks you to",
    handoffDefault: "The agent paused here. Do what is needed, then press Resume.",
    handoffBack: "When you are done, press Resume or {key}.",
    handoffBackNoKey: "When you are done, press Resume.",
    handoffLeft: "Looks like you signed in. Press Resume to let the agent go on.",
  };
  function words(lang) {
    const all = g.__wwtI18n || {};
    const table = all[lang] || {};
    const en = all.en || {};
    const out = {};
    for (const k of Object.keys(EN)) out[k] = table[`bar.${k}`] ?? en[`bar.${k}`] ?? EN[k];
    return out;
  }

  // Palette: ext/palette.js (generated from scripts/palette.mjs) is injected before this file.
  const PAL = g.__wwtPalette || {
    glow: ["#858585", "#a6a6a6", "#c7c7c7", "#e5e5e5"],
    user: ["#a6a6a6", "#e5e5e5"],
    status: "#8cb2f6",
    focus: "#6fa0f4",
    bar: "rgba(26,26,26,0.84)",
    dots: { color: "#ffffff", content: 0.35, glow: 0.65, lit: 1, haze: "#a6a6a6" },
    cursor: { body: "#1a1a1a", rim: "#ffffff", glow: "#3a82e6" },
    clouds: { dark: "#242424", light: "#f2f2f2" },
    pill: "rgba(36,36,36,0.92)",
  };
  const [C1, C2, C3, C4] = PAL.glow; // deep → light, one hue
  const ST = PAL.status || C2; // status text and progress on the dark bar
  const DOT = { color: "#ffffff", content: 0.35, glow: 0.65, lit: 1, haze: C3, ...(PAL.dots || {}) };
  const CUR = { body: "#1a1a1a", rim: "#ffffff", glow: "#3a82e6", ...(PAL.cursor || {}) };
  const rgba = (h, a) => `rgba(${parseInt(h.slice(1, 3), 16)},${parseInt(h.slice(3, 5), 16)},${parseInt(h.slice(5, 7), 16)},${a})`;

  /** Edge depth (CSS px): a wide soft glow while the agent is in control, a thin line otherwise. */
  // Base and wave layers are tuned a quarter stronger than the first version.
  const THICK = 104;
  const THIN = 3;
  /**
   * Dot grid spacing and dot radius (CSS px). A larger radius (0.55)
   * looked too heavy, and a dot on Windows looked bigger than on the Mac, so the radius stays at 0.35.
   */
  const DOT_GAP = 8;
  const DOT_R = 0.35;
  /**
   * Alpha of the resting grey dots: the one value to change for clearer or fainter dots. 0.22 still read too dark;
   * 0.12 was chosen by comparing renders at 0.22 / 0.16 / 0.12 / 0.08, and the work-time light is reduced with it.
   */
  const DOT_REST_A = 0.12;
  /**
   * How strongly the work-time light marks grid dots (wave crest, pointer patch and pulse, comet tail, click ripple), as a
   * factor on the strengths tuned at DOT_REST_A 0.22. It follows DOT_REST_A at the same ratio, so
   * DOT_REST_A stays the one value to change.
   */
  const DOT_LIT_K = DOT_REST_A / 0.22;
  /**
   * Soft waves inside the glow: each layer is a tile of width P whose inner edge is a sum of
   * sines (integer harmonics, so the tile repeats), blurred inside the mask image, so there is
   * no sharp boundary — the glow only swells and recedes as the layers drift one way at
   * different speeds (a flag in the wind, seen through frosted glass).
   */
  const WAVES = [
    { P: 300, base: 0.38, amps: [7, 3, 1.4], phase: [0, 1.3, 2.1], T: 6.5, o: 0.62 },
    { P: 560, base: 0.58, amps: [10, 4.5, 2], phase: [1.9, 0.2, 2.8], T: 11.5, o: 0.44 },
  ];
  const COLOR_PERIOD = 720;
  /** Period of the soft vertical light band that sweeps left to right through the dot grid (CSS px), and its time. */
  const SWELL = 1400;
  const SWELL_S = 14;
  /** Size of the pulsing patch of dots around the agent's pointer (a multiple of 2 × DOT_GAP). */
  const PULSE = 96;
  /** Comet tail: grid dots along the pointer's path light up and fade (count, fade time). */
  const TAIL = 10;
  const TAIL_MS = 500;
  /**
   * Cloth mesh: the window is a piece of cloth in the wind. A mesh of large cells and the white dot
   * grid are drawn on one canvas; every mesh corner and every dot is pushed by the same travelling sine waves, so
   * the cell lines bend and the cells and dots sway together. A cell is shaded by the slope of the cloth at its
   * centre (folds turned to the light are lighter, the others darker). Its values are `V` (next to `meshFrame`);
   * its resting dots are the grid's resting dots (DOT_REST_A, grey C2), the crest and the pointer patch light them white.
   *  MESH_FPS    frames per second (full rate; ext/mesh-pace.js lowers it on a slow PC)
   */
  const MESH_FPS = 30;
  /** Floating pointer: how far it drifts up and down from the exact point (CSS px), the time of one drift (s), and how long after the last move it starts (ms). */
  /** Patch of dots around the agent's pointer: brightness at the centre (alpha), and its factor over a dark page. Size: PULSE. */
  const PATCH_A = 0.7 * DOT_LIT_K;
  const PATCH_DARK = 0.85;
  const FLOAT_PX = 1.5;
  const FLOAT_S = 2.6;
  const FLOAT_AFTER_MS = 450;  /** Agent cursor (28×28 box, CSS px); the arrow tip — the click point — is at TIP inside the box. */
  const CUR_BOX = 28;
  const TIP = { x: 3.3, y: 4.1 };
  /**
   * Drawn size over the 28 px design box (a bit larger so it is easy to see): the box is
   * CUR_PX on the page, the tip (click point) at TIP_PX.
   */
  const CUR_SCALE = 1.22;
  const CUR_PX = Math.round(CUR_BOX * CUR_SCALE);
  const TIP_PX = { x: +(TIP.x * CUR_PX / CUR_BOX).toFixed(2), y: +(TIP.y * CUR_PX / CUR_BOX).toFixed(2) };
  /**
   * The cursor stays where the agent's pointer stopped: full for LINGER_MS, then it dims slowly to REST (it never
   * disappears while the agent is in control). On a new page it starts dim at the daemon's last known pointer of
   * the tab (`state.pointer`), or near the middle of the window when the agent has not used the mouse yet.
   */
  const LINGER_MS = 3000;
  const REST = 0.92; // at rest it stays clear (0.35 made the cursor too faint)
  function waveMask(w) {
    const H = THICK;
    const pts = [];
    for (let x = 0; x <= w.P; x += 4) {
      let y = w.base * H;
      w.amps.forEach((A, i) => (y += A * Math.sin((2 * Math.PI * (i + 1) * x) / w.P + w.phase[i])));
      pts.push(`${x} ${Math.max(4, Math.min(H - 8, y)).toFixed(1)}`);
    }
    const last = pts[pts.length - 1].split(" ")[1];
    // Blur in the image itself (rasterised once per tile), not a CSS filter on a moving layer.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w.P}" height="${H}"><defs><filter id="b" x="-10%" y="-50%" width="120%" height="200%"><feGaussianBlur stdDeviation="7"/></filter><linearGradient id="f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-opacity="1"/><stop offset="1" stop-opacity=".35"/></linearGradient></defs><path filter="url(#b)" fill="url(#f)" d="M-20 -20H${w.P + 20}V${last}L${pts.reverse().join("L")}L-20 ${pts[pts.length - 1].split(" ")[1]}Z"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  }
  const WAVE_CSS = WAVES.map(
    (w, i) => `.w${i} { width: calc(100% + ${w.P}px); left: -${w.P}px; opacity: ${w.o};
  -webkit-mask: ${waveMask(w)} 0 0 / ${w.P}px ${THICK}px repeat-x; mask: ${waveMask(w)} 0 0 / ${w.P}px ${THICK}px repeat-x;
  animation: flow${i} ${w.T}s linear infinite; }
@keyframes flow${i} { from { transform: translate3d(0,0,0); } to { transform: translate3d(${w.P}px,0,0); } }
`,
  ).join("\n");
  /**
   * Storm-cloud border: over the soft grey glow, lumps of cloud of different sizes hang from each edge
   * and drift slowly along it. Dark cloud where the page behind is light, pale fog where it is dark (the page is
   * sampled along the edges, see senseBackdrop), so the border reads on both.
   *  CLOUD_DARK / CLOUD_LIGHT  cloud colour over a light / a dark page
   *  CLOUD_A      strength (alpha); it reaches THICK px into the page
   *  CLOUD_TILE   length of one cloud pattern (CSS px); CLOUD_S  time for it to drift by (s), per layer
   */
  const CLOUD_DARK = (PAL.clouds && PAL.clouds.dark) || "#242424";
  const CLOUD_LIGHT = (PAL.clouds && PAL.clouds.light) || "#f2f2f2";
  const CLOUD_A = 0.5;
  const CLOUD_TILE = [960, 1340];
  const CLOUD_S = [46, 71];
  /**
   * Cloud looks (`state.cloudLook`; unset = "ab", the default; "plain" = the plain clouds). All static
   * masks or compositor-only opacity, nothing per frame on the page's main thread:
   *  "ab" (default): the cloud body stays at the very edge, inward it comes apart into dots, and a click swells the edge
   *       clouds near it. Its dots are the grid's dots, so cloud and plain areas look the same: the same square
   *       of max(1, ceil(2·DOT_R·dpr)) device px on the same 8 px spacing (CL_GRID_DOT); soft 1.3 px discs stood out too much
   *  "b": the clouds as before and the click swell, no dots (for comparison)
   *  "a" dot fringe without the swell (draft); "c" dot-screen cloud (draft): a fixed screen of larger dots over a faint body
   */
  const CL_DOT = (c, r) => `radial-gradient(circle at ${DOT_GAP / 2}px ${DOT_GAP / 2}px, ${c} ${r}px, transparent ${r + 0.9}px) 0 0 / ${DOT_GAP}px ${DOT_GAP}px`;
  /**
   * One grid dot as a mask tile: the square the cloth draws (max(1, ceil(2·DOT_R·dpr)) device px, at the same rounded
   * device position), so the cloud's dots match the grid's at any scale. Rewritten on a scale change (watchScale).
   */
  const clGridDot = (dpr) => {
    const d = Math.max(0.5, Number(dpr) || 1);
    const size = Math.max(1, Math.ceil(DOT_R * 2 * d));
    const at = (Math.round((DOT_GAP / 2) * d) - Math.floor(size / 2)) / d;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${DOT_GAP}" height="${DOT_GAP}" shape-rendering="crispEdges"><rect x="${+at.toFixed(4)}" y="${+at.toFixed(4)}" width="${+(size / d).toFixed(4)}" height="${+(size / d).toFixed(4)}"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 0 0 / ${DOT_GAP}px ${DOT_GAP}px`;
  };
  let CL_GRID_DOT = clGridDot(window.devicePixelRatio);
  /**
   * Cloud density along an edge: thick banks and stretches that are nearly clear, drifting past slowly.
   *  DENS_LEN  length of one thick-and-thin pattern (CSS px)   DENS_S  time for it to drift by (s)
   */
  const DENS_LEN = 1500;
  const DENS_S = 64;
  /**
   * Dot-grid edge (`state.edge: "dots"`): instead of the clouds, the dot grid itself gets stronger toward the
   * window edges — larger and darker dots at the edge, shrinking and fading inward until they are the grid's resting
   * dots (DOT_R, DOT_REST_A). Drawn once on four small canvases (again only on a resize or a scale change); the only
   * motion is a slow opacity breath (compositor only). Strength along an edge follows densAt (no hard repeats).
   * Levels (`state.edgeLevel` 1 … 3): depth (CSS px), dot radius and alpha at the very edge, faint static haze.
   * The cloth mesh is pinned in this band (its sway fades to nothing at the edge), so its dots sit under these.
   * Busy pages (`state.edgeAdapt`, on unless `false`): where the page under a stretch of the edge is a picture
   * (an image, video, canvas or a background image, from the light/dark map), the edge dots are drawn one level
   * stronger as a white dot over a faint shadow, so they read on a bright sky and on dark rock alike. Plain light or
   * dark pages are unchanged. It costs one more redraw of the strips when that changes, nothing per frame.
   */
  const EDGE_LV = {
    1: { depth: 64, r: 1.25, a: 0.62, haze: 0 },
    2: { depth: 80, r: 1.6, a: 0.8, haze: 0.06 },
    3: { depth: 96, r: 1.95, a: 0.92, haze: 0.12 },
  };
  /**
   * Cursor ripple (`state.ripple`): when the agent's pointer arrives or presses, rings of grid dots light up one
   * after another from the pointer outward and are gone after about 0.6 s. Each ring is a small canvas drawn once per
   * ripple (the grid dots near the ring, where the cloth holds them, so they sit exactly on its dots); only its opacity
   * is animated (compositor, nothing on the page's main thread per frame); nothing is drawn at rest. RIP_R outer radius (a multiple of DOT_GAP), RIP_N rings, RIP_STEP delay between rings (ms),
   * RIP_MS one ring's flash (ms). Strength per level: RIP_A.
   */
  const RIP_R = 80;
  const RIP_N = 5;
  const RIP_STEP = 70;
  const RIP_MS = 300;
  const RIP_A = { 1: 0.55, 2: 0.8, 3: 1 };
  /** Density along the pattern, 0 … 1 of its length → DENS_MIN … 1: a smooth sum of sines (no sudden edges), periodic. */
  const DENS_MIN = 0.15;
  const densAt = (u) => {
    const v = (Math.sin(2 * Math.PI * u) + 0.6 * Math.sin(4 * Math.PI * u + 1.3) + 0.35 * Math.sin(6 * Math.PI * u + 2.1)) / 1.75; // about −1 … 1
    const k = Math.min(1, Math.max(0, 0.5 + 0.5 * v));
    return DENS_MIN + (1 - DENS_MIN) * k * k * (3 - 2 * k);
  };
  /** The density as a mask tile: strength follows densAt, and so does the depth (thin where faint, deeper where thick). */
  const DENS_MASK = (() => {
    const N = 60;
    let stops = "";
    const bottom = [];
    for (let i = 0; i <= N; i++) {
      const u = i / N;
      const d = densAt(u);
      stops += `<stop offset="${(u * 100).toFixed(2)}%" stop-opacity="${d.toFixed(3)}"/>`;
      bottom.push(`${(u * DENS_LEN).toFixed(1)} ${(THICK * (0.38 + 0.62 * d)).toFixed(1)}`);
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${DENS_LEN}" height="${THICK}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="0">${stops}</linearGradient><filter id="b" x="0" y="-40%" width="100%" height="180%"><feGaussianBlur stdDeviation="0 9"/></filter></defs><path filter="url(#b)" fill="url(#g)" d="M0 -30L${DENS_LEN} -30L${bottom.reverse().join("L")}Z"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 0 0 / ${DENS_LEN}px ${THICK}px repeat-x`;
  })();  /** Lumps of one cloud layer as a repeating mask image: blurred circles, dense at the edge, thinner inward. */
  const cloudTile = (len, seed) => {
    let r = seed;
    const rnd = () => ((r = (r * 1664525 + 1013904223) % 4294967296) / 4294967296);
    let circles = "";
    for (let x = 0; x < len; x += 22 + rnd() * 30) {
      const big = rnd() > 0.72;
      const rad = big ? 42 + rnd() * 28 : 18 + rnd() * 22;
      const cy = -8 + rnd() * (big ? 40 : 28);
      const o = (0.55 + rnd() * 0.45).toFixed(2);
      // drawn three times one tile apart so the lumps wrap around the tile edges
      for (const dx of [-len, 0, len]) circles += `<circle cx="${(x + dx).toFixed(1)}" cy="${cy.toFixed(1)}" r="${rad.toFixed(1)}" fill-opacity="${o}"/>`;
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${len}" height="${THICK}"><defs><filter id="b" x="-5%" y="-60%" width="110%" height="260%"><feGaussianBlur stdDeviation="10"/></filter></defs><g filter="url(#b)">${circles}</g></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 0 0 / ${len}px ${THICK}px repeat-x`;
  };
  // Soft-edged dots (≈1 px, the edge fades over ~0.8 px so they never look like square pixels).
  // Each dot sits on the middle of a device pixel. At a scale of exactly 1 (most Windows screens at 100 %, external
  // monitors) the tile's centre (6 px) falls on a corner shared by four pixels, the 0.35 px dot is split four ways and
  // all but disappears; a centre half a device pixel off draws the same dot as one clear pixel.
  const dotCentre = (dpr) => {
    const d = Math.max(0.5, Number(dpr) || 1);
    const dev = (DOT_GAP / 2) * d;
    return +((DOT_GAP / 2) + (Math.floor(dev) + 0.5 - dev) / d).toFixed(3);
  };
  let DOT_AT = dotCentre(window.devicePixelRatio);
  const dot = (c, r) => `radial-gradient(circle at ${DOT_AT}px ${DOT_AT}px, ${c} 0, ${c} ${(r * 0.45).toFixed(2)}px, transparent ${(r + 0.45).toFixed(2)}px) 0 0 / ${DOT_GAP}px ${DOT_GAP}px`;
  const DOTS = dot("#000", DOT_R);
  // Lit dots are the same size as resting ones: only their brightness changes.
  const DOTS_BIG = DOTS;
  const DOTS_PAINT = (a) => dot(rgba(DOT.color, a), DOT_R);
  // Resting dots: a neutral grey (DOT_REST_A), the same on white and on dark pages.
  const DOTS_REST = dot(rgba(C2, DOT_REST_A), DOT_R);

  // Shared bar look (bar-css.js, injected before this file); empty when missing (the bar then has no style).
  const BAR_CSS = typeof g.__wwtBarCss === "string" ? g.__wwtBarCss : "";
  const CSS = `
:host { all: initial !important; position: fixed !important; left: 0 !important; top: 0 !important; width: 0 !important; height: 0 !important;
  overflow: visible !important; z-index: 2147483647 !important; pointer-events: none !important; display: block !important; }
:host { --wwt-bar: ${PAL.bar || "rgba(26,26,26,0.84)"}; --wwt-panel: ${PAL.bar || "rgba(26,26,26,0.86)"}; --wwt-status: ${ST}; --wwt-status-dim: ${rgba(ST, 0.35)}; --wwt-focus: ${PAL.focus || C4}; }
* { box-sizing: border-box; }
/* Edges: four strips (only these and the opt-in full grid cover page content). Each strip is drawn
   as a horizontal strip whose outer side is its top, then rotated into place, so one set of
   layers serves all four sides and the drift runs clockwise around the window. */
.edge { position: fixed; overflow: hidden; pointer-events: none; opacity: 0; height: ${THICK}px; transform-origin: 0 0; transition: opacity .35s ease; }
.on .edge, .user .edge { opacity: 1; }
.on .edge { animation: breathe 4.6s ease-in-out infinite; }
/* Thin while the user has control: the strip box itself shrinks (an empty box still occludes for IntersectionObserver v2). */
.user .edge { height: ${THIN}px; }
.edge.t { left: 0; right: 0; top: 0; }
.edge.b { left: 0; right: 0; bottom: 0; transform-origin: 50% 50%; transform: rotate(180deg); }
.edge.l { left: 0; top: 100%; width: 100vh; transform: rotate(-90deg); }
.edge.r { left: 100%; top: 0; width: 100vh; transform: rotate(90deg); }
/* Soft falloff from the edge inward (static), the base of the glow. */
.base { position: absolute; inset: 0; display: none;
  background: linear-gradient(to bottom, ${rgba(C1, 0.76)}, ${rgba(C2, 0.5)} 16%, ${rgba(C3, 0.27)} 40%, ${rgba(C4, 0.09)} 68%, ${rgba(C4, 0)}); }
.on .base { display: block; }
/* Storm-cloud border. .cw fades the clouds out toward the page; .cloud.dk / .cloud.lt carry the
   backdrop mask (set from script); their strips drift along the edge (transform only). */
.cw { position: absolute; inset: 0; display: none; opacity: ${CLOUD_A};
  -webkit-mask: linear-gradient(to bottom, #000 0, rgba(0,0,0,.7) calc(${THICK}px * .35), rgba(0,0,0,.3) calc(${THICK}px * .7), transparent ${THICK}px); mask: linear-gradient(to bottom, #000 0, rgba(0,0,0,.7) calc(${THICK}px * .35), rgba(0,0,0,.3) calc(${THICK}px * .7), transparent ${THICK}px); }
.on .cw { display: block; }

.cloud { position: absolute; inset: 0; overflow: hidden; }
.cloud i { position: absolute; top: 0; height: 100%; will-change: transform; }
/* thick banks and nearly clear stretches: a strip with the density mask drifts along the edge and carries the lumps */
.dens { position: absolute; top: 0; height: 100%; left: -${DENS_LEN}px; width: calc(100% + ${DENS_LEN}px); will-change: transform;
  -webkit-mask: ${DENS_MASK}; mask: ${DENS_MASK}; animation: dens ${DENS_S}s linear infinite; }
.wrap:not(.on) .dens { animation-play-state: paused; }
@keyframes dens { from { transform: translate3d(0,0,0); } to { transform: translate3d(${DENS_LEN}px,0,0); } }
.cloud i.c0 { left: -${CLOUD_TILE[0]}px; width: calc(100% + ${CLOUD_TILE[0]}px); -webkit-mask: ${cloudTile(CLOUD_TILE[0], 7)}; mask: ${cloudTile(CLOUD_TILE[0], 7)}; animation: cloud0 ${CLOUD_S[0]}s linear infinite; }
.cloud i.c1 { left: -${CLOUD_TILE[1]}px; width: calc(100% + ${CLOUD_TILE[1]}px); opacity: .7; -webkit-mask: ${cloudTile(CLOUD_TILE[1], 31)}; mask: ${cloudTile(CLOUD_TILE[1], 31)}; animation: cloud1 ${CLOUD_S[1]}s linear infinite; }
.cloud.dk i { background: ${CLOUD_DARK}; }
.cloud.lt i { background: ${CLOUD_LIGHT}; }
.wrap:not(.on) .cloud i { animation-play-state: paused; }
@keyframes cloud0 { from { transform: translate3d(0,0,0); } to { transform: translate3d(${CLOUD_TILE[0]}px,0,0); } }
@keyframes cloud1 { from { transform: translate3d(0,0,0); } to { transform: translate3d(${CLOUD_TILE[1]}px,0,0); } }
/* Cloud looks (draft). a: solid near the edge, a dot screen further in (union of the two masks). */
.cl-a .cw, .cl-ab .cw { -webkit-mask: none; mask: linear-gradient(to bottom, #000 0, rgba(0,0,0,.8) calc(${THICK}px * .18), transparent calc(${THICK}px * .46)),
  ${CL_GRID_DOT}, linear-gradient(to bottom, #000 0, rgba(0,0,0,.75) calc(${THICK}px * .5), transparent ${THICK}px);
  mask-composite: add, intersect, add; opacity: ${CLOUD_A * 1.25}; }
/* b: no style of its own (the plain clouds); only the click swell (cloudSwell). */
/* c: a fixed dot screen on the grid's gap over a faint body; the clouds drift through it (the screen does not move). */
.cl-c .cw { -webkit-mask: none; mask: linear-gradient(to bottom, rgba(0,0,0,.42), rgba(0,0,0,.2) 50%, transparent),
  ${CL_DOT("#000", 1.9)}, linear-gradient(to bottom, #000 0, rgba(0,0,0,.7) calc(${THICK}px * .4), transparent ${THICK}px);
  mask-composite: add, intersect, add; opacity: ${CLOUD_A * 1.35}; }
/* Rest (setRest): every animation holds where it is, the bar's "working" spinner too (even a ten-step turn kept the GPU
   at about 2.8 % in a real window, held still about 0.3 %); nothing jumps,
   the bar's "working" text stays, and the next sign of work goes on from there. */
.wrap.rest, .wrap.rest * { animation-play-state: paused !important; }
.wave { position: absolute; top: 0; height: 100%; will-change: transform; display: none; }
.on .wave { display: block; }
/* Shades of the one hue along the strip; they travel with the wave layer that carries them. */
.col { position: absolute; inset: 0;
  background: linear-gradient(90deg, ${C2}, ${C3} 25%, ${C4} 50%, ${C3} 75%, ${C2}) 0 0 / ${COLOR_PERIOD}px 100% repeat-x; }
${WAVE_CSS}
/* Dots inside the glow (grid option): drift along the edge and fade inward. */
.edots { position: absolute; top: 0; left: -${DOT_GAP * 4}px; width: calc(100% + ${DOT_GAP * 4}px); height: 100%; display: none; will-change: transform;
  background: ${DOTS_PAINT(DOT.glow)};
  -webkit-mask: linear-gradient(to bottom, #000, rgba(0,0,0,.6) 30%, transparent 70%); mask: linear-gradient(to bottom, #000, rgba(0,0,0,.6) 30%, transparent 70%);
  animation: drift 7s linear infinite; }
.on.dots .edots { display: block; }
@keyframes drift { from { transform: translate3d(0,0,0); } to { transform: translate3d(${DOT_GAP * 4}px,0,0); } }
/* Thin line at the very edge: the whole border while the user has control, a soft rim while the agent has it. */
.thin { position: absolute; left: 0; right: 0; top: 0; height: ${THIN}px; background: ${C2}; opacity: .55; }
.on .thin { display: none; }
.user .thin { background: linear-gradient(90deg, ${PAL.user[0]}, ${PAL.user[1]}); opacity: .9; }
@keyframes breathe { 0%, 100% { opacity: .8; } 50% { opacity: 1; } }
/* Dot-grid edge (state.edge "dots") and no edge ("none"): the cloud strips stand down while the agent has control
   (the thin line while the person has control stays). */
.fx-dots.on .edge, .fx-none.on .edge { display: none; }
.efx { position: fixed; inset: 0; pointer-events: none; display: none; }
.fx-dots.on .efx { display: block; animation: ebreathe 5.2s ease-in-out infinite; will-change: opacity; }
.efx canvas { position: absolute; display: block; }
@keyframes ebreathe { 0%, 100% { opacity: .86; } 50% { opacity: 1; } }
/* Cursor ripple: two ripples in turn (a new one does not cut the last one short). */
.rip { position: fixed; left: 0; top: 0; width: ${RIP_R * 2}px; height: ${RIP_R * 2}px; display: none; transform: translate3d(-999px,-999px,0); }
.on .rip { display: block; }
.rip canvas { position: absolute; left: 0; top: 0; width: 100%; height: 100%; opacity: 0; will-change: opacity; }
/* Opt-in full dot grid: faint white dots over the whole window, a slow soft swell of light
   ripples through them. One element covers the viewport (see README: IntersectionObserver v2). */
.grid { position: fixed; left: 0; top: 0; width: 100vw; height: 100vh; pointer-events: none; display: none; overflow: hidden;
  opacity: 0; visibility: hidden; transition: opacity .45s ease, visibility 0s linear .45s; }
.grid.show { display: block; }
/* Shown only while the agent is in control; fades out when the person takes over and then stops
   covering the page (visibility: hidden is neither painted nor hit-tested). */
.on .grid.show { opacity: 1; visibility: visible; transition: opacity .45s ease, visibility 0s; }
/* Nothing ticks while the grid is hidden. */
.wrap:not(.on) .grid .swell { animation-play-state: paused; }
/* Cloth mesh: one canvas draws the swaying cells and dots; the static dot layers rest while it runs. */
.grid canvas.mesh { position: absolute; left: 0; top: 0; width: 100vw; height: 100vh; display: none; }
.grid.meshon canvas.mesh { display: block; }
.grid.meshon .dots, .grid.meshon .lit { display: none; }
.grid.meshon ~ .pulse i { display: none; }
.grid.meshon ~ .pulse b { animation: none; opacity: .45; }
/* Floating pointer: while the agent's cursor rests, the arrow and its label drift up and down a
   little (FLOAT_PX, FLOAT_S). It stops at once when the pointer moves or presses, so the tip is exact then. */
.cur.float, .pill.float { animation: float ${FLOAT_S}s ease-in-out infinite; }
@keyframes float { 0%, 100% { translate: 0 -${FLOAT_PX}px; } 50% { translate: 0 ${FLOAT_PX}px; } }
.grid .dots { position: absolute; inset: 0; background: ${DOTS_REST}; }
.grid .lit { position: absolute; inset: 0; -webkit-mask: ${DOTS}; mask: ${DOTS}; }
/* One soft vertical band of light sweeps left to right; most of the grid stays unlit, only the dots under the
   band brighten a little (light grey, so it reads on white pages too). */
.grid .swell { position: absolute; top: 0; left: -${SWELL}px; width: calc(100% + ${SWELL}px); height: 100%; will-change: transform;
  background: repeating-linear-gradient(90deg, transparent 0, transparent ${SWELL * 0.42}px, ${rgba(C3, 0.28)} ${SWELL * 0.46}px, ${rgba(C4, 0.7)} ${SWELL * 0.5}px, ${rgba(C3, 0.28)} ${SWELL * 0.54}px, transparent ${SWELL * 0.58}px, transparent ${SWELL}px);
  animation: swell ${SWELL_S}s linear infinite; }
@keyframes swell { from { transform: translate3d(0,0,0); } to { transform: translate3d(${SWELL}px,0,0); } }
/* Pulse of the dots around the agent's pointer (about once a second, strongest at the centre).
   The element is snapped to the dot spacing so its dot mask lines up with the grid. */
.pulse { position: fixed; left: 0; top: 0; width: ${PULSE}px; height: ${PULSE}px; display: none; will-change: transform; transform: translate3d(-999px,-999px,0); }
.pulse b, .pulse i { position: absolute; inset: 0; will-change: opacity; animation: pulse 1.05s ease-in-out infinite alternate; }
/* the dots turn white (masked to the dot grid) over a faint grey haze that lets white read on light pages */
.pulse b { background: radial-gradient(circle, ${rgba(DOT.haze, 0.22)} 0, ${rgba(DOT.haze, 0.1)} 40%, transparent 70%); }
.pulse i { -webkit-mask: ${DOTS_BIG}; mask: ${DOTS_BIG};
  background: radial-gradient(circle, ${rgba(DOT.color, DOT.lit * DOT_LIT_K)} 0, ${rgba(DOT.color, 0.9 * DOT_LIT_K)} 30%, ${rgba(DOT.color, 0.4 * DOT_LIT_K)} 55%, transparent 72%); }
.on .grid.show ~ .pulse.at { display: block; }
@keyframes pulse { from { opacity: .12; } to { opacity: 1; } }
/* Comet tail: a fixed set of dots reused in turn; each lights at a grid point the pointer passed and fades. */
.tail { position: fixed; left: 0; top: 0; width: 0; height: 0; display: none; }
.on .grid.show ~ .tail { display: block; }
.tail i { position: absolute; left: 0; top: 0; width: ${DOT_GAP * 2}px; height: ${DOT_GAP * 2}px; margin: -${DOT_GAP}px 0 0 -${DOT_GAP}px; opacity: 0; will-change: transform, opacity;
  background: radial-gradient(circle, ${rgba(DOT.color, DOT.lit * DOT_LIT_K)} 0, ${rgba(DOT.color, DOT.lit * DOT_LIT_K)} ${(DOT_R * 0.45).toFixed(2)}px, ${rgba(DOT.color, 0)} ${(DOT_R + 0.45).toFixed(2)}px),
    radial-gradient(circle, ${rgba(DOT.haze, 0.2)} 0, ${rgba(DOT.haze, 0)} 70%); }
.tail i.go { transition: opacity ${TAIL_MS}ms ease-out; opacity: 0 !important; }
/* The agent's cursor (rich style): rounded dark arrow with a light rim and a soft circle at the tip. */
.cur { position: fixed; left: 0; top: 0; width: ${CUR_PX}px; height: ${CUR_PX}px; display: none; will-change: transform; transform: translate3d(-999px,-999px,0);
  opacity: 1; transition: opacity .25s ease; }
.cur.rest { opacity: ${REST}; transition: opacity 1.2s ease; }
.on .cur.at { display: block; }
.cur svg { width: 100%; height: 100%; display: block; overflow: visible; transition: transform .08s ease; transform-origin: ${TIP_PX.x}px ${TIP_PX.y}px;
  /* reads on white (dark shadow), on dark (white halo) and on coloured controls (both) */
  filter: drop-shadow(0 1px 1.6px rgba(0,0,0,.6)) drop-shadow(0 0 1.2px rgba(255,255,255,.85)); }
.cur.down svg { transform: scale(.86); }
.cur.down .body { fill: #000; }
/* Input shield notice (the person pressed on the page while the agent works; their input does not reach it). */
.notice { position: fixed; left: 50%; bottom: 72px; transform: translateX(-50%); max-width: min(560px, calc(100vw - 32px));
  padding: 7px 12px; border-radius: 10px; background: ${PAL.bar || "rgba(26,26,26,0.84)"}; color: #f2f2f2; pointer-events: none;
  font: 500 12.5px/1.35 system-ui, "Segoe UI", "Apple SD Gothic Neo", "Malgun Gothic", sans-serif; white-space: normal; text-align: center;
  box-shadow: 0 0 0 1px rgba(255,255,255,.14) inset, 0 4px 16px rgba(0,0,0,.24); opacity: 0; transition: opacity .15s ease; }
.notice.show { opacity: 1; }
/* The agent handed over (task.handOff({ message })): placed above the bar while the person has control;
   its look is in the shared bar CSS (packages/extension/bar-ui/bar.css). */
.handoff { position: fixed; left: 50%; bottom: 72px; transform: translateX(-50%); width: min(440px, calc(100vw - 32px)); pointer-events: none; display: none; }
.handoff.show { display: block; }
.handoff .l { display: none; }
.handoff .l.show { display: block; }
.pill { position: fixed; left: 0; top: 0; transform: translate3d(-999px,-999px,0); will-change: transform;
  max-width: 320px; padding: 5px 11px 5px 9px; border-radius: 999px; display: flex; gap: 7px; align-items: center;
  font: 500 12px/1.25 system-ui, "Segoe UI", "Apple SD Gothic Neo", "Malgun Gothic", sans-serif; color: #f8fafc;
  background: ${PAL.pill || "rgba(36,36,36,0.92)"}; box-shadow: 0 2px 10px rgba(0,0,0,.3), 0 0 0 1px ${rgba(C3, 0.4)};
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: 0; transition: opacity .2s ease; pointer-events: none; }
.pill.show { opacity: 1; }
.pill i { width: 7px; height: 7px; border-radius: 50%; background: ${ST}; flex: none; box-shadow: 0 0 6px ${ST}; }
.pill span { overflow: hidden; text-overflow: ellipsis; }
/* Control bar: one slim line of black glass (no blur). Click-through unless armed (user pointer seen over
   it) or the user has control: the agent's own hit tests and clicks must never land on it.
   It can be dragged by its grip (pointer capture on the grip itself, no document/window
   listeners) and folded into a chip the size of one toolbar icon. Position and fold state
   live for the tab (kept by the service worker, never in page storage). */
/* The bar's look is shared with the floating bar window: packages/extension/bar-ui/bar.css (bar-css.js). Here only
   where it sits and when it takes clicks. */
${BAR_CSS}
.bar, .chip { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); pointer-events: none; transition: opacity .15s ease; }
.moved { left: clamp(8px, calc(var(--cx) - var(--w) / 2), calc(100vw - var(--w) - 8px)); top: clamp(8px, calc(var(--cy) - var(--h) / 2), calc(100vh - var(--h) - 8px));
  bottom: auto; transform: none; }
.dragging { translate: var(--dx, 0) var(--dy, 0); transition: none; }
.bar { max-width: min(720px, calc(100vw - 32px)); }
.dragging .grip, .chip.dragging { cursor: grabbing; }
.bar.armed, .bar.user, .chip.armed, .chip.user { pointer-events: auto; }
.bar:not(.armed):not(.user) button { opacity: .82; }
.hidden { display: none !important; }
/* Reduced motion: everything stands still (waves, dot drift, diagonal swell, pointer pulse, spinners). */
@media (prefers-reduced-motion: reduce) {
  .wave, .on .edge, .fx-dots.on .efx, .edots, .cloud i, .dens, .grid .swell, .cur.float, .pill.float, .pulse b, .pulse i, .lead .ringdots, .chip .ring { animation: none !important; }
  .tail { display: none !important; }
  .cur svg, .cur, .cur.rest { transition: none; }
  .grid, .on .grid.show { transition: none; }
  .pill { transition: none; }
}
`;

  let host = null;
  /** What each bar button does (see `on()` in build). */
  const presses = new Map();
  let root = null;
  let el = {};
  let state = { mode: "hidden", title: "", label: "", lang: "ko", bar: true, grid: false, activity: "" };
  // The clouds are on by default,
  // with the cursor ripple on; `edge: "dots"` (with edgeLevel / edgeAdapt) stays as an option, `"none"` no edge.
  /** Per-tab UI choices of the person (not the daemon's): bar position and fold. */
  let local = { pos: null, collapsed: false };
  let px = -999;
  let py = -999;
  /** Time of the agent's last pointer move in this page (0: none yet), and the timer that dims the cursor. */
  let moveAt = 0;
  let lingerTimer = 0;
  let rafPending = false;
  let suspended = false;
  let armTimer = 0;
  let noticeTimer = 0;
  let asking = false;
  let lastGeo = "";
  let askTimer = 0;
  let pressed = false;
  const reduced = (() => {
    try {
      return matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  })();
  let lastHover = 0;
  const HOVER_GAP_MS = 120;

  function send(msg) {
    try {
      const p = chrome.runtime.sendMessage({ wwt: "layer", ...msg });
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
      // extension reloaded
    }
  }

  // The window moved to a screen with another scale: put the dots back on pixel centres.
  let scaleWatch = false;
  function watchScale() {
    if (scaleWatch) return;
    scaleWatch = true;
    const dpr = window.devicePixelRatio || 1;
    const mq = matchMedia(`(resolution: ${dpr}dppx)`);
    const again = () => {
      const next = dotCentre(window.devicePixelRatio);
      const style = root && root.querySelector("style");
      if (style && next !== DOT_AT) style.textContent = style.textContent.split(`circle at ${DOT_AT}px ${DOT_AT}px`).join(`circle at ${next}px ${next}px`);
      DOT_AT = next;
      // the cloud's grid dots (look "ab") follow the new scale too
      const cl = clGridDot(window.devicePixelRatio);
      if (style && cl !== CL_GRID_DOT) style.textContent = style.textContent.split(CL_GRID_DOT).join(cl);
      CL_GRID_DOT = cl;
      scaleWatch = false;
      watchScale();
    };
    mq.addEventListener("change", again, { once: true });
  }

  function build() {
    host = document.createElement("div");
    // Kept out of the page's accessibility tree, so the agent's own snapshots never contain it.
    host.setAttribute("aria-hidden", "true");
    root = host.attachShadow({ mode: "closed" });
    watchScale();
    root.innerHTML = `<style>${CSS}</style>
<div class="wrap">
  <div class="grid"><canvas class="mesh"></canvas><div class="dots"></div><div class="lit"><div class="swell"></div></div></div>
  ${["t", "b", "l", "r"].map((e) => `<div class="edge ${e}"><div class="base"></div>${WAVES.map((_, i) => `<div class="wave w${i}"><div class="col"></div></div>`).join("")}<div class="cw"><div class="cloud dk"><div class="dens"><i class="c0"></i><i class="c1"></i></div></div><div class="cloud lt"><div class="dens"><i class="c0"></i><i class="c1"></i></div></div></div><div class="edots"></div><div class="thin"></div></div>`).join("")}
  <div class="efx"><canvas class="et"></canvas><canvas class="eb"></canvas><canvas class="el"></canvas><canvas class="er"></canvas></div>
  <div class="rip">${"<canvas></canvas>".repeat(RIP_N)}</div><div class="rip">${"<canvas></canvas>".repeat(RIP_N)}</div>
  <div class="pulse"><b></b><i></i></div>
  <div class="tail">${"<i></i>".repeat(TAIL)}</div>
  <div class="cur"><svg viewBox="0 0 ${CUR_BOX} ${CUR_BOX}"><circle cx="${TIP.x}" cy="${TIP.y}" r="8" fill="${CUR.glow}" fill-opacity=".25"/><path class="body" d="M4 4 C3.6 3.7 3 4 3.2 4.6 L7.8 19.6 C8 20.2 8.9 20.3 9.2 19.7 L11.4 14.4 C11.6 14 11.9 13.7 12.3 13.6 L17.8 11.5 C18.4 11.2 18.3 10.4 17.7 10.2 Z" fill="${CUR.body}" stroke="${CUR.rim}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg></div>
  <div class="pill"><i></i><span></span></div>
  <div class="bar"><div class="grip"></div><div class="lead"><svg class="ringdots" viewBox="0 0 36 36">${Array.from({ length: 10 }, (_, i) => { const a = (i / 10) * 2 * Math.PI; return `<circle cx="${(18 + 15.5 * Math.sin(a)).toFixed(2)}" cy="${(18 - 15.5 * Math.cos(a)).toFixed(2)}" r="1.6" fill="${ST}" fill-opacity="${(0.15 + 0.85 * (i / 9)).toFixed(2)}"/>`; }).join("")}</svg><div class="icon"></div></div>
    <div class="txt"><div class="title"></div><div class="status"><span></span></div></div><div class="sep"></div>
    <div class="acts"><button class="take" type="button"></button><button class="give" type="button"></button><button class="yes hidden" type="button"></button><button class="no hidden" type="button"></button></div>
    <button class="stop" type="button"><svg viewBox="0 0 12 12"><rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor"/></svg></button>
    <button class="fold" type="button"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg></button></div>
  <div class="chip hidden" role="button" tabindex="-1"><div class="ring"></div><div class="cicon"></div></div>
  <div class="notice"></div>
  <div class="handoff"><div class="h"></div><div class="m"></div><div class="b"></div><div class="l"></div></div>
</div>`;
    el = {
      wrap: root.querySelector(".wrap"),
      grid: root.querySelector(".grid"),
      pill: root.querySelector(".pill"),
      pillText: root.querySelector(".pill span"),
      bar: root.querySelector(".bar"),
      icon: root.querySelector(".bar .icon"),
      title: root.querySelector(".title"),
      status: root.querySelector(".status"),
      take: root.querySelector(".take"),
      stop: root.querySelector(".stop"),
      give: root.querySelector(".give"),
      statusText: root.querySelector(".status span"),
      grip: root.querySelector(".grip"),
      fold: root.querySelector(".fold"),
      chip: root.querySelector(".chip"),
      cicon: root.querySelector(".chip .cicon"),
      pulse: root.querySelector(".pulse"),
      tail: [...root.querySelectorAll(".tail i")],
      cur: root.querySelector(".cur"),
      yes: root.querySelector(".yes"),
      no: root.querySelector(".no"),
      notice: root.querySelector(".notice"),
      handoff: root.querySelector(".handoff"),
      efx: root.querySelector(".efx"),
      rips: [...root.querySelectorAll(".rip")],
    };
    // Bar and chip events stay with them: nothing bubbles on to the page's own listeners.
    for (const node of [el.bar, el.chip]) {
      for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "contextmenu"]) node.addEventListener(type, (e) => e.stopPropagation());
    }
    draggable(el.grip, el.bar);
    draggable(el.chip, el.chip, () => setLocal({ collapsed: false }));
    el.grip.addEventListener("dblclick", (e) => {
      if (e.isTrusted) setLocal({ pos: null });
    });
    // Button presses. A page can stop every click at its window before it gets here (games and canvas apps do: the bar
    // then did nothing while Ctrl+Shift+Y still worked). The bar-click content script, which listens before any page
    // script, hands such a click to `hit()` below; `on()` keeps what each button does so both ways run the same code.
    const on = (node, fn) => {
      presses.set(node, fn);
      node.addEventListener("click", (e) => {
        if (e.isTrusted) fn();
      });
    };
    on(el.fold, () => setLocal({ collapsed: true }));
    for (const [k, action] of [["take", "takeOver"], ["give", "giveBack"]]) on(el[k], () => send({ action }));
    // ■ asks once ("Stop this task?") on the bar itself; the question goes away by itself after a few seconds.
    on(el.stop, () => {
      asking = true;
      clearTimeout(askTimer);
      askTimer = setTimeout(() => ((asking = false), render()), 6000);
      render();
    });
    on(el.yes, () => {
      asking = false;
      clearTimeout(askTimer);
      send({ action: "stop" });
      render();
    });
    on(el.no, () => {
      asking = false;
      clearTimeout(askTimer);
      render();
    });
  }

  /**
   * Drag `target` by `handle` with pointer capture on the handle (no document/window listeners).
   * Moves with the `translate` property while dragging; on release the centre is kept (clamped
   * inside the window) as `local.pos`. A press without movement calls `onTap`.
   */
  function draggable(handle, target, onTap) {
    let d = null;
    handle.addEventListener("pointerdown", (e) => {
      if (!e.isTrusted || e.button !== 0) return;
      const r = target.getBoundingClientRect();
      d = { id: e.pointerId, x: e.clientX, y: e.clientY, cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width, h: r.height, moved: false };
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        // pointer already gone
      }
    });
    handle.addEventListener("pointermove", (e) => {
      if (!d || e.pointerId !== d.id) return;
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      d.moved = true;
      target.classList.add("dragging");
      target.style.setProperty("--dx", `${Math.round(dx)}px`);
      target.style.setProperty("--dy", `${Math.round(dy)}px`);
    });
    const end = (e, commit) => {
      if (!d || e.pointerId !== d.id) return;
      const cur = d;
      d = null;
      target.classList.remove("dragging");
      target.style.removeProperty("--dx");
      target.style.removeProperty("--dy");
      if (!commit) return;
      if (cur.moved) {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const cx = Math.min(Math.max(cur.cx + e.clientX - cur.x, cur.w / 2 + 8), vw - cur.w / 2 - 8);
        const cy = Math.min(Math.max(cur.cy + e.clientY - cur.y, cur.h / 2 + 8), vh - cur.h / 2 - 8);
        setLocal({ pos: { cx: Math.round(cx), cy: Math.round(cy) } });
      } else if (onTap) onTap();
    };
    handle.addEventListener("pointerup", (e) => e.isTrusted && end(e, true));
    handle.addEventListener("pointercancel", (e) => end(e, false));
  }

  /** Bar position and fold state for this tab: kept by the service worker across navigations. */
  function setLocal(next) {
    local = { ...local, ...next };
    send({ local });
    render();
  }

  /** Applies the dragged position (CSS clamps it inside the window, also after a resize). */
  function applyPos(node) {
    if (!local.pos) {
      node.classList.remove("moved");
      return;
    }
    if (node.offsetWidth) {
      node.style.setProperty("--w", `${node.offsetWidth}px`);
      node.style.setProperty("--h", `${node.offsetHeight}px`);
    }
    node.style.setProperty("--cx", `${local.pos.cx}px`);
    node.style.setProperty("--cy", `${local.pos.cy}px`);
    node.classList.add("moved");
  }

  /** The visible control: the bar, or the chip when folded. */
  const control = () => (el.chip && !el.chip.classList.contains("hidden") ? el.chip : el.bar);

  /** Pulse patch follows the agent's pointer, snapped to the dot spacing. */
  function placePulse() {
    if (!el.pulse) return;
    const on = state.mode === "agent" && state.grid === true && px > -999;
    el.pulse.classList.toggle("at", on);
    if (!on) return;
    const sx = Math.round(px / DOT_GAP) * DOT_GAP - PULSE / 2;
    const sy = Math.round(py / DOT_GAP) * DOT_GAP - PULSE / 2;
    el.pulse.style.transform = `translate3d(${sx}px,${sy}px,0)`;
  }

  function attach() {
    if (!host) build();
    if (!host.isConnected) (document.documentElement || document).appendChild(host);
    guardHost();
  }

  // The page may remove the control bar's host or append its own layer after it (same z-index, later in the
  // document = on top). While the bar should show, it is put back as the last child of <html>. Observed from this
  // isolated world (the page cannot see or disconnect the observer); a page that keeps fighting gets at most
  // GUARD_MOVES re-attachments a second.
  let guard;
  let guardedRoot;
  let moves = 0;
  let movesAt = 0;
  const GUARD_MOVES = 20;
  function guardHost() {
    const de = document.documentElement;
    if (!de || typeof MutationObserver !== "function") return;
    if (!guard) {
      guard = new MutationObserver(() => {
        const r = document.documentElement;
        if (r && r !== guardedRoot) {
          guardedRoot = r;
          guard.observe(r, { childList: true });
        }
        if (!host || state.mode === "hidden" || !isTop || suspended || !r) return;
        if (host.parentNode === r && r.lastElementChild === host) return;
        const now = Date.now();
        if (now - movesAt > 1000) {
          movesAt = now;
          moves = 0;
        }
        if (moves >= GUARD_MOVES) return;
        moves++;
        r.appendChild(host);
      });
      guard.observe(document, { childList: true });
    }
    if (guardedRoot !== de) {
      guardedRoot = de;
      guard.observe(de, { childList: true });
    }
  }

  function detach() {
    if (host && host.isConnected) host.remove();
  }

  /**
   * The app's floating bar sits over the bottom edge glow: there the glow is thinned to a
   * quarter, fading back over 40 px each side, so no pale band shows behind the bar. `state.barSpot` is where the bar
   * window is in the Chrome window (logical px from its outer top left, host API `bar.place`); the viewport is taken to
   * sit at the window's bottom (no bottom frame) and centred across. A bar away from the bottom edge leaves it alone.
   */
  function hazeUnderBar() {
    const strip = el.wrap && el.wrap.querySelector(".edge.b");
    if (!strip) return;
    const s = !state.bar && state.barSpot;
    let mask = "";
    if (s && s.windowHeight - (s.y + s.height) < THICK) {
      const vw = innerWidth;
      const left = s.x - Math.max(0, (s.windowWidth - vw) / 2);
      // the bottom strip is turned 180°: its x runs from the right edge of the viewport
      const a = Math.round(vw - left - s.width);
      const b = Math.round(vw - left);
      if (b > 0 && a < vw) mask = `linear-gradient(to right, #000 0, #000 ${a - 40}px, rgba(0,0,0,.25) ${a}px, rgba(0,0,0,.25) ${b}px, #000 ${b + 40}px, #000 100%)`;
    }
    const eb = el.efx && el.efx.querySelector(".eb");
    if (eb) {
      let m2 = "";
      if (s && s.windowHeight - (s.y + s.height) < THICK) {
        const left = Math.round(s.x - Math.max(0, (s.windowWidth - innerWidth) / 2));
        const right = left + Math.round(s.width);
        if (right > 0 && left < innerWidth) m2 = `linear-gradient(to right, #000 0, #000 ${left - 40}px, rgba(0,0,0,.25) ${left}px, rgba(0,0,0,.25) ${right}px, #000 ${right + 40}px, #000 100%)`;
      }
      if (eb.dataset.hole !== m2) {
        eb.dataset.hole = m2;
        eb.style.webkitMask = m2;
        eb.style.mask = m2;
      }
    }
    if (strip.dataset.hole !== mask) {
      strip.dataset.hole = mask;
      strip.style.webkitMask = mask;
      strip.style.mask = mask;
    }
  }

  function render() {
    if (state.mode === "hidden" || !isTop || suspended) {
      detach();
      return;
    }
    if (!document.documentElement) return;
    attach();
    const t = words(state.lang);
    const agent = state.mode === "agent";
    el.wrap.classList.toggle("on", agent);
    el.wrap.classList.toggle("user", !agent);
    // grid: true → while the agent is in control, dots over the whole window (and crisper in the glow).
    el.wrap.classList.toggle("dots", state.grid === true);
    el.grid.classList.toggle("show", state.grid === true);
    // edge: "cloud" (default) | "dots" (dot-grid edge) | "none"
    const fx = edgeKind();
    el.wrap.classList.toggle("fx-dots", fx === "dots");
    el.wrap.classList.toggle("fx-none", fx === "none");
    for (const k of ["a", "c", "ab"]) el.wrap.classList.toggle(`cl-${k}`, fx === "cloud" && cloudLook() === k);
    el.pill.classList.toggle("show", pillOn());
    el.pillText.textContent = pillWords();
    el.bar.classList.toggle("hidden", !state.bar || local.collapsed);
    el.chip.classList.toggle("hidden", !state.bar || !local.collapsed);
    hazeUnderBar();
    if (g.__wwtConfirmRing) g.__wwtConfirmRing.draw(root, agent ? state.confirmRing : null); // ext/confirm-ring.js
    el.bar.classList.toggle("user", !agent);
    el.chip.classList.toggle("user", !agent);
    // The wwt-lite mark in the state's shape (inline SVG from icon-svg.js; no extension resource is exposed).
    const icons = g.__wwtMarkSvg || g.__wwtIconSvg || {};
    const iconState = agent ? "agent" : state.attention ? "attention" : "user";
    if (el.icon.dataset.state !== iconState) {
      el.icon.innerHTML = icons[iconState] || "";
      el.icon.dataset.state = iconState;
      // Second copy for the chip: its own gradient ids (the bar's copy may be display:none).
      el.cicon.innerHTML = (icons[iconState] || "").replaceAll("wwt-", "wwtc-");
    }
    const armedFor = (state.armedUntil || 0) - Date.now();
    el.bar.classList.toggle("armed", agent && armedFor > 0);
    el.chip.classList.toggle("armed", agent && armedFor > 0);
    clearTimeout(armTimer);
    if (agent && armedFor > 0) armTimer = setTimeout(render, armedFor + 5);
    el.title.textContent = state.title || t.task;
    const attn = !agent && !!state.attention;
    el.bar.classList.toggle("attn", attn);
    el.bar.classList.toggle("asking", asking);
    // While the agent reads or navigates (no mouse), the bar says so instead of the plain "in control".
    const doing = agent && (state.activity === "nav" || state.activity === "read") ? t[state.activity] : "";
    el.statusText.textContent = asking ? t.stopAsk : agent ? doing || t.agent : attn ? t.wait : t.user;
    el.fold.title = t.fold;
    el.chip.title = `${agent ? t.agent : t.user} · ${t.expand}`;
    el.grip.title = t.grip;
    el.take.textContent = t.take;
    el.give.textContent = t.give;
    el.yes.textContent = t.stop;
    el.no.textContent = t.cancel;
    el.stop.title = t.stopTip;
    el.stop.setAttribute("aria-label", t.stopTip);
    el.take.classList.toggle("hidden", !agent || asking);
    el.give.classList.toggle("hidden", agent || asking);
    el.yes.classList.toggle("hidden", !asking);
    el.no.classList.toggle("hidden", !asking);
    el.stop.classList.toggle("hidden", asking);
    applyPos(el.bar);
    applyPos(el.chip);
    placePointer();
    meshSync();
    senseSync();
    edgeSync();
    // Input shield (daemon input-shield.ts): the person pressed on the page while the agent works.
    const noticeFor = (state.shieldNotice || 0) - Date.now();
    el.notice.textContent = t.shield;
    el.notice.classList.toggle("show", agent && noticeFor > 0);
    clearTimeout(noticeTimer);
    if (agent && noticeFor > 0) {
      const r = control().getBoundingClientRect();
      if (r.height) {
        const above = r.top > 60;
        el.notice.style.bottom = above ? `${Math.round(window.innerHeight - r.top + 8)}px` : "auto";
        el.notice.style.top = above ? "auto" : `${Math.round(r.bottom + 8)}px`;
      }
      noticeTimer = setTimeout(render, noticeFor + 5);
    }
    // The agent handed over with what to do (`state.handoff`): shown while the person has control.
    const ho = !agent && typeof state.handoff === "string";
    if (el.handoff) {
      el.handoff.classList.toggle("show", ho);
      if (ho) {
        // the shortcut as the daemon set it (`key` "" = off, another key), else the extension's default
        const key = typeof state.key === "string" ? state.key : /Mac/.test(navigator.platform || "") ? "\u2318\u21e7Y" : "Ctrl+Shift+Y";
        el.handoff.querySelector(".h").textContent = t.handoffTitle;
        el.handoff.querySelector(".m").textContent = state.handoff || t.handoffDefault;
        el.handoff.querySelector(".b").textContent = key ? String(t.handoffBack).replace("{key}", key) : t.handoffBackNoKey;
        const l = el.handoff.querySelector(".l");
        l.textContent = t.handoffLeft;
        l.classList.toggle("show", state.handoffLeftSignIn === true);
        const r = control().getBoundingClientRect();
        if (r.height) {
          const above = r.top > 160;
          el.handoff.style.bottom = above ? `${Math.round(window.innerHeight - r.top + 10)}px` : "auto";
          el.handoff.style.top = above ? "auto" : `${Math.round(r.bottom + 10)}px`;
        }
      }
    }
    reportGeo();
  }

  /**
   * Where the control (bar or chip) is, in viewport CSS px, and where the viewport is on the screen. The daemon's input
   * shield lets the person's pointer through while the OS cursor is over it (Take over, ■), and blocks it elsewhere.
   */
  function reportGeo() {
    if (!el?.bar || state.mode !== "agent" || !state.bar) {
      if (lastGeo) send({ geo: null });
      lastGeo = "";
      return;
    }
    const r = control().getBoundingClientRect();
    const geo = {
      bar: r.width ? { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) } : null,
      sx: window.screenX, sy: window.screenY, ow: window.outerWidth, oh: window.outerHeight, iw: window.innerWidth, ih: window.innerHeight,
    };
    const key = JSON.stringify(geo);
    if (key === lastGeo) return;
    lastGeo = key;
    send({ geo });
  }
  // The window can move without an event the page sees: check once a second while the agent works.
  setInterval(() => {
    if (state.mode === "agent" && host && host.isConnected) reportGeo();
  }, 1000);
  // Resize: the visual viewport's event (the window keeps only the agent-pointer listeners).
  window.visualViewport?.addEventListener("resize", () => reportGeo(), { passive: true });

  /** Cursor, its label, the pulse patch: all from the same pointer position, in the same frame. */
  function placePointer() {
    placeCursor();
    placePill();
    placePulse();
  }

  const drawCursor = () => state.cursor === true && state.mode === "agent";

  /** Where the cursor is drawn: the live pointer, else the daemon's last pointer of the tab, else near the middle. */
  function spot() {
    if (px > -999) return { x: px, y: py, live: true };
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const p = state.pointer;
    if (p && typeof p.x === "number" && typeof p.y === "number") return { x: Math.min(Math.max(p.x, 8), vw - 24), y: Math.min(Math.max(p.y, 8), vh - 24), live: false };
    return { x: Math.round(vw * 0.5), y: Math.round(vh * 0.42), live: false };
  }

  function placeCursor() {
    if (!el.cur) return;
    const on = drawCursor();
    el.cur.classList.toggle("at", on);
    el.cur.classList.toggle("down", on && pressed);
    if (!on) return;
    const s = spot();
    el.cur.classList.toggle("rest", !s.live || Date.now() - moveAt >= LINGER_MS);
    el.cur.style.transform = `translate3d(${(s.x - TIP_PX.x).toFixed(1)}px,${(s.y - TIP_PX.y).toFixed(1)}px,0)`;
  }

  /** Words next to the cursor: the agent's own label, else what it is doing (reading, navigating). */
  function pillWords() {
    if (state.label) return state.label;
    const t = words(state.lang);
    return state.activity === "nav" || state.activity === "read" ? t[state.activity] : "";
  }
  const pillOn = () => state.mode === "agent" && !!pillWords() && (px > -999 || drawCursor());

  /** Comet tail: light the grid dots the pointer passed since the last frame (at most TAIL of them). */
  let tailNext = 0;
  let tailLast = null;
  function lightTail() {
    if (!el.tail || reduced || state.grid !== true || state.mode !== "agent") {
      tailLast = null;
      return;
    }
    const gx = Math.round(px / DOT_GAP);
    const gy = Math.round(py / DOT_GAP);
    if (!tailLast) {
      tailLast = { gx, gy };
      return;
    }
    const steps = Math.min(TAIL, Math.max(Math.abs(gx - tailLast.gx), Math.abs(gy - tailLast.gy)));
    for (let k = 1; k <= steps; k++) {
      const x = Math.round(tailLast.gx + ((gx - tailLast.gx) * k) / steps) * DOT_GAP;
      const y = Math.round(tailLast.gy + ((gy - tailLast.gy) * k) / steps) * DOT_GAP;
      const n = el.tail[tailNext];
      tailNext = (tailNext + 1) % el.tail.length;
      n.classList.remove("go");
      n.style.transform = `translate3d(${x}px,${y}px,0)`;
      n.style.opacity = "1";
      void n.offsetWidth; // restart the fade from full brightness
      n.classList.add("go");
    }
    tailLast = { gx, gy };
  }

  function placePill() {
    if (!el.pill) return;
    const w = el.pill.offsetWidth || 160;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const { x: px, y: py } = spot();
    // Attached to the cursor's bottom right (the arrow is about 18 × 20 px from its tip at CUR_SCALE 1).
    let x = px + Math.round(16 * CUR_SCALE);
    let y = py + Math.round(20 * CUR_SCALE);
    if (x + w > vw - 8) x = px - w - 6;
    if (y + 28 > vh - 8) y = py - 32;
    // Never under the control bar: go above the pointer instead.
    if (el.bar && !(el.bar.classList.contains("hidden") && el.chip.classList.contains("hidden"))) {
      const b = control().getBoundingClientRect();
      if (x < b.right && x + w > b.left && y + 28 > b.top && y < b.bottom) y = Math.min(py - 34, b.top - 34);
    }
    el.pill.style.transform = `translate3d(${Math.round(x)}px,${Math.round(y)}px,0)`;
  }

  // Page mousemove events are NOT the agent's pointer: the person's own mouse makes the same trusted events (same
  // screen and client coordinates as CDP input, measured on Windows Chrome 158; also seen on macOS), so the cursor
  // followed the person's mouse while the agent had control. The pointer moves only on the daemon's reports of the
  // agent's own input (`state.aim`, see applyAim). A mousemove is used for one thing: the person's pointer over the
  // (click-through) bar, which the daemon checks against the agent input log and then arms the bar.
  window.addEventListener(
    "mousemove",
    (e) => {
      if (state.mode !== "agent" || !e.isTrusted) return;
      if (pace) pace.extend(performance.now());
      if (el.bar && !control().classList.contains("armed") && e.timeStamp - lastHover > HOVER_GAP_MS) {
        const r = control().getBoundingClientRect();
        if (e.clientX >= r.left - 4 && e.clientX <= r.right + 4 && e.clientY >= r.top - 4 && e.clientY <= r.bottom + 4) {
          lastHover = e.timeStamp;
          send({ hover: { x: e.clientX, y: e.clientY, at: Date.now() } });
        }
      }
    },
    { capture: true, passive: true },
  );

  /** One frame of the pointer: cursor, label, pulse, tail; the cursor dims after LINGER_MS at rest. */
  function drawPointer() {
    if (!el.pill) return;
    el.pill.classList.toggle("show", pillOn());
    placePointer();
    lightTail();
    clearTimeout(lingerTimer);
    lingerTimer = setTimeout(placeCursor, LINGER_MS + 20);
  }

  // Input shield: while it lets one agent wheel event through, the tab is open for a few ms and a
  // person's click or key could land; until `guardUntil` the layer swallows trusted presses, clicks and keys (the agent
  // sends none during its wheel). Not part of the drawn state.
  let guardUntil = 0;
  let guardSeq = -1;
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "keydown", "keypress", "keyup"]) {
    window.addEventListener(
      type,
      (e) => {
        if (type === "keydown" && e.isTrusted && state.mode === "agent") paceInput();
        if (!e.isTrusted || Date.now() > guardUntil) return;
        e.preventDefault();
        e.stopImmediatePropagation();
      },
      { capture: true },
    );
  }

  /**
   * The agent's pointer went to `aim` (viewport CSS px, from the daemon: an SDK mouse command on this tab).
   * The cursor (with its label, the brighter dots around it and the comet tail) glides there from where it is;
   * a press shows the pressed look for a moment. While it moves it sits exactly on its path; it floats again at rest.
   */
  let aimSeen = 0;
  let glide = 0;
  function applyAim(aim) {
    if (!aim || typeof aim.x !== "number" || typeof aim.y !== "number" || aim.n === aimSeen) return;
    aimSeen = aim.n;
    const from = spot();
    const to = { x: aim.x, y: aim.y };
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    const ms = reduced || dist < 2 ? 0 : Math.min(420, Math.max(140, dist * 0.9));
    const t0 = performance.now();
    const mine = ++glide;
    let arrived = false;
    floatStop();
    const arrive = () => {
      if (arrived || mine !== glide) return;
      arrived = true;
      px = to.x;
      py = to.y;
      moveAt = Date.now();
      drawPointer();
      ripple(aim.press === true);
      if (aim.press === true) {
        pressed = true;
        placeCursor();
        setTimeout(() => {
          if (mine !== glide) return;
          pressed = false;
          placeCursor();
          floatSoon();
        }, 180);
      } else floatSoon();
    };
    if (ms === 0) return arrive();
    // Frames stop in a window that is not being drawn (minimized, fully hidden): the pointer still gets there.
    setTimeout(arrive, ms + 80);
    const step = (now) => {
      if (mine !== glide) return; // a newer report took over
      const k = Math.min(1, (now - t0) / ms);
      const e = k * k * (3 - 2 * k);
      px = from.x + (to.x - from.x) * e;
      py = from.y + (to.y - from.y) * e;
      moveAt = Date.now();
      if (k < 1) {
        drawPointer();
        requestAnimationFrame(step);
      } else arrive();
    };
    requestAnimationFrame(step);
  }
  /* ---- Floating pointer ---- */
  let floatTimer = 0;
  function floatStop() {
    clearTimeout(floatTimer);
    if (el.cur) el.cur.classList.remove("float");
    if (el.pill) el.pill.classList.remove("float");
  }
  function floatSoon() {
    floatStop();
    if (reduced) return;
    floatTimer = setTimeout(() => {
      if (state.mode !== "agent" || pressed) return;
      if (el.cur) el.cur.classList.add("float");
      if (el.pill) el.pill.classList.add("float");
    }, FLOAT_AFTER_MS);
  }

  /* ---- Dot-grid edge ---- */
  const edgeKind = () => (state.edge === "dots" || state.edge === "none" ? state.edge : "cloud");
  /**
   * Cloud look: "ab" unless the
   * daemon says "b" or "plain"; the drafts "a" / "c" stay for previews. Anything else (or nothing) is "ab".
   */
  const CLOUD_LOOKS = ["ab", "b", "plain", "a", "c"];
  const cloudLook = () => (CLOUD_LOOKS.includes(state.cloudLook) ? state.cloudLook : "ab");
  const rippleOn = () => state.ripple !== false;
  const adaptOn = () => state.edgeAdapt !== false;
  const edgeLv = () => EDGE_LV[state.edgeLevel] || EDGE_LV[2];
  /** Depth of the band where the cloth is pinned (0: not pinned, the cloud or no edge). */
  const pinDepth = () => (edgeKind() === "dots" ? edgeLv().depth : 0);
  let edgeKey = "";
  function edgeSync() {
    if (!el.efx) return;
    const on = state.mode === "agent" && edgeKind() === "dots" && document.visibilityState === "visible" && !!host && host.isConnected;
    if (!on) return;
    const dpr = window.devicePixelRatio || 1;
    const key = `${innerWidth}x${innerHeight}@${dpr}:${state.edgeLevel || 2}:${adaptOn() ? edgeBusySig : "-"}`;
    if (key === edgeKey) return;
    edgeKey = key;
    edgeDraw(dpr);
  }
  /**
   * The faint haze of an edge strip, by the distance to the nearest window edge (as the dots are), so the strips meet
   * without a seam: in the corner squares of the top and bottom strips the part nearer the side edge takes the side's
   * gradient (split on the diagonal). Drawn once with the dots.
   */
  function edgeHaze(c, k, b, W, H, D, haze) {
    const grad = (x0, y0, x1, y1) => {
      const g = c.createLinearGradient(x0, y0, x1, y1);
      g.addColorStop(0, rgba(C2, haze));
      g.addColorStop(0.55, rgba(C3, haze * 0.35));
      g.addColorStop(1, rgba(C3, 0));
      return g;
    };
    const own = { et: [0, 0, 0, D], eb: [0, H, 0, H - D], el: [0, 0, D, 0], er: [W, 0, W - D, 0] }[k];
    c.fillStyle = grad(...own);
    if (k === "el" || k === "er") {
      c.fillRect(b.x, b.y, b.w, b.h);
      return;
    }
    const y0 = k === "et" ? 0 : H; // the window edge of this strip
    const y1 = k === "et" ? b.y + b.h : b.y; // its inner border (on the dot grid, about D)
    // the middle and the triangles nearer this strip's own edge
    c.beginPath();
    c.moveTo(0, y0);
    c.lineTo(W, y0);
    c.lineTo(W - D, y1);
    c.lineTo(D, y1);
    c.closePath();
    c.fill();
    // the triangles nearer the left and the right edge
    c.fillStyle = grad(0, 0, D, 0);
    c.beginPath();
    c.moveTo(0, y0);
    c.lineTo(D, y1);
    c.lineTo(0, y1);
    c.closePath();
    c.fill();
    c.fillStyle = grad(W, 0, W - D, 0);
    c.beginPath();
    c.moveTo(W, y0);
    c.lineTo(W - D, y1);
    c.lineTo(W, y1);
    c.closePath();
    c.fill();
  }
  /** Draws the four edge strips once (a few ms; again only on a resize, a scale or a level change). */
  function edgeDraw(dpr) {
    const t0 = performance.now();
    const W = innerWidth;
    const H = innerHeight;
    const lv = edgeLv();
    const D = Math.min(lv.depth, Math.floor(Math.min(W, H) / 2));
    // over a picture: one level stronger (level 3 a little more still), white over a faint shadow
    const adapt = adaptOn();
    const lvB = EDGE_LV[Math.min(3, (Number(state.edgeLevel) || 2) + 1)];
    const rB = lvB === lv ? lv.r * 1.12 : lvB.r;
    const aB = lvB === lv ? 1 : lvB.a;
    // strips: top and bottom across the whole width, left and right between them. Their borders sit on multiples of
    // DOT_GAP, halfway between dot rows, so no dot (with its shadow) is cut in half where two strips meet.
    const yT = Math.ceil(D / DOT_GAP) * DOT_GAP;
    const yB = Math.max(yT, Math.floor((H - D) / DOT_GAP) * DOT_GAP);
    const xL = Math.ceil(D / DOT_GAP) * DOT_GAP;
    const xR = Math.max(xL, Math.floor((W - D) / DOT_GAP) * DOT_GAP);
    const box = {
      et: { x: 0, y: 0, w: W, h: yT },
      eb: { x: 0, y: yB, w: W, h: H - yB },
      el: { x: 0, y: yT, w: xL, h: yB - yT },
      er: { x: xR, y: yT, w: W - xR, h: yB - yT },
    };
    const ctx = {};
    for (const [k, b] of Object.entries(box)) {
      const cv = el.efx.querySelector(`.${k}`);
      cv.style.left = `${b.x}px`;
      cv.style.top = `${b.y}px`;
      cv.style.width = `${b.w}px`;
      cv.style.height = `${b.h}px`;
      cv.width = Math.max(1, Math.round(b.w * dpr));
      cv.height = Math.max(1, Math.round(b.h * dpr));
      cv.style.background = "";
      const c = cv.getContext("2d");
      c.setTransform(dpr, 0, 0, dpr, -b.x * dpr, -b.y * dpr);
      c.clearRect(b.x, b.y, b.w, b.h);
      if (lv.haze > 0) edgeHaze(c, k, b, W, H, D, lv.haze);
      ctx[k] = { c, groups: new Map() };
    }
    const per = 2 * (W + H);
    // position along the edge, clockwise from the top left (for the density along the edge)
    const along = (x, y, d) => (d === y ? x : d === W - x ? W + y : d === H - y ? W + H + (W - x) : 2 * W + H + (H - y));
    for (let y = DOT_GAP / 2; y < H; y += DOT_GAP) {
      for (let x = DOT_GAP / 2; x < W; x += DOT_GAP) {
        const d = Math.min(x, y, W - x, H - y);
        if (d >= D) continue;
        const k = 1 - d / D;
        const f = k * k * (3 - 2 * k);
        const g2 = 0.5 + 0.5 * densAt((along(x, y, d) / per) * (per / DENS_LEN));
        const m = f * g2;
        const busy = adapt && pageBusyAt(x, y);
        const r = DOT_R + ((busy ? rB : lv.r) - DOT_R) * m;
        const a = DOT_REST_A + ((busy ? aB : lv.a) - DOT_REST_A) * m;
        const side = y < yT ? "et" : y >= yB ? "eb" : x < xL ? "el" : "er";
        // one path per (kind, radius, alpha) step
        const key = `${busy ? 1 : 0}:${Math.round(r * 8)}:${Math.round(a * 24)}`;
        const gr = ctx[side].groups;
        if (!gr.has(key)) gr.set(key, []);
        gr.get(key).push(x, y);
      }
    }
    for (const { c, groups } of Object.values(ctx)) {
      for (const [key, pts] of groups) {
        const [bk, rk, ak] = key.split(":").map(Number);
        const r = rk / 8;
        const dots = (dx, dy, rr) => {
          c.beginPath();
          for (let i = 0; i < pts.length; i += 2) {
            c.moveTo(pts[i] + dx + rr, pts[i + 1] + dy);
            c.arc(pts[i] + dx, pts[i + 1] + dy, rr, 0, 2 * Math.PI);
          }
        };
        if (bk === 1) {
          // a picture behind: a faint shadow a little lower, then the white dot
          dots(0.4, 0.7, r + 0.6);
          c.fillStyle = `rgba(0,0,0,${((ak / 24) * 0.45).toFixed(3)})`;
          c.fill();
          dots(0, 0, r);
          c.fillStyle = `rgba(255,255,255,${(ak / 24).toFixed(3)})`;
          c.fill();
          continue;
        }
        dots(0, 0, r);
        // darker grey toward the edge (C1), the grid's resting grey (C2) inward
        c.fillStyle = rgba(r > DOT_R + 0.2 ? C1 : C2, ak / 24);
        c.fill();
      }
    }
    edgeDraw.ms = performance.now() - t0;
  }
  window.addEventListener("resize", () => {
    if (edgeKind() === "dots" && state.mode === "agent") requestAnimationFrame(edgeSync);
    // a resize clears the cloth's canvas: at rest it is drawn once more, still (setRest)
    if (resting && meshWanted() && !meshRaf) meshRaf = requestAnimationFrame(meshFrame);
  }, { passive: true });

  /* ---- Cursor ripple ---- */
  /** Cloud looks "b" and "ab": a click swells the cloud on the edges near it once (opacity of the four .cw only). */
  function cloudSwell(x, y) {
    const W = innerWidth;
    const H = innerHeight;
    const near = { t: y / H, b: 1 - y / H, l: x / W, r: 1 - x / W };
    for (const side of ["t", "b", "l", "r"]) {
      const k = Math.max(0, 1 - 2.2 * near[side]);
      if (k < 0.05) continue;
      const cw = root.querySelector(`.edge.${side} .cw`);
      if (cw) cw.animate([{ opacity: CLOUD_A }, { opacity: CLOUD_A * (1 + 0.9 * k), offset: 0.25 }, { opacity: CLOUD_A }], { duration: 1100, easing: "ease-out" });
    }
  }
  let ripTurn = 0;
  /** Rings of dots spread from the agent's pointer and are gone: `press` a full ripple, a plain arrival a weaker, shorter one. */
  function ripple(press) {
    if (!rippleOn() || reduced || state.mode !== "agent" || !el.rips || document.visibilityState !== "visible") return;
    const slow = pace ? pace.level : 0;
    if (!press && slow >= 2) return; // a slow PC: clicks only
    const n = press ? (slow >= 1 ? 3 : RIP_N) : 3;
    if (press && (cloudLook() === "b" || cloudLook() === "ab") && edgeKind() === "cloud") cloudSwell(px, py);
    // the ripple's dots are grid dots lit while working, so they follow DOT_LIT_K too
    const A = (RIP_A[state.edgeLevel] || RIP_A[2]) * (press ? 1 : 0.6) * DOT_LIT_K;
    const node = el.rips[ripTurn];
    ripTurn = (ripTurn + 1) % el.rips.length;
    const W = innerWidth;
    const H = innerHeight;
    const dpr = window.devicePixelRatio || 1;
    const ox = Math.round(px / DOT_GAP) * DOT_GAP - RIP_R;
    const oy = Math.round(py / DOT_GAP) * DOT_GAP - RIP_R;
    node.style.transform = `translate3d(${ox}px,${oy}px,0)`;
    const dark = pageDarkAt(px, py);
    // where the cloth shows its dots now (held during input), else the resting grid
    const cloth = el.grid && el.grid.classList.contains("meshon") && meshT !== null;
    const size = Math.max(1, Math.ceil(DOT_R * 2 * dpr)); // as the cloth's dots (see meshFrame)
    const half = Math.floor(size / 2);
    const rings = node.children;
    const span = 2 * RIP_R;
    for (let k = 0; k < rings.length; k++) {
      const cv = rings[k];
      for (const an of cv.getAnimations()) an.cancel();
      if (k >= n) continue;
      const rk = 10 + (k * (RIP_R - 18)) / (RIP_N - 1);
      if (cv.width !== Math.round(span * dpr)) {
        cv.width = Math.round(span * dpr);
        cv.height = Math.round(span * dpr);
      }
      const c = cv.getContext("2d");
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, cv.width, cv.height);
      const steps = [[], [], [], []];
      for (let y = oy + DOT_GAP / 2; y < oy + span; y += DOT_GAP) {
        for (let x = ox + DOT_GAP / 2; x < ox + span; x += DOT_GAP) {
          const w = Math.exp(-(((Math.hypot(x - px, y - py) - rk) / 8) ** 2));
          if (w < 0.12) continue;
          const d = cloth ? meshSway(x, y, meshT, W, H) : [x, y];
          steps[Math.min(3, Math.floor(w * 4))].push(Math.round((d[0] - ox) * dpr) - half, Math.round((d[1] - oy) * dpr) - half);
        }
      }
      steps.forEach((l, i) => {
        if (!l.length) return;
        c.beginPath();
        for (let m = 0; m < l.length; m += 2) c.rect(l[m], l[m + 1], size, size);
        c.fillStyle = rgba(dark ? DOT.color : "#5c5c5c", (i + 1) / 4);
        c.fill();
      });
      const a = A * (1 - (0.45 * k) / Math.max(1, RIP_N - 1));
      cv.animate([{ opacity: 0 }, { opacity: a, offset: 0.3 }, { opacity: 0 }], { duration: RIP_MS, delay: k * RIP_STEP, easing: "ease-out" });
    }
  }


  /* ---- Storm-cloud border: light or dark page behind each stretch of each edge ---- */
  const SENSE_N = 24;
  let senseTimer = 0;
  const MEDIA_TAGS = new Set(["IMG", "VIDEO", "CANVAS", "PICTURE", "IFRAME", "image", "svg"]);
  /** The page at a point: [luminance of the first opaque background, a picture there (busy, many colours)]. */
  function bgAt(x, y) {
    let n = document.elementFromPoint(x, y);
    for (let i = 0; n && i < 30; i++, n = n.parentElement) {
      if (MEDIA_TAGS.has(n.tagName)) return [0.5, true];
      const cs = getComputedStyle(n);
      if (cs.backgroundImage.includes("url(")) return [0.5, true];
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(cs.backgroundColor);
      if (m && (m[4] === undefined || Number(m[4]) > 0.5)) return [(0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255, false];
    }
    return [1, false]; // nothing painted: the default white canvas
  }
  const bgLum = (x, y) => bgAt(x, y)[0];
  const LUM_STEP = 96;
  let lumMap = { cols: 0, dark: [], busy: [] };
  const lumAt = (arr, x, y) => lumMap.cols > 0 && arr[Math.floor(y / LUM_STEP) * lumMap.cols + Math.floor(x / LUM_STEP)] === true;
  const pageDarkAt = (x, y) => lumAt(lumMap.dark, x, y);
  const pageBusyAt = (x, y) => lumAt(lumMap.busy, x, y);
  /** The busy cells along the edge (the dot edge is redrawn only when this changes). */
  let edgeBusySig = "";
  function senseBackdrop() {
    if (!root || state.mode !== "agent") return;
    const W = window.innerWidth;
    const H = window.innerHeight;
    {
      const cols = Math.ceil(W / LUM_STEP) + 1;
      const rows = Math.ceil(H / LUM_STEP) + 1;
      const dark = [];
      const busy = [];
      let sig = "";
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const [l, b] = bgAt(Math.min(W - 2, i * LUM_STEP + LUM_STEP / 2), Math.min(H - 2, j * LUM_STEP + LUM_STEP / 2));
          dark.push(l < 0.42);
          busy.push(b);
          // cells the edge band can reach (the band is at most one cell deep)
          if (i === 0 || j === 0 || (i + 1) * LUM_STEP >= W - LUM_STEP || (j + 1) * LUM_STEP >= H - LUM_STEP) sig += b ? "1" : "0";
        }
      }
      lumMap = { cols, dark, busy };
      if (sig !== edgeBusySig) {
        edgeBusySig = sig;
        if (adaptOn() && edgeKind() === "dots") edgeSync();
      }
    }
    // strip x runs: top left→right, bottom right→left (rotated 180), left bottom→top (−90), right top→bottom (90)
    const along = {
      t: (k) => [k * W, 8],
      b: (k) => [(1 - k) * W, H - 8],
      l: (k) => [8, (1 - k) * H],
      r: (k) => [W - 8, k * H],
    };
    if (edgeKind() !== "cloud") return;
    for (const side of ["t", "b", "l", "r"]) {
      const dark = [];
      for (let i = 0; i < SENSE_N; i++) {
        const [x, y] = along[side]((i + 0.5) / SENSE_N);
        dark.push(bgLum(Math.min(W - 2, Math.max(1, x)), Math.min(H - 2, Math.max(1, y))) < 0.42);
      }
      const stops = (want) => dark.map((d, i) => `${d === want ? "#000" : "transparent"} ${((i + 0.5) / SENSE_N * 100).toFixed(1)}%`).join(",");
      const edge = root.querySelector(`.edge.${side}`);
      const dk = edge.querySelector(".cloud.dk");
      const lt = edge.querySelector(".cloud.lt");
      // dark cloud where the page is light, pale fog where it is dark
      dk.style.webkitMaskImage = dk.style.maskImage = `linear-gradient(to right, ${stops(false)})`;
      lt.style.webkitMaskImage = lt.style.maskImage = `linear-gradient(to right, ${stops(true)})`;
    }
  }
  function senseSync() {
    // the light/dark map serves the clouds, the cloth's dots and the ripple's colour
    const on = state.mode === "agent" && !!host && host.isConnected && document.visibilityState === "visible" && (edgeKind() === "cloud" || state.grid === true || rippleOn() || (edgeKind() === "dots" && adaptOn()));
    if (on && !senseTimer) {
      senseBackdrop();
      senseTimer = setInterval(senseBackdrop, 1200);
    }
    if (!on && senseTimer) {
      clearInterval(senseTimer);
      senseTimer = 0;
    }
  }

  /* ---- Rest (CPU below 1 % while the agent does nothing) ---- */
  /**
   * While the agent has control but does nothing on the page (no input report `aim`, no agent key or wheel, the
   * daemon's `activity` empty) for REST_MS, everything that moves holds still where it is: the cloth keeps its last
   * frame (its frame loop stops), and every CSS animation (cloud drift and breath, light band, pointer pulse, floating
   * cursor) is paused in place, so nothing jumps and the picture stays the same. The bar's "working" spinner holds too
   * (its "working" text stays), so nothing turns at rest. The next sign of work goes
   * on from there. Measured headless (scale 2): resting with all of it running cost about 10 % of the
   * page's main thread (the cloth) and 20 % GPU (mostly the moving clouds); held still, both are below 1 %.
   */
  const REST_MS = 3000;
  let resting = false;
  let lastWork = 0;
  let restTimer = 0;
  const working = () => state.activity === "nav" || state.activity === "read";
  /** A sign that the agent works on this page: leave rest now, rest again REST_MS after the last such sign. */
  function wake() {
    lastWork = performance.now();
    if (resting) setRest(false);
    clearTimeout(restTimer);
    restTimer = setTimeout(restCheck, REST_MS + 20);
  }
  function restCheck() {
    restTimer = 0;
    if (state.mode !== "agent") return;
    const left = lastWork + REST_MS - performance.now();
    if (working() || left > 0) {
      restTimer = setTimeout(restCheck, working() ? REST_MS : left + 20);
      return;
    }
    setRest(true);
  }
  function setRest(on) {
    if (resting === on) return;
    resting = on;
    if (pace && pace.rest) pace.rest(on, performance.now());
    if (el.wrap) el.wrap.classList.toggle("rest", on);
    meshSync();
  }

  /* ---- Cloth mesh ---- */
  let meshRaf = 0;
  let meshLast = 0;
  const meshWanted = () => state.mode === "agent" && state.grid === true && !reduced && !suspended && document.visibilityState === "visible" && !!host && host.isConnected;
  function meshSync() {
    const cv = root && root.querySelector("canvas.mesh");
    if (!cv) return;
    const on = meshWanted();
    el.grid.classList.toggle("meshon", on);
    // at rest the canvas keeps its last frame and the loop stops (one more frame only on a resize, below)
    const run = on && !resting;
    if (run && !meshRaf) meshRaf = requestAnimationFrame(meshFrame);
    if (!run && meshRaf) {
      cancelAnimationFrame(meshRaf);
      meshRaf = 0;
    }
  }
  // (a resize clears the canvas: at rest the cloth is drawn once more, still; see the resize listener of the dot edge)
  /**
   * The cloth: square cells without lines, swaying with a slow wave.
   *  cell  cell size (CSS px)       amp  sway (CSS px)             len  wavelength (CSS px)
   *  dir   travel direction (deg)   s    time of one wave (s)      pow  how narrow the crest is (higher = narrower)
   *  light / dark  strongest lightening on the crest and darkening just behind it (alpha)
   *  dotCrest  white over a resting dot on the crest (alpha); darkDots  factor for that white over a dark page
   *  restInk  the resting grey dot is a square of solid pixels where the CSS dot is a soft disc: its alpha is
   *           DOT_REST_A × restInk, so both read about the same (compared in 4x captures)
   */
  const V = { cell: 44, amp: 3.5, len: 430, dir: 24, s: 9, pow: 3, light: 0.03, dark: 0.018, dotCrest: 0.4 * DOT_LIT_K, darkDots: 0.6, restInk: 0.6 };
  /**
   * Pacing (ext/mesh-pace.js, 35-e2e-rest): the cloth holds still while the agent's input is in flight (its drawing
   * on the page's main thread slowed the agent's wheel and clicks on a slower PC), and is drawn at a lower rate, or
   * held still, where a frame costs too much. Without the pacer script: every frame at MESH_FPS, as before.
   */
  const pace = g.__wwtMeshPace ? g.__wwtMeshPace.createMeshPace() : null;
  const paceInput = () => {
    wake();
    if (pace) pace.input(performance.now());
  };
  /** The cloth's travelling waves (shared by the mesh frame and the ripple). */
  let meshWaveCache = null;
  function meshWave() {
    if (meshWaveCache) return meshWaveCache;
    const K = (2 * Math.PI) / V.len;
    const a1 = (V.dir * Math.PI) / 180;
    const a2 = a1 + 1.0; // a second, longer and slower wave from another side: no exact repeat
    const c1 = Math.cos(a1), s1 = Math.sin(a1), c2 = Math.cos(a2), s2 = Math.sin(a2);
    const w1 = (2 * Math.PI) / V.s;
    return (meshWaveCache = { K, c1, s1, c2, s2, w1, P1: (x, y, t) => (x * c1 + y * s1) * K - t * w1, P2: (x, y, t) => ((x * c2 + y * s2) * K) / 1.7 - (t * w1) / 1.9 });
  }
  /** Where the cloth holds the dot of resting place (x, y) at mesh time t (pinned in the dot edge band). */
  function meshSway(x, y, t, W, H) {
    const { c1, s1, c2, s2, P1, P2 } = meshWave();
    let A = V.amp;
    const PIN = pinDepth();
    if (PIN > 0) {
      // pinned to the frame: no sway at the edge, full sway PIN px in
      const k = Math.min(1, Math.max(0, Math.min(x, y, W - x, H - y) / PIN));
      A *= k * k * (3 - 2 * k);
    }
    const p = P1(x, y, t);
    const q = P2(x, y, t);
    // along the travel direction (cells squeeze and stretch) and across it (lines bend)
    return [x + A * (Math.sin(p) * c1 - 0.55 * Math.cos(p) * s1 + 0.3 * Math.sin(q) * c2), y + A * (Math.sin(p) * s1 + 0.55 * Math.cos(p) * c1 + 0.3 * Math.sin(q) * s2)];
  }
  /** Mesh time of the last drawn cloth frame (null: none yet). */
  let meshT = null;
  function meshFrame(now) {
    meshRaf = 0;
    if (!meshWanted()) return meshSync();
    if (!resting) meshRaf = requestAnimationFrame(meshFrame);
    const cv = root.querySelector("canvas.mesh");
    const dpr = window.devicePixelRatio || 1;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const resized = cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr);
    let plan;
    if (pace) {
      plan = pace.plan(now);
      // a resize clears the canvas: a held cloth is drawn once more at its frozen time
      if (!plan.draw && !resized) return;
    } else {
      if (now - meshLast < 1000 / MESH_FPS - 2) return;
      meshLast = now;
      plan = { draw: true, t: now / 1000, patch: 1 };
    }
    const drawStart = performance.now();
    if (resized) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const c = cv.getContext("2d");
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    const t = plan.t;
    const CELL = V.cell;
    meshT = t;
    const wv = meshWave();
    const P1 = (x, y) => wv.P1(x, y, t);
    const sway = (x, y) => meshSway(x, y, t, W, H);
    const crestOf = (p) => Math.pow(Math.max(0, Math.sin(p)), V.pow);
    const cols = Math.ceil(W / CELL) + 2;
    const rows = Math.ceil(H / CELL) + 2;
    const pts = [];
    for (let j = 0; j <= rows; j++) for (let i = 0; i <= cols; i++) pts.push(sway((i - 1) * CELL, (j - 1) * CELL));
    const at = (i, j) => pts[j * (cols + 1) + i];
    const quad = (i, j) => {
      const a = at(i, j), b = at(i + 1, j), d = at(i + 1, j + 1), e = at(i, j + 1);
      c.beginPath();
      c.moveTo(a[0], a[1]);
      c.lineTo(b[0], b[1]);
      c.lineTo(d[0], d[1]);
      c.lineTo(e[0], e[1]);
      c.closePath();
      c.fill();
    };
    // cells: light on the crest, a shadow just behind it, nothing in the trough; the band travels with the wave
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const cx = (i - 0.5) * CELL, cy = (j - 0.5) * CELL;
        const p = P1(cx, cy);
        const light = V.light * crestOf(p);
        const dark = V.dark * crestOf(p + 1.25); // the cloth just behind the crest faces away from the light
        if (dark > 0.006) {
          c.fillStyle = rgba(C1, dark);
          quad(i, j);
        }
        if (light > 0.006) {
          c.fillStyle = rgba("#ffffff", light);
          quad(i, j);
        }
      }
    }
    // dots: the same sway. Every dot is a resting grey dot (DOT_REST_A, neutral C2: the same dots as the static grid),
    // a square of `size` device px (about the CSS dot of radius DOT_R); the crest and the agent's
    // pointer light it white on top, in 14 brightness steps. One path per colour step (not one fillRect per dot).
    c.setTransform(1, 0, 0, 1, 0, 0);
    // Brightness of the white = the larger of (a) the wave: none … crest, dimmer over a dark page, and (b) the patch
    // around the agent's pointer: PATCH_A at the centre, fading smoothly to nothing at PULSE / 2, steady in time.
    const STEPS = 14;
    const TOP = Math.max(PATCH_A, V.dotCrest);
    const lists = Array.from({ length: STEPS }, () => []);
    // about the CSS dot's diameter in device px, rounded up (1 px at scale 1, 2 px at scale 2). It was at least 2 px,
    // so at scale 1 (Windows 100 %) a dot was 2 CSS px, twice the Mac's
    const size = Math.max(1, Math.ceil(DOT_R * 2 * dpr));
    const half = Math.floor(size / 2);
    const rest = [];
    // the patch sits where the cursor is drawn (the live pointer, else the daemon's last pointer of the tab)
    const ptr = drawCursor() || px > -999 ? spot() : null;
    // the patch fades out while the cloth is held (it would stay behind as the cursor moves on) and back in after
    const patchK = plan.patch;
    const hasPtr = !!ptr && patchK > 0;
    const R = PULSE / 2;
    for (let y = DOT_GAP / 2; y < H + DOT_GAP; y += DOT_GAP) {
      for (let x = DOT_GAP / 2; x < W + DOT_GAP; x += DOT_GAP) {
        const d = sway(x, y);
        const dark = pageDarkAt(x, y);
        let a = V.dotCrest * crestOf(P1(x, y)) * (dark ? V.darkDots : 1);
        if (hasPtr) {
          const r = Math.hypot(x - ptr.x, y - ptr.y);
          if (r < R) {
            const near = 1 - r / R;
            a = Math.max(a, patchK * PATCH_A * (dark ? PATCH_DARK : 1) * near * near * (3 - 2 * near));
          }
        }
        const dx = Math.round(d[0] * dpr) - half;
        const dy = Math.round(d[1] * dpr) - half;
        rest.push(dx, dy);
        const n = Math.min(STEPS - 1, Math.round((a / TOP) * (STEPS - 1)));
        if (n > 0) lists[n].push(dx, dy);
      }
    }
    const fillSquares = (l, style) => {
      if (!l.length) return;
      c.beginPath();
      for (let m = 0; m < l.length; m += 2) c.rect(l[m], l[m + 1], size, size);
      c.fillStyle = style;
      c.fill();
    };
    fillSquares(rest, rgba(C2, DOT_REST_A * V.restInk));
    for (let n = 1; n < STEPS; n++) fillSquares(lists[n], rgba(DOT.color, (TOP * n) / (STEPS - 1)));
    if (pace && plan.draw) pace.cost(performance.now() - drawStart);
  }  document.addEventListener("visibilitychange", meshSync);
  document.addEventListener("visibilitychange", () => {
    edgeSync();
    senseSync();
  });
  // The agent's own wheel ticks reach the page as trusted events (CDP input): they hold the cloth too, between the
  // daemon's `aim` reports (a long scroll is one report and many ticks). Keys: the shield's key listener; a trusted
  // mousemove only keeps a hold going (the mousemove listener above): the person's own mouse makes the same events.
  window.addEventListener("wheel", (e) => e.isTrusted && state.mode === "agent" && paceInput(), { capture: true, passive: true });

  function update(next) {
    // Guard messages can arrive out of order (an "on" that took long, then the "off"): only a newer one counts.
    if (typeof next.guard === "number" && !(typeof next.guardSeq === "number" && next.guardSeq <= guardSeq)) {
      guardUntil = next.guard;
      if (typeof next.guardSeq === "number") guardSeq = next.guardSeq;
    }
    if (next.local) local = { ...local, ...next.local };
    // The agent handed over and waits for the person: unfold once so the request is seen.
    if (next.attention === true && !state.attention && local.collapsed) {
      local = { ...local, collapsed: false };
      send({ local });
    }
    const was = state.mode;
    state = { ...state, ...next };
    // work on this page (input, navigation, reading) or the agent taking control: leave rest (see wake)
    if (state.mode === "agent" && ((next.mode === "agent" && was !== "agent") || (next.activity && next.activity !== "") || next.aim)) wake();
    else if (state.mode !== "agent" && resting) setRest(false);
    if (document.documentElement) render();
    if (next.aim && state.mode === "agent") paceInput();
    if (next.aim && state.mode === "agent" && el.cur) applyAim(next.aim);
    else document.addEventListener("readystatechange", render, { once: true });
  }

  /**
   * Temporarily removes the layer (screenshots/snapshots). Resolves once a frame
   * without it has been produced, so a capture taken afterwards cannot contain it.
   */
  function suspend(on) {
    suspended = on;
    if (on) detach();
    else render();
    return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))));
  }

  // Rects of our own controls for real-browser tests (this isolated world only; the page cannot see it).
  const rect = (n) => {
    if (!n || n.classList.contains("hidden") || !n.isConnected) return null;
    const r = n.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  };
  const rects = () => ({ pointer: px > -999 ? { x: px, y: py } : null, bar: rect(el.bar), chip: rect(el.chip), grip: rect(el.grip), fold: rect(el.fold) });
  /**
   * A trusted click the bar-click content script saw first, at the window, before any page listener: when it is on one
   * of the bar's buttons, the button's action runs here and `true` tells that script to keep the click from the page.
   */
  function hit(e) {
    if (!host || !root || !e || e.isTrusted !== true || e.target !== host) return false;
    let n = root.elementFromPoint(e.clientX, e.clientY);
    while (n && !presses.has(n)) n = n.parentElement;
    if (!n) return false;
    presses.get(n)();
    return true;
  }  g.__wwtLayer = { update, suspend, hit, owns: (node) => !!host && node === host, rects, get state() { return state; }, get local() { return local; } };

  try {
    chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
      if (!msg || msg.wwt !== "layer") return;
      if (msg.suspend !== undefined) {
        suspend(!!msg.suspend).then(() => respond(true));
        return true;
      }
      update(msg.state || {});
      respond(true);
    });
  } catch {
    // no runtime (tests)
  }
})();
