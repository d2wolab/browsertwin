// Colour palettes of the toolbar icons and the in-window effects (single source; tests compare copies).
// Current: our own colours (brand ink #1A1A1A and blue #2F67CC): BLUE for the blue accents, MONO for the
// neutral greys of the page effects, BAR for the ink control bar. UNICORN, NEON, SAGE and APRICOT are the record of
// earlier options.
export const UNICORN = {
  pink: [255, 158, 207],
  violet: [192, 160, 255],
  sky: [138, 204, 255],
  mint: [128, 232, 196],
  peach: [255, 184, 150],
  rose: [255, 112, 160],
  ink: [42, 30, 98], // glyphs and outline (deep indigo, not black)
  white: [255, 255, 255],
  mistA: [222, 216, 236], // idle: pale lavender-grey ("off")
  mistB: [212, 226, 236],
  mistInk: [96, 92, 128],
};

// Neon palette (a more vivid option). Used by the icon options
// (scripts/make-icon-options.mjs) and, as the single source, by the rich layer glow and the
// quiet Overlay representative colours (tests compare those copies with these values).
export const NEON = {
  hotPink: [255, 46, 170],
  purple: [154, 77, 255],
  cyan: [0, 224, 255],
  mint: [46, 255, 176],
  alertA: [255, 48, 96],
  alertB: [255, 150, 40],
  night: [14, 10, 28], // near-black card body / glyph
  night2: [34, 26, 60],
  white: [255, 255, 255],
  idleRim: [120, 118, 140],
  idleGlyph: [176, 174, 196],
  idleCardA: [168, 166, 186],
  idleCardB: [150, 160, 178],
};

// Calm sage green, one hue (≈150°), low saturation; lightness carries the differences.
// Not blue, not neon, not teal. Attention keeps one warm exception (muted amber) for urgency.
export const SAGE = {
  deep: [38, 84, 62], // darkest shade (glow at the very edge)
  mid: [90, 148, 116], // representative colour (Overlay bar while the agent works, AI card)
  soft: [132, 182, 152],
  light: [184, 218, 196],
  pale: [222, 238, 227],
  ink: [14, 30, 22], // glyphs and outline (green-black)
  white: [255, 255, 255],
  idleA: [214, 220, 216], // idle: grey-green
  idleB: [196, 205, 200],
  idleInk: [72, 84, 78],
  warmA: [236, 190, 120], // attention (warm exception)
  warmB: [222, 158, 92],
  waiting: [52, 104, 80], // Overlay bar while waiting for the user (darker, thin)
};

// Calm apricot / amber orange, one hue (≈25°); lightness carries the differences. Not neon, not red.
// Attention is a deeper rust (darker and redder than the main orange) plus its own "!" glyph.
export const APRICOT = {
  deep: [168, 88, 36], // darkest shade (glow at the very edge; Overlay bar while waiting for the user)
  front: [190, 104, 44], // icon front card (≥ 3:1 on light and dark toolbars)
  mid: [204, 120, 56], // representative colour (Overlay bar while the agent works)
  soft: [228, 156, 96],
  light: [240, 184, 132], // icon back card
  pale: [250, 222, 194],
  rust: [196, 78, 52], // attention
  white: [255, 255, 255],
  brown: [72, 36, 14], // dark glyph option
  idleFront: [140, 130, 122], // idle: warm grey
  idleBack: [214, 206, 198],
};

// Our blue (brand #2F67CC, ≈218°), one hue; the only warm colour is the attention coral. Values that sit on the
// bar keep at least 4.5:1 (text) over both white and black pages.
export const BLUE = {
  deep: [37, 82, 163], // #2552A3 darkest shade
  glow: [93, 136, 217], // #5D88D9
  glow2: [143, 176, 232], // #8FB0E8
  light: [199, 215, 243], // #C7D7F3 lightest shade
  status: [140, 178, 246], // #8CB2F6 status text, spinner and progress ring on the ink bar (4.9:1 over a white page,
  //   8.5:1 over a black one)
  front: [47, 103, 204], // #2F67CC brand blue: icon tile while the agent works, Overlay line while the agent works
  //   (≥ 3:1 on white and black)
  focus: [111, 160, 244], // #6FA0F4 focus ring on the bar
  cursorTip: [58, 130, 230], // #3A82E6 soft circle at the agent cursor's tip
  coral: [214, 98, 82], // attention (the one warm colour)
  white: [255, 255, 255], // dots and pulse are white
  idleFront: [118, 118, 118], // #767676 idle icon tile; also the Overlay line while waiting for the user
  idleBack: [204, 204, 204], // idle icon back card
};
/**
 * Monotone effects: neutral grey glow from the edge inward (no hue; the blue stays on the bar and the cursor tip).
 * The rich layer draws the edge so it reads darker on white pages and lighter on dark ones (see layer.js `.edge`).
 */
export const MONO = {
  g1: [133, 133, 133], // #858585 at the very edge
  g2: [166, 166, 166], // #a6a6a6
  g3: [199, 199, 199], // #c7c7c7
  g4: [229, 229, 229], // #e5e5e5 inward
  cursorBody: [26, 26, 26], // #1a1a1a agent cursor body (brand ink)
  cursorRim: [255, 255, 255], // agent cursor rim
  cloudDark: [36, 36, 36], // #242424 cloud over a light page
  cloudLight: [242, 242, 242], // #f2f2f2 cloud over a dark page
};
/** Control bar background: brand ink with transparency, no frosted blur. */
export const BAR = { rgb: [26, 26, 26], alpha: 0.84 };
/** Bar words that ask or warn (on the ink bar, ≥ 4.5:1 over white and black pages). */
export const BAR_WARM = { ask: [242, 147, 138], attention: [242, 166, 143] }; // #F2938A, #F2A68F

/** Toolbar backgrounds the icon must read on (Chrome light / dark). */
export const TOOLBAR = { light: [241, 243, 244], dark: [32, 33, 36] };

const lin = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
/** WCAG relative luminance. */
export const luminance = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
/** WCAG contrast ratio. */
export const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
export const hex = (c) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

/**
 * Colours of the effects (change them here, then run make-palette.mjs). The rich layer's page effects are
 * neutral grey (MONO); blue (BLUE) marks the agent at work on the bar, the cursor tip and the quiet Overlay:
 *  glow    — rich layer: edge glow shades from the edge inward (neutral grey)
 *  user    — rich layer: thin border and "hand back" button while the user has control
 *  status  — rich layer: status text, spinner and progress ring on the ink bar (blue)
 *  focus   — rich layer: keyboard focus ring on the bar (blue)
 *  bar     — rich layer: control bar background (ink)
 *  dots    — rich layer: dot colour (white), its alpha on content / in the glow / when lit,
 *            and the faint grey haze under the pointer pulse (so white reads on light pages)
 *  cursor  — rich layer: the agent's cursor (ink body, white rim, blue soft circle at the tip)
 *  clouds  — rich layer: cloud colour over a light page (dark) / a dark page (light)
 *  pill    — rich layer: the label next to the agent's cursor
 *  overlay — quiet Overlay representative colours (packages/overlay/src/geometry.ts STATE_COLORS
 *            copies these; a test compares). A 1 px line keeps ≥ 3:1 on both white and black pages.
 */
export const EFFECT = {
  glow: [hex(MONO.g1), hex(MONO.g2), hex(MONO.g3), hex(MONO.g4)],
  user: [hex(MONO.g2), hex(MONO.g4)],
  status: hex(BLUE.status),
  focus: hex(BLUE.focus),
  bar: `rgba(${BAR.rgb.join(",")},${BAR.alpha})`,
  dots: { color: "#ffffff", content: 0.35, glow: 0.65, lit: 1, haze: hex(MONO.g2) },
  cursor: { body: hex(MONO.cursorBody), rim: hex(MONO.cursorRim), glow: hex(BLUE.cursorTip) },
  clouds: { dark: hex(MONO.cloudDark), light: hex(MONO.cloudLight) },
  pill: `rgba(${MONO.cloudDark.join(",")},0.92)`,
  overlay: { agent: BLUE.front, delegated: BLUE.idleFront },
};
