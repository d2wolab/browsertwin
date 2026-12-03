/**
 * SDK scripts behind the fixed tools (`list_spaces`, `snapshot`, `screenshot`). They use
 * only the public SDK API, the same one `run_script` and `btwin nodejs` expose, and
 * run through the same engine path. Values are embedded with `JSON.stringify` only.
 *
 * The read-only tools never attach to a space that is not in agent control: they read
 * `listTaskSpaces()` first and stop when the user has control (no `takeOverTaskSpace`,
 * no `claimTaskSpace`, ever).
 * @module
 */

/** Prefix of the one machine-readable line each tool script prints. */
export const RESULT_MARK = "[wwt-mcp:result] ";

/** `list_spaces`: every space; tab URLs only for spaces in agent control. */
export function listSpacesScript(): string {
  return `
const MARK = ${JSON.stringify(RESULT_MARK)};
const out = [];
for (const s of await listTaskSpaces()) {
  const e = { id: s.id, name: s.name, ownership: s.ownership, createdBy: s.createdBy, recentTabTitles: s.recentTabTitles ?? [] };
  if (s.ownership === "agent") {
    try {
      const task = await taskSpace(s.id);
      e.tabs = (await task.tabs()).map((t) => ({ label: t.label ?? null, url: t.url, title: t.title, active: t.active }));
    } catch (error) {
      e.tabsError = String(error?.message ?? error);
    }
  }
  out.push(e);
}
console.log(MARK + JSON.stringify({ spaces: out }));
`;
}

/** Shared prologue: find the space, stop unless the agent controls it, pick the page. */
function pagePrologue(spaceId: number, label: string | undefined): string {
  return `
const MARK = ${JSON.stringify(RESULT_MARK)};
const SPACE_ID = ${JSON.stringify(spaceId)};
const LABEL = ${JSON.stringify(label ?? null)};
const entry = (await listTaskSpaces()).find((s) => s.id === SPACE_ID);
let page;
if (!entry) {
  console.log(MARK + JSON.stringify({ stop: "no-space" }));
} else if (entry.ownership !== "agent") {
  console.log(MARK + JSON.stringify({ stop: "not-agent", ownership: entry.ownership }));
} else {
  const task = await taskSpace(SPACE_ID);
  const tabs = await task.tabs();
  const pick = LABEL ? tabs.find((t) => t.label === LABEL) : tabs.find((t) => t.active && t.label) ?? tabs.find((t) => t.label);
  if (!pick) console.log(MARK + JSON.stringify({ stop: "no-page", labels: tabs.filter((t) => t.label).map((t) => t.label) }));
  else page = task.page(pick.label);
}
`;
}

/** Light read for `snapshot` with `format: "text"` or `"list"` (no accessibility tree). */
export interface LightRead {
  format: "text" | "list" | "summary" | "tables" | "pairs";
  /** CSS selector: the element to read (text) or the repeated items (list). */
  selector?: string;
  /** text: maximum characters returned. */
  maxChars: number;
  /** list: maximum items returned. */
  limit: number;
}

// The light read and its secret-field check live in @wwt/protocol (read-probes.ts): the daemon runs them.
export { SECRET_FIELD_FN, LIST_ITEM_CHARS, LIGHT_READ_FN } from "@wwt/protocol";
import { LIST_ITEM_CHARS } from "@wwt/protocol";

/**
 * `snapshot`: the page's snapshot text plus its label, URL and title. With `light`, reads
 * the visible text (`innerText`) through the daemon's fixed `text` read probe, in its own
 * isolated world (never `page.evaluate()`, whose main world the page controls, nor
 * `page.cdp()`, which drops every snapshot ref): the whole body or one
 * element (`text`), or one line per matching element (`list`). Each cell or line of an
 * item is joined with " | ".
 */
export function snapshotScript(spaceId: number, label: string | undefined, fullPage: boolean, light?: LightRead, tree: { delta?: boolean; layers?: boolean } = {}): string {
  const head = `{ label: page.label, url: await page.url(), title: await page.title() }`;
  if (light && (light.format === "tables" || light.format === "pairs")) {
    // Structured readers of the worker's Page layer (page.readTables / page.readPairs).
    const call = light.format === "tables" ? "readTables" : "readPairs";
    const opts = { ...(light.selector ? { selector: light.selector } : {}), maxChars: light.maxChars };
    return (
      pagePrologue(spaceId, label) +
      `
if (page) {
  let read;
  try {
    read = await page.${call}(${JSON.stringify(opts)});
  } catch (e) {
    read = /no element matches/.test(String(e?.message)) ? { missing: true } : { error: String(e?.message ?? e) };
  }
  console.log(MARK + JSON.stringify({ page: ${head}, light: read }));
}
`
    );
  }
  if (light) {
    const opts = { format: light.format, selector: light.selector ?? null, maxChars: light.maxChars, limit: light.limit, itemChars: LIST_ITEM_CHARS };
    return (
      pagePrologue(spaceId, label) +
      `
if (page) {
  // The daemon's fixed light-read probe in its own isolated world (never page.evaluate / page.cdp: the first runs in
  // the page's world, the second drops every snapshot ref and activates the tab).
  const read = await page[Symbol.for("btwin.lightRead")](${JSON.stringify(opts)});
  console.log(MARK + JSON.stringify({ page: ${head}, light: read }));
}
`
    );
  }
  return (
    pagePrologue(spaceId, label) +
    `
if (page) {
  const snap = await page.snapshot(${tree.delta || tree.layers ? JSON.stringify({ ...(fullPage ? { scope: "full_page" } : {}), ...(tree.delta ? { delta: true } : {}), ...(tree.layers ? { layers: true } : {}) }) : fullPage ? `{ scope: "full_page" }` : ""});
  console.log(MARK + JSON.stringify({ page: ${head}, snapshot: typeof snap === "string" ? snap : JSON.stringify(snap, null, 2) }));
}
`
  );
}

/** `screenshot`: writes a PNG to `path` (absolute, chosen by the server). */
export function screenshotScript(spaceId: number, label: string | undefined, path: string): string {
  return (
    pagePrologue(spaceId, label) +
    `
if (page) {
  const file = await page.screenshot({ path: ${JSON.stringify(path)} });
  console.log(MARK + JSON.stringify({ page: { label: page.label, url: await page.url(), title: await page.title() }, file }));
}
`
  );
}

/** Finds the result line in a tool script's output. */
export function extractResult(output: string): Record<string, unknown> | undefined {
  const lines = output.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const at = lines[i].indexOf(RESULT_MARK);
    if (at < 0) continue;
    try {
      const value = JSON.parse(lines[i].slice(at + RESULT_MARK.length)) as unknown;
      if (value && typeof value === "object") return value as Record<string, unknown>;
    } catch {
      // not ours
    }
  }
  return undefined;
}

/** Output with our result line removed (whatever else the engine printed: notices, warnings). */
export function withoutResult(output: string): string {
  return output
    .split("\n")
    .filter((line) => !line.includes(RESULT_MARK))
    .join("\n")
    .trim();
}
