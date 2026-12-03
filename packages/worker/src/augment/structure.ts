/**
 * Structured readers: `page.readTables()` and `page.readPairs()` (BrowserTwin addition).
 *
 * They read only what the page's own markup states:
 * - tables: `<table>` (header from `<thead>` or an all-`<th>` first row) and ARIA
 *   `role=grid|table|treegrid` with `row` / `columnheader` / `cell` / `gridcell`;
 * - label–value pairs: `<dl>` (dt → dd), `<label for>` and wrapping labels → their control,
 *   `aria-labelledby`, `aria-label` on form fields, and table rows made only of `th`,`td` pairs.
 *
 * No pair or column is ever guessed from layout, position, class names or site rules: when the
 * structure is not there the result is empty and `note` says so. Hidden elements are skipped;
 * the values of password and other secret fields are never read. Output is capped.
 *
 * Coverage: the main document, open shadow roots and same-origin iframes (their documents are
 * reachable from the page). Closed shadow roots and cross-origin iframes are not read.
 *
 * Runs in the daemon's isolated world of the tab (fixed `tables` / `pairs` probes); the SDK stays untouched.
 *
 * @module
 */
import type { PageLike } from "./page-methods.js";
import { structureProbe } from "@wwt/protocol";
import { readProbe } from "./read-probe.js";

/** Options of `page.readTables()`. */
export interface ReadTablesOptions {
  /** CSS selector of the element to read inside (a table itself, or a container). Default: whole page. */
  selector?: string;
  /** Tables returned. Default 20. */
  maxTables?: number;
  /** Rows returned per table. Default 200. */
  maxRows?: number;
  /** Cap on the JSON size of the result, characters. Default 20000. */
  maxChars?: number;
}

/** Options of `page.readPairs()`. */
export interface ReadPairsOptions {
  /** CSS selector of the element to read inside. Default: whole page. */
  selector?: string;
  /** Pairs returned. Default 300. */
  maxPairs?: number;
  /** Cap on the JSON size of the result, characters. Default 20000. */
  maxChars?: number;
}

export interface ReadTable {
  /** CSS selector of the table element (id-based when it has one). */
  selector: string;
  /** `table` for `<table>`, else the ARIA role. */
  kind: string;
  /** `<caption>`, `aria-label` or `aria-labelledby` text. */
  caption?: string;
  /** Column keys: header texts; `col1`… where the page gives no header; repeats get ` (2)`. */
  headers: string[];
  /** True when the page marks no header row (keys are `col1`…). */
  noHeader?: true;
  rows: Record<string, string>[];
  /** Body rows in the table (before the cap). */
  totalRows: number;
  truncated?: true;
}

export interface ReadTablesResult {
  tables: ReadTable[];
  /** Tables found (before the cap). */
  total: number;
  truncated?: true;
  /** Secret field values (password, card, one-time code) left out of cells; `note` says so too. */
  secretsOmitted?: number;
  /** Set when nothing was found, and why; also says when secret values were left out. */
  note?: string;
}

export interface ReadPair {
  label: string;
  value: string;
  /** Which structure tied them: `dl`, `label-for`, `label-wrap`, `aria-labelledby`, `aria-label`, `th-td`. */
  source: string;
  /** Set when the value is a secret field's and was not read. */
  secret?: true;
}

export interface ReadPairsResult {
  pairs: ReadPair[];
  total: number;
  truncated?: true;
  /** Secret field values left out; `note` says so too. */
  secretsOmitted?: number;
  note?: string;
}

// The probe source lives in @wwt/protocol (read-probes.ts): the daemon runs it in its own isolated world.
export { structureProbe };

const DEFAULTS = { maxTables: 20, maxRows: 200, maxPairs: 300, maxChars: 20000 };

function readOptions<T extends { selector?: string }>(method: string, a: unknown, b: unknown): T {
  const opts = (typeof a === "string" ? { ...(b as object | undefined), selector: a } : (a ?? {})) as T;
  if (typeof opts !== "object") throw new TypeError(`page.${method}([selector], [options]) expects a CSS selector string and/or an options object.`);
  if (opts.selector !== undefined && (typeof opts.selector !== "string" || !opts.selector.trim())) throw new TypeError(`page.${method}: selector must be a non-empty CSS selector.`);
  for (const [k, v] of Object.entries(opts)) {
    if (k !== "selector" && v !== undefined && !(Number.isInteger(v) && Number(v) > 0)) throw new TypeError(`page.${method}: ${k} must be a positive integer.`);
  }
  return opts;
}

/**
 * Runs the probe through the daemon's fixed `tables` / `pairs` read probe: the daemon's own isolated world of the tab
 * (page scripts cannot replace `String.prototype.replace`, `Array.prototype.map`, `innerText` or `checked` getters and
 * so forge the rows an agent reads). Never the SDK's `page.cdp`: that activates the tab, drops every snapshot ref and
 * is stall-watched. Without the daemon (unit tests, a bare SDK) the probe runs through `page.evaluate`.
 */
async function probe(page: PageLike, arg: Parameters<typeof structureProbe>[0]): Promise<any> {
  const r = await readProbe(page, arg.kind, arg);
  if (r === undefined) return page.evaluate(structureProbe, arg);
  if ("error" in r) throw new Error(r.error);
  return r.value;
}

async function run(page: PageLike, method: string, kind: "tables" | "pairs", opts: ReadTablesOptions & ReadPairsOptions) {
  const res = await probe(page, {
    kind,
    selector: opts.selector,
    maxTables: opts.maxTables ?? DEFAULTS.maxTables,
    maxRows: opts.maxRows ?? DEFAULTS.maxRows,
    maxPairs: opts.maxPairs ?? DEFAULTS.maxPairs,
    maxChars: Math.min(opts.maxChars ?? DEFAULTS.maxChars, 200000),
  });
  if (!res || typeof res !== "object") throw new Error(`page.${method}: the page returned no result (is the tab usable?)`);
  if (res.error) throw new Error(`page.${method}: ${res.error}`);
  if (res.missing) throw new Error(`page.${method}: no element matches ${JSON.stringify(opts.selector)}`);
  return res;
}

/** Methods added to the Page prototype (`this` is the Page). */
export const STRUCTURE_METHODS = {
  /**
   * Tables of the page (or inside `selector`) as rows of objects keyed by header text.
   * Only `<table>` and ARIA grid/table markup count; `note` says when there is none.
   */
  async readTables(this: PageLike, selector?: string | ReadTablesOptions, options?: ReadTablesOptions): Promise<ReadTablesResult> {
    return run(this, "readTables", "tables", readOptions<ReadTablesOptions>("readTables", selector, options));
  },
  /**
   * Label–value pairs the markup ties together (`<dl>`, `<label for>`, aria-labelledby,
   * aria-label on fields, `th`,`td` rows). Never paired from layout; `note` says when there are none.
   */
  async readPairs(this: PageLike, selector?: string | ReadPairsOptions, options?: ReadPairsOptions): Promise<ReadPairsResult> {
    return run(this, "readPairs", "pairs", readOptions<ReadPairsOptions>("readPairs", selector, options));
  },
};

/**
 * The MCP light read (`snapshot` formats summary / text / list) as an internal Page method under this registry
 * symbol (not part of the public Page API). It runs the daemon's fixed `text` read probe; there is no main-world
 * fallback (a page could forge it), so without the daemon it throws.
 */
export const LIGHT_READ_KEY = Symbol.for("btwin.lightRead");

/** See {@link LIGHT_READ_KEY}. */
export async function lightRead(this: PageLike, opts: Record<string, unknown>): Promise<unknown> {
  const r = await readProbe(this, "text", opts);
  if (r === undefined) throw new Error("light read needs the BrowserTwin daemon (no page handle target yet)");
  if ("error" in r) throw new Error(`light read failed: ${r.error}`);
  return r.value;
}
