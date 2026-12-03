/**
 * Renders a decoded APC tree into the compat snapshot grammar.
 *
 * Pure function of (APC tree, options): no CDP access, so it runs in a worker thread and in
 * offline golden tests. Frame ids and locators are attached afterwards by the engine.
 *
 * @module
 */
import type { ApcNode, ApcPage, Rect } from "./proto/apc.js";
import { AX_UNKNOWN, CA, roleOf } from "./roles.js";

/** Options the renderer understands (subset of `SnapshotOptions`). */
export interface RenderOptions {
  scope?: "full_page" | "only_within_viewport" | "subtree";
  root?: number;
  interactiveOnly?: boolean;
  /**
   * Output format. `"agent"` (default) is what agents read: names, text and URLs are escaped so a page cannot
   * forge lines (newlines, quotes, control characters), and BrowserTwin adds state and visibility markers
   * (`[checked]`, `[disabled]`, `[hidden: …]`). `"compat"` renders the SDK contract's text byte for byte (names and text
   * verbatim, no markers); it exists for the golden comparisons with the vendor SDK and is never the default.
   */
  format?: SnapshotFormat;
  /**
   * Main-document nodes (backendNodeId → reason) that are drawn invisibly: transparent, off-screen, clipped,
   * zero-sized or with zero-size / transparent text. Computed by the engine in an isolated world
   * ({@link import("./hidden.js").computeHidden}); a node inherits its ancestor's mark. Agent format only.
   */
  hidden?: ReadonlyArray<readonly [number, string]>;
  /** `"mark"` (default) adds `[hidden: …]` to those nodes; `"exclude"` leaves them (and their subtrees) out. */
  hiddenMode?: "mark" | "exclude";
  /**
   * BrowserTwin addition (default on): refs for elements Chrome reports as clickable without a
   * role or focus (`clickable "…"`). `false` renders exactly the compat text (golden tests).
   */
  clickables?: boolean;
}

/** See {@link RenderOptions.format}. */
export type SnapshotFormat = "agent" | "compat";

/** One document inside the snapshot: index 0 is the main frame, others are iframe documents. */
export interface DocInfo {
  index: number;
  /** Parent document index, -1 for the main frame. */
  parent: number;
  /** backendNodeId of the owning `<iframe>` element inside the parent document (0 for main). */
  ownerDomId: number;
  url: string;
  documentToken: string;
  /** True when the iframe content was redacted by Chrome (no children). */
  redacted: boolean;
}

/** A ref before frame ids / locators are attached. */
export interface RenderedRef {
  refId: number;
  backendNodeId: number;
  role: string;
  name: string;
  /** Document the node lives in (index into {@link RenderResult.docs}). */
  doc: number;
  /** 1 when APC shows a name attribute, label or URL, i.e. a locator candidate may exist. */
  cand?: 1;
  /** 1 when the node is inside a user-agent shadow tree (never resolved into JS). */
  ua?: 1;
  /** 1 for a native `<select>` (combobox/listbox): its options are listed under it. */
  sel?: 1;
  /** 1 when the ref comes from Chrome's clickability signals alone (not focusable, no native role). */
  click?: 1;
  /** 1 for a ref with no name and no text or named node under it (an icon-only control): a name may be inferred. */
  icon?: 1;
}

export interface RenderResult {
  content: string;
  refs: RenderedRef[];
  docs: DocInfo[];
}

/** Thrown for invalid `root` (not found / ambiguous). The engine maps it to BTWIN_SNAPSHOT_FAILED. */
export class RenderError extends Error {}

/** Output tree node. */
interface ONode {
  role: string;
  name?: string;
  /** For `text` nodes: normalized text ("" renders as a bare `text`). */
  text?: string;
  url?: string;
  ref: boolean;
  apc: ApcNode;
  doc: number;
  /** Inside a user-agent shadow tree (date/file/media control internals). */
  ua: boolean;
  /** Why the node is not visibly drawn (agent format; inherited from the nearest hidden ancestor). */
  hidden?: string;
  /** Ref given for clickability signals alone (see {@link clickOnly}). */
  click?: boolean;
  children: ONode[];
}

/**
 * Whether children of this node live in a user-agent shadow tree. Inputs, selects, textareas
 * and media elements render their interactive parts (date fields, file button, media
 * scrubber) in UA shadow DOM; buttons and fieldsets have light-DOM children.
 */
function hostsUaShadow(n: ApcNode): boolean {
  if (n.type === CA.VIDEO) return true;
  if (n.type !== CA.FORM_CONTROL) return false;
  const t = n.formControl?.type ?? 0;
  return !(t >= 16 && t <= 20); // BUTTON_BUTTON..BUTTON_POPOVER, FIELDSET
}

function empty(r: Rect | undefined): boolean {
  return !r || r.w <= 0 || r.h <= 0;
}

/** Collapses ASCII whitespace runs and trims ASCII whitespace. NBSP and other spaces are kept. */
export function normalizeText(s: string): string {
  return s.replace(/[ \t\n\r\f]+/g, " ").replace(/^ | $/g, "");
}

/** Whether the compat grammar gives this node a ref. */
function isRefTarget(n: ApcNode, role: string): boolean {
  switch (n.type) {
    case CA.ANCHOR:
    case CA.FORM_CONTROL:
    case CA.IFRAME:
      return true;
    case CA.ROOT:
    case CA.TEXT:
      return false;
  }
  // Click reasons alone (inner editors, click handlers) do not get a ref; focusability does.
  void role;
  return n.focusable;
}

/**
 * BrowserTwin addition: Chrome's `ClickabilityReason`s that mean "a user can click this" for an
 * element without a native role or focus (div checkboxes, span buttons). EDITABLE (inner editors)
 * and hover-only reasons are left out: they mark text, not controls.
 */
const CLICK_REASONS = new Set([
  1, // CLICK_HANDLER
  2, // MOUSE_EVENTS
  3, // KEY_EVENTS
  5, // CURSOR_POINTER
  6, // ARIA_ROLE
  7, // ARIA_HAS_POPUP
  8, // ARIA_EXPANDED_TRUE
  9, // ARIA_EXPANDED_FALSE
  10, // TAB_INDEX
  12, // MOUSE_CLICK
  15, // ARIA_TOGGLE
  16, // ARIA_SELECTABLE
]);
/** Reasons a descendant inherits from a clickable ancestor without being a control of its own. */
const INHERITED_REASONS = new Set([5, 2]);

/** Characters of descendant text used as the name of a `clickable` node. */
export const CLICK_NAME_MAX = 80;

/**
 * Whether a node that the compat grammar leaves without a ref is still a click target by Chrome's own signals.
 * `insideRef`: an ancestor already has a ref; then a node whose only signals are inherited ones
 * (pointer cursor, mouse listeners on an ancestor) is part of that control, not a new one.
 */
function clickOnly(n: ApcNode, insideRef: boolean): boolean {
  if (n.type === CA.ROOT || n.type === CA.TEXT || n.disabled) return false;
  const reasons = n.clickabilityReasons.filter((r) => CLICK_REASONS.has(r));
  if (reasons.length === 0) return false;
  if (insideRef && reasons.every((r) => INHERITED_REASONS.has(r))) return false;
  return !empty(n.outer);
}

function descendantText(o: ONode): string {
  const parts: string[] = [];
  const walk = (x: ONode) => {
    // Text the page draws invisibly stays a marked child; it never becomes part of a visible control's name.
    if (x !== o && x.hidden && !o.hidden) return;
    if (x.text) parts.push(x.text);
    // A nested clickable has folded its text into its name.
    if (x !== o && x.click && x.name) {
      parts.push(x.name);
      return;
    }
    for (const c of x.children) walk(c);
  };
  walk(o);
  return normalizeText(parts.join(" "));
}

function build(n: ApcNode, doc: number, docs: DocInfo[], ua: boolean, insideRef = false, clicks = true, hidden?: ReadonlyMap<number, string>, hiddenWhy?: string): ONode {
  const role = roleOf(n);
  const o: ONode = { role, ref: false, apc: n, doc, ua, children: [] };
  const why = hiddenWhy ?? (doc === 0 && n.type !== CA.ROOT ? hidden?.get(n.domId) : undefined);
  if (why) o.hidden = why;
  if (n.type === CA.TEXT) {
    o.text = normalizeText(n.text ?? "");
  } else {
    if (n.label) o.name = n.label;
    if (n.url) o.url = n.url;
    o.ref = isRefTarget(n, role);
    if (clicks && !o.ref && !ua && clickOnly(n, insideRef)) {
      o.ref = true;
      o.click = true;
      // An explicit ARIA role (role=checkbox on a div) is kept; a bare element is `clickable`.
      if (!(n.ariaRole && n.ariaRole !== AX_UNKNOWN)) o.role = "clickable";
    }
  }
  let childDoc = doc;
  if (n.type === CA.IFRAME) {
    childDoc = docs.length;
    docs.push({
      index: childDoc,
      parent: doc,
      ownerDomId: n.domId,
      url: n.frame?.url ?? "",
      documentToken: n.frame?.documentToken ?? "",
      redacted: (n.frame?.redactedReason ?? 0) !== 0,
    });
  }
  const childUa = ua || hostsUaShadow(n);
  const childInside = (insideRef || o.ref) && n.type !== CA.IFRAME;
  // A hidden mark stops at an iframe: its document is not covered by the main-document check.
  for (const c of n.children) o.children.push(build(c, childDoc, docs, childUa, childInside, clicks, hidden, n.type === CA.IFRAME ? undefined : why));
  if (o.click && !o.name) {
    const t = descendantText(o);
    if (t.length > CLICK_NAME_MAX) {
      o.name = t.slice(0, CLICK_NAME_MAX) + "…";
    } else if (t) {
      o.name = t;
      // The name already says what the only text child says.
      if (o.children.length === 1 && o.children[0]!.text === t) o.children = [];
    }
  }
  return o;
}

/** hiddenMode "exclude": drops hidden nodes with their subtrees (the top node is kept). */
function dropHidden(o: ONode): void {
  o.children = o.children.filter((c) => !c.hidden);
  for (const c of o.children) dropHidden(c);
}

/**
 * Viewport scope: drop subtrees with no visible box anywhere. Only the top node is always kept;
 * an iframe document's `root` counts like any other node, so an off-screen (e.g. lazy) iframe
 * whose document has nothing visible disappears together with its `root`.
 */
function filterViewport(o: ONode, top = true): ONode | null {
  const kids: ONode[] = [];
  for (const c of o.children) {
    const k = filterViewport(c, false);
    if (k) kids.push(k);
  }
  o.children = kids;
  if (top) return o;
  if (kids.length === 0 && empty(o.apc.visible)) return null;
  return o;
}

function collapsible(o: ONode): boolean {
  return o.role === "container" && o.apc.type === CA.CONTAINER && !o.name && !o.ref && o.apc.annotatedRoles.length === 0;
}

/**
 * Unnamed, non-interactive containers without an annotated role (header, nav, section, ...) are unwrapped when they have exactly one child or are
 * the only child of their parent (compat behaviour).
 */
function collapse(o: ONode, onlyChild: boolean): ONode[] {
  const single = o.children.length === 1;
  const kids: ONode[] = [];
  for (const c of o.children) kids.push(...collapse(c, single));
  o.children = kids;
  if (collapsible(o) && (kids.length === 1 || onlyChild)) return kids;
  return [o];
}

function findSubtree(root: ONode, id: number): ONode {
  const hits: ONode[] = [];
  const seenDocs = new Set<number>();
  const walk = (o: ONode) => {
    if (o.apc.domId === id && o.apc.type !== CA.TEXT && !seenDocs.has(o.doc)) {
      seenDocs.add(o.doc);
      hits.push(o);
    }
    for (const c of o.children) walk(c);
  };
  walk(root);
  if (hits.length === 0) throw new RenderError(`Snapshot root node ${id} was not found.`);
  // a backendNodeId that exists in several frames to the main-frame node.
  const main = hits.find((h) => h.doc === 0);
  if (main) return main;
  if (hits.length > 1) throw new RenderError(`Snapshot root node ${id} is ambiguous: it exists in ${hits.length} frames.`);
  return hits[0]!;
}

/**
 * interactiveOnly: only ref nodes remain. Non-ref nodes are dropped and their interactive
 * descendants move up; a ref node keeps its interactive descendants nested (iframe documents
 * follow the iframe line without their `root`).
 */
function interactive(o: ONode): ONode[] {
  const out: ONode[] = [];
  for (const c of o.children) {
    const flat = interactive(c);
    if (c.ref) {
      c.children = flat;
      out.push(c);
    } else {
      out.push(...flat);
    }
  }
  return out;
}

/** Renders the decoded page. */
export function renderApc(page: ApcPage, opts: RenderOptions = {}): RenderResult {
  const docs: DocInfo[] = [{ index: 0, parent: -1, ownerDomId: 0, url: page.mainFrameUrl ?? "", documentToken: page.mainFrameToken ?? "", redacted: false }];
  const agent = opts.format !== "compat";
  const hidden = agent && opts.hidden?.length ? new Map(opts.hidden) : undefined;
  // compat format renders the compat text byte for byte, so no clickable refs either.
  const tree = build(page.root, 0, docs, false, false, agent && opts.clickables !== false, hidden);
  if (hidden && opts.hiddenMode === "exclude") dropHidden(tree);
  let top: ONode;
  if (opts.scope === "subtree") {
    if (typeof opts.root !== "number") throw new RenderError("scope 'subtree' requires a numeric root backendNodeId.");
    top = findSubtree(tree, opts.root);
  } else {
    top = tree;
  }
  const collapsed = collapse(top, false);
  top = collapsed.length === 1 && collapsed[0] === top ? top : { ...top, children: collapsed };
  // Viewport filtering runs after container collapsing (a wrapper whose other children are off-screen is kept).
  if (opts.scope === "only_within_viewport") top = filterViewport(top) ?? top;
  if (opts.interactiveOnly) {
    const kids = interactive(top);
    top = { ...top, children: kids };
    if (!top.ref && top.apc.type !== CA.ROOT) {
      // Subtree root that is not itself interactive: render its interactive descendants at top level.
      return emit(kids, docs, opts.scope !== "subtree", agent);
    }
  }
  return emit([top], docs, opts.scope !== "subtree", agent);
}

/** Native `<select>` (FORM_CONTROL_TYPE_SELECT_ONE / _MULTIPLE). */
function isSelect(n: ApcNode): boolean {
  const t = n.formControl?.type ?? 0;
  return n.type === CA.FORM_CONTROL && (t === 12 || t === 13);
}

/**
 * Characters a page must not be able to put raw into agent-facing output: C0 controls (newline, carriage
 * return, NUL, ESC of ANSI sequences, …), DEL, C1 controls and the Unicode line/paragraph separators.
 */
export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const CONTROL_CHARS_G = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * Agent format: a JSON string literal (`\\`, `\"`, `\n`, `\r`, `\t`, other controls as `\uXXXX`), plus DEL,
 * C1 and U+2028/U+2029 as `\uXXXX`. One line, unambiguous, and `JSON.parse` gives the page's string back.
 */
export function quoteAgent(s: string): string {
  return JSON.stringify(s).replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/**
 * The compat format quotes names and text verbatim, without escaping inner quotes or backslashes. Even then a page
 * cannot plant the NUL placeholders {@link applyLocators} replaces: NUL becomes U+FFFD.
 */
function quoteSdk(s: string): string {
  return `"${s.replace(/\u0000/g, "\ufffd")}"`;
}

/** Agent format URL: controls, spaces, quotes and brackets percent-encoded, so a URL cannot close the `[…]` meta. */
export function urlAgent(u: string): string {
  return u.replace(/[\u0000-\u0020"[\]\u007f-\u009f\u2028\u2029]/g, (c) => encodeURIComponent(c) === c ? "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0") : encodeURIComponent(c));
}

/** FORM_CONTROL_TYPE_INPUT_CHECKBOX, FORM_CONTROL_TYPE_INPUT_RADIO. */
function isCheckable(n: ApcNode): boolean {
  const t = n.formControl?.type ?? 0;
  return n.type === CA.FORM_CONTROL && (t === 2 || t === 7);
}

/**
 * wwt-lite: characters kept of one text or name in a viewport or full-page snapshot. Long notice
 * popups and terms put kilobytes of text into a single node, which an agent does not need in order to
 * act; the line keeps the start and says how much was left out. A subtree snapshot keeps the full text.
 */
export const TEXT_MAX = 300;

function quoteCapped(s: string, cap: boolean, agent: boolean): string {
  const quote = agent ? quoteAgent : quoteSdk;
  if (!cap || s.length <= TEXT_MAX) return quote(s);
  return `${quote(s.slice(0, TEXT_MAX) + "…")} (+${s.length - TEXT_MAX} chars)`;
}

/** Whether any node under `o` shows text or a name (then `o` is no icon-only control). */
function namedBelow(o: ONode): boolean {
  for (const c of o.children) {
    if (c.text || c.name || c.url || namedBelow(c)) return true;
  }
  return false;
}

function emit(tops: ONode[], docs: DocInfo[], cap = false, agent = true): RenderResult {
  const lines: string[] = [];
  const refs: RenderedRef[] = [];
  // Refs the compat grammar would give keep their numbers; refs from clickability signals alone are numbered after them.
  let sdkRefs = 0;
  const count = (o: ONode) => {
    if (o.ref && !o.click) sdkRefs++;
    for (const c of o.children) count(c);
  };
  for (const t of tops) count(t);
  let nextSdk = 1;
  let nextClick = sdkRefs + 1;
  const walk = (o: ONode, depth: number) => {
    let line = "  ".repeat(depth) + o.role;
    if (o.text !== undefined) {
      if (o.text) line += " " + quoteCapped(o.text, cap, agent);
    } else if (o.name) {
      line += " " + quoteCapped(o.name, cap, agent);
    }
    if (agent) {
      // BrowserTwin state markers (agent format): what the compat format leaves out (`checkbox [ref=2]` says nothing of its state).
      if (o.ref && isCheckable(o.apc)) line += o.apc.formControl?.checked ? " [checked]" : " [unchecked]";
      if (o.ref && o.apc.disabled) line += " [disabled]";
      if (o.hidden) line += ` [hidden: ${o.hidden}]`;
    }
    const meta: string[] = [];
    if (o.ref) {
      const refId = o.click ? nextClick++ : nextSdk++;
      // `\u0000LOC<refId>\u0000` is a placeholder that applyLocators() replaces with `, loc=…` or "".
      meta.push(`ref=${refId}\u0000LOC${refId}\u0000`);
      // UA-shadow nodes must never be handed to page JS (Runtime.callFunctionOn on them hangs the
      // renderer in Chrome 157); they can only get a role: locator.
      const cand = !o.ua && !!(o.url || o.apc.label || o.apc.formControl?.fieldName);
      const icon = agent && !o.ua && !o.name && o.text === undefined && !namedBelow(o);
      refs.push({
        refId, backendNodeId: o.apc.domId, role: o.role, name: o.name ?? "", doc: o.doc,
        ...(cand ? { cand: 1 as const } : {}), ...(o.ua ? { ua: 1 as const } : {}),
        ...(!o.ua && isSelect(o.apc) ? { sel: 1 as const } : {}),
        ...(o.click ? { click: 1 as const } : {}),
        ...(icon ? { icon: 1 as const } : {}),
      });
      // 305 N1: placeholder that applyLocators() replaces with ` [inferred: close]` (a state, before the ref) or "".
      if (icon) line += `\u0000INF${refId}\u0000`;
    }
    if (o.url) meta.push(`url=${agent ? urlAgent(o.url) : o.url.replace(/\u0000/g, "%00")}`);
    if (meta.length) line += " [" + meta.join(", ") + "]";
    lines.push(line);
    const last = o.ref ? refs[refs.length - 1] : undefined;
    if (last?.sel && o.ref && last.backendNodeId === o.apc.domId) {
      // Placeholder line that applyLocators() replaces with `options "A", "B" (selected), …` or drops.
      lines.push("  ".repeat(depth + 1) + `\u0000OPT${last.refId}\u0000`);
    }
    for (const c of o.children) walk(c, depth + 1);
  };
  for (const t of tops) walk(t, 0);
  refs.sort((a, b) => a.refId - b.refId);
  return { content: lines.join("\n") + "\n", refs, docs };
}

/**
 * Replaces locator placeholders. `locs` maps refId -> locator (absent = no `loc=`).
 * Placeholders sit right after `ref=N`; a present locator becomes `, loc=<locator>`.
 * Also fills the option line under each native `<select>` from `options` (refId -> list);
 * without an entry the placeholder line is dropped, so the output equals the compat text. An icon-only control gets
 * ` [inferred: <word>]` from `inferred` (refId -> word, see infer.ts); without an entry nothing is added.
 */
export function applyLocators(
  content: string,
  locs: ReadonlyMap<number, string>,
  options: ReadonlyMap<number, string> = new Map(),
  inferred: ReadonlyMap<number, string> = new Map(),
): string {
  return content
    .replace(/\u0000INF(\d+)\u0000/g, (_m, id: string) => {
      // Only words from a fixed list (infer.ts), never page text: a page cannot write here.
      const word = inferred.get(Number(id));
      return word && /^[a-z]{2,12}\??(?: from [a-z-]{2,12})?$/.test(word) ? ` [inferred: ${word}]` : "";
    })
    .replace(/\u0000LOC(\d+)\u0000/g, (_m, id: string) => {
      const loc = locs.get(Number(id));
      // A locator holding a control character (a page's aria-label with a newline) is no usable selector and
      // would break the line: it is left out.
      return loc && !CONTROL_CHARS.test(loc) ? `, loc=${loc}` : "";
    })
    .replace(/^( *)\u0000OPT(\d+)\u0000\n/gm, (_m, indent: string, id: string) => {
      const list = options.get(Number(id));
      return list ? `${indent}options ${list.replace(CONTROL_CHARS_G, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))}\n` : "";
    });
}
