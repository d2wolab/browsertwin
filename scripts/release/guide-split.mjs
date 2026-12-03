/**
 * The usage guide in two parts (305 P4): what `btwin skill` prints is the core (every rule and the usage most tasks
 * need), and the rest moves into topics an agent reads with `help("guide:<topic>")` inside a script. Measured on large
 * Korean sites, the whole guide was about 70% of a short task's browser output.
 *
 * Each move takes one exact block of the full guide (`dist/sdk/guide/`, rendered from
 * `packages/sdk/skill-body/SKILL.md`) and puts a pointer line in its place; headings stay in the core. A move whose
 * text is missing or found twice stops the render with its name, so a change to the guide text that a move depends on
 * is read by a person. Nothing is rewritten: every line of the guide is either in the core or in a topic, word for
 * word (`render-guides.test.mjs` checks it). The marks (`[btwin:skill] … usage guide v…` first,
 * `[btwin:skill] end of guide v…` last) stay in the core. Text that is not the real guide is left whole.
 *
 * @module
 */

const GUIDE_MARKER = "## Starting and ending a reply";

/** Topic names and the one line `help("guide")` shows for each. */
export const GUIDE_TOPICS = {
  selectors: "frames and subtree snapshots, the Playwright selector subset, wrapper targets, selectOption()",
  visual: "screenshots, mouse and keyboard for canvas, rich text, maps and other pages without useful DOM",
  js: "page.evaluate() for bulk reads, page.cdp() and task.cdp()",
  popups: "new Pages from an action, receipt.popups, page console, JavaScript dialogs",
  files: "uploads, file choosers, downloads, page.fetch()",
};

/**
 * One block per move: from `start` (inclusive) to `end` (exclusive, stays). `keepStart` keeps that many characters of
 * `start` (a heading) in the core. `pointer` replaces the block in the core.
 * @type {{ topic: keyof typeof GUIDE_TOPICS, name: string, start: string, end: string, keepStart?: number, pointer: string }[]}
 */
export const GUIDE_MOVES = [
  {
    topic: "selectors",
    name: "frames and subtree snapshots",
    start: "The default viewport snapshot includes visible iframe content returned by the browser.",
    end: "`waitForLoadState()` defaults to `load`.",
    pointer: 'Frames and subtree snapshots (`scope: "subtree"`, refs inside an iframe): `help("guide:selectors")`.\n\n',
  },
  {
    topic: "selectors",
    name: "selector subset and wrapper targets",
    start: "A small Playwright-compatible selector subset is also accepted:",
    end: "`click()`, `fill()`, `hover()`, and `dragAndDrop()` automatically bring their target into view",
    pointer: 'Only that selector syntax works (a small Playwright subset such as `:has-text()` and `>> nth=N` is listed in `help("guide:selectors")`, with how actions treat a wrapper element).\n\n',
  },
  {
    topic: "selectors",
    name: "selectOption",
    start: "Select options by value, visible label, or zero-based index.",
    end: "### Visual pages: screenshot, mouse, and keyboard",
    pointer: '`selectOption()` takes a value, a visible label or an index: `help("guide:selectors")`.\n\n',
  },
  {
    topic: "visual",
    name: "visual pages",
    start: "### Visual pages: screenshot, mouse, and keyboard\n\n",
    keepStart: "### Visual pages: screenshot, mouse, and keyboard\n\n".length,
    end: "### Page JavaScript and CDP",
    pointer:
      'For canvas, rich text, spreadsheets, maps and other pages without useful DOM semantics, use `page.screenshot()` with `page.mouse` / `page.keyboard` (absolute `path`, CSS pixels, verify the result; retry a failed screenshot at most once). Details: `help("guide:visual")`.\n\n',
  },
  {
    topic: "js",
    name: "page JavaScript and CDP",
    start: "### Page JavaScript and CDP\n\n",
    keepStart: "### Page JavaScript and CDP\n\n".length,
    end: "## Action receipts, popups, and dialogs",
    pointer:
      'Use `page.evaluate()` for bulk reads (it returns JSON values and has no timeout option). Use documented Page methods first; `page.cdp()` / `task.cdp()` are the lower-level path (raw CDP invalidates refs). Details: `help("guide:js")`.\n\n',
  },
  {
    topic: "popups",
    name: "receipts, popups and dialogs",
    start: "## Action receipts, popups, and dialogs\n\n",
    keepStart: "## Action receipts, popups, and dialogs\n\n".length,
    end: "## Files and requests",
    pointer:
      'Start `page.waitForEvent("popup")` before the action that opens a Page (or use `receipt.popups`). Handle a `receipt.dialog` with `acceptDialog()` / `dismissDialog()` before continuing. A receipt does not verify the resulting state. Details: `help("guide:popups")`.\n\n',
  },
  {
    topic: "files",
    name: "files and requests",
    start: "## Files and requests\n\n",
    keepStart: "## Files and requests\n\n".length,
    end: "## Starting and ending a reply",
    pointer:
      'Arm `page.waitForFileChooser()` or `page.waitForEvent("download")` before the click that starts it; give files as absolute paths and `saveAs()` a download in the same script. `page.fetch()` runs a request inside the Page. Details: `help("guide:files")`.\n\n',
  },
];

/** First line of a topic text (read by the worker's `help`). */
export const TOPIC_MARK = "[btwin:guide-topic]";

/**
 * Splits a rendered guide.
 * @param {string} text the full guide
 * @returns {{ core: string, topics: Record<string, string> }} `topics` is empty for a text that is not the real guide
 * @throws {Error} a move's text is missing or found twice
 */
export function splitGuide(text) {
  if (!text.includes(GUIDE_MARKER)) return { core: text, topics: {} };
  const version = /usage guide v([\w.-]+)/.exec(text)?.[1] ?? "";
  let core = text;
  const parts = {};
  for (const m of GUIDE_MOVES) {
    const a = core.indexOf(m.start);
    if (a < 0 || core.indexOf(m.start, a + 1) >= 0) throw new Error(`guide move "${m.name}" does not match the guide (${a < 0 ? "start not found" : "start found twice"}): update scripts/release/guide-split.mjs`);
    const b = core.indexOf(m.end, a + m.start.length);
    if (b < 0) throw new Error(`guide move "${m.name}" does not match the guide (end not found): update scripts/release/guide-split.mjs`);
    const keep = m.keepStart ?? 0;
    (parts[m.topic] ??= []).push(core.slice(a, b).trimEnd());
    core = core.slice(0, a + keep) + m.pointer + core.slice(b);
  }
  const topics = {};
  for (const [topic, blocks] of Object.entries(parts)) {
    topics[topic] = `${TOPIC_MARK} ${topic} (usage guide v${version}): ${GUIDE_TOPICS[topic]}\n\n${blocks.join("\n\n")}\n`;
  }
  return { core, topics };
}

/** The `help("guide")` list as printed. */
export function topicList() {
  return Object.entries(GUIDE_TOPICS)
    .map(([k, v]) => `help("guide:${k}")  ${v}`)
    .join("\n");
}
