/**
 * S3: snapshot tree from a DOM walk in an isolated world, for Chromes where
 * `Page.getAnnotatedPageContent` (APC) is missing or fails (C6).
 *
 * Produces the same {@link ApcPage} shape the APC decoder does, so the renderer, refs, frame
 * resolution and locators are shared. Per document:
 * 1. `Page.createIsolatedWorld` + one `Runtime.evaluate` of {@link WALKER} (isolated world only —
 *    nothing runs in the main world, no `Runtime.enable`). It returns the emitted tree as JSON,
 *    with every element referred to by its index in a fixed document order.
 * 2. `DOM.getDocument({depth:-1, pierce:true})` gives the backendNodeIds; the same document order
 *    over the CDP tree maps indices to ids (tag names are checked, a mismatch retries once).
 * Same-process iframes are walked in their own frame's world on the same session; OOPIFs on the
 * session the daemon lists in `frameSessions`.
 *
 * The node kinds follow what APC emits (paragraph, heading, list, table, anchor, form control,
 * image, iframe, …; inline elements are transparent, each DOM text node is a text node). It is an
 * approximation: user-agent shadow content (date fields, media controls) and closed shadow roots
 * are not visible from an isolated world, and accessible names come from `aria-label` /
 * `aria-labelledby` only.
 *
 * @module
 */
import type { CdpCall } from "@wwt/protocol";
import type { ApcNode, ApcPage, Rect } from "./proto/apc.js";
import { AXRole, FormControlType } from "./proto/schema.generated.js";
import { CA } from "./roles.js";

/** One emitted node as the walker returns it (compact keys keep the JSON small). */
interface WNode {
  /** Kind: a ContentAttributeType value, or 20 (text). */
  k: number;
  /** Element index in document order (absent for text). */
  i?: number;
  /** Text content (text nodes, image alt). */
  t?: string;
  /** Explicit ARIA role attribute (first token). */
  r?: string;
  /** Accessible label (aria-label / aria-labelledby). */
  l?: string;
  /** Anchor URL. */
  u?: string;
  /** Form control: input type keyword. */
  f?: string;
  /** name attribute, placeholder, checked. */
  n?: string;
  p?: string;
  c?: 1;
  /** Bounding box [x, y, w, h] in this document's viewport, and whether it renders visibly. */
  b?: [number, number, number, number];
  v?: 1;
  /** focusable, clickable, disabled, tabbable. */
  fo?: 1;
  cl?: 1;
  /** ClickabilityReason values (APC numbering): 1 onclick, 5 own pointer cursor, 6 interactive ARIA role. */
  cr?: number[];
  di?: 1;
  ta?: 1;
  /** Annotated landmark roles (AnnotatedRole values). */
  a?: number[];
  /** iframe: frame URL. */
  fu?: string;
  /** Host of a closed shadow root (content comes from the CDP tree). */
  cs?: 1;
  /** Children. */
  ch?: WNode[];
}

/** Emitted nodes per document before the walk stops (APC-sized output; ~10k snapshot lines). */
export const DOM_WALK_MAX_NODES = 10000;
/** Time budget of one document's walk in the page (ms). */
export const DOM_WALK_BUDGET_MS = 3000;

interface WalkResult {
  /** Set when the walk stopped at a cap. */
  cut?: { nodes: number; reason: "nodes" | "time" };
  /** Tag names of every element in document order (index → tag), for alignment checks. */
  tags: string[];
  root: WNode;
  viewport: [number, number];
  url: string;
}

/**
 * The walker. Runs in an isolated world of one document. Element order (the index space shared
 * with the CDP tree): pre-order over elements; for each element first its open shadow root's
 * children, then its light children. Emission follows the composed tree (slots expanded).
 */
const WALKER_FN = String.raw`((closedHosts) => {
  const closedSet = new Set(closedHosts);
  // Top-layer elements (modal dialogs, open popovers) come after the rest of the page, as in APC.
  const topLayer = [];
  const MAX = ${DOM_WALK_MAX_NODES}, DEADLINE = performance.now() + ${DOM_WALK_BUDGET_MS};
  let emitted = 0, cut;
  const full = () => {
    if (cut) return true;
    if (emitted >= MAX) cut = { nodes: emitted, reason: "nodes" };
    else if ((emitted & 255) === 0 && performance.now() > DEADLINE) cut = { nodes: emitted, reason: "time" };
    return !!cut;
  };
  const order = new Map();
  const tags = [];
  const index = (root) => {
    const visit = (el) => {
      order.set(el, tags.length);
      tags.push(el.nodeName);
      const sr = el.shadowRoot;
      if (sr) for (const c of sr.children) visit(c);
      for (const c of el.children) visit(c);
    };
    for (const c of root.children) visit(c);
  };
  index(document);
  const SKIP = new Set(["SCRIPT","STYLE","NOSCRIPT","TEMPLATE","HEAD","TITLE","META","LINK","BASE","title","desc","metadata"]);
  const KIND = { P: 4, H1: 5, H2: 5, H3: 5, H4: 5, H5: 5, H6: 5, OL: 6, UL: 7, DL: 7, MENU: 7, FORM: 8, IMG: 9, TABLE: 10, TD: 11, TH: 11, TR: 21, LI: 23, DT: 23, DD: 23, CANVAS: 26, VIDEO: 27, IFRAME: 3, FRAME: 3 };
  const LANDMARK = { HEADER: 1, NAV: 2, MAIN: 4, SECTION: 5, ARTICLE: 6, ASIDE: 7, FOOTER: 8 };
  const INLINE = /^(inline|contents)$/;
  const CLICK_ROLES = new Set(["button","checkbox","radio","switch","tab","menuitem","menuitemcheckbox","menuitemradio","option","link","treeitem","combobox"]);
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
  };
  const labelOf = (el) => {
    const a = el.getAttribute("aria-label");
    if (a && a.trim()) return a.trim();
    const ids = el.getAttribute("aria-labelledby");
    if (ids) {
      const root = el.getRootNode();
      const s = ids.split(/\s+/).map((id) => (root.getElementById ? root.getElementById(id) : document.getElementById(id))).filter(Boolean).map((n) => n.textContent.trim()).join(" ").trim();
      if (s) return s;
    }
    return undefined;
  };
  const formType = (el) => {
    switch (el.nodeName) {
      case "SELECT": return el.multiple ? "select-multiple" : "select-one";
      case "TEXTAREA": return "textarea";
      case "BUTTON": return "button-" + (el.getAttribute("type") || "submit").toLowerCase();
      case "FIELDSET": return "fieldset";
      case "OUTPUT": return "output";
      case "INPUT": return (el.type || "text").toLowerCase();
    }
    return undefined;
  };
  const focusable = (el, st) => {
    if (el.hasAttribute("tabindex")) return true;
    // Keyboard-focusable scroll containers (Chrome focuses scrollers without focusable content).
    if (/(auto|scroll)/.test(st.overflowY + st.overflowX) && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)) return true;
    if (el.disabled) return false;
    if (el.tabIndex >= 0) return true;
    return el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable);
  };
  const emitText = (node, parentStyle, out) => {
    let t = node.data;
    if (!t || !/[^ \t\n\r\f]/.test(t)) return;
    if (parentStyle && parentStyle.visibility === "hidden") return;
    const tt = parentStyle && parentStyle.textTransform;
    if (tt === "uppercase") t = t.toUpperCase();
    else if (tt === "lowercase") t = t.toLowerCase();
    if (full()) return;
    emitted++;
    out.push({ k: 20, t });
  };
  const children = (nodes, style, out) => {
    for (const n of nodes) {
      if (n.nodeType === 3) emitText(n, style, out);
      else if (n.nodeType === 1) emit(n, out);
    }
  };
  const composedChildren = (el) => {
    if (el.nodeName === "SLOT") return el.assignedNodes({ flatten: true }).length ? el.assignedNodes({ flatten: true }) : el.childNodes;
    return el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes;
  };
  const emit = (el, out) => {
    if (SKIP.has(el.nodeName) || full()) return;
    const st = getComputedStyle(el);
    if (st.display === "none") return;
    const tag = el.nodeName;
    // Not rendered: only descendants that turn visible again (visibility:visible) can appear.
    if (st.visibility === "hidden" || /^(TBODY|THEAD|TFOOT)$/.test(tag)) {
      children(composedChildren(el), st, out);
      return;
    }
    const role = (el.getAttribute("role") || "").trim().split(/\s+/)[0] || undefined;
    const label = labelOf(el);
    const fo = focusable(el, st);
    // Click signals visible from an isolated world (listeners added with addEventListener are not).
    const cr = [];
    if (el.hasAttribute("onclick")) cr.push(1);
    if (st.cursor === "pointer" && !(el.parentElement && getComputedStyle(el.parentElement).cursor === "pointer")) cr.push(5);
    if (role && CLICK_ROLES.has(role.toLowerCase())) cr.push(6);
    let kind;
    let ft;
    if (tag === "A") kind = 22; // APC: every <a> is an anchor (no url without href)
    else if (tag !== "INPUT" || el.type !== "hidden") {
      ft = formType(el);
      if (ft) kind = 24;
    }
    if (kind === undefined && tag === "INPUT") return; // hidden input
    if (kind === undefined && KIND[tag] !== undefined) kind = KIND[tag];
    if (kind === undefined && tag === "svg") kind = 25;
    if (kind === undefined && tag === "DIALOG") kind = el.open ? (el.matches(":modal") ? 28 : 29) : undefined;
    if (kind === undefined && tag === "DIALOG") return;
    const landmark = LANDMARK[tag];
    const wrapsControl = tag === "LABEL" && !!el.querySelector("input:not([type=hidden]),select,textarea,button");
    const inline = INLINE.test(st.display) && !(st.display === "inline" && (tag === "svg"));
    const closedHost = closedSet.has(order.get(el));
    if (kind === undefined && closedHost) kind = 2;
    if (kind === undefined) {
      // A plain shadow host renders as its shadow content (APC shows no box for it).
      const plainHost = !!el.shadowRoot && !fo && !role && !label && landmark === undefined;
      if (plainHost || (inline && !fo && !role && !label && landmark === undefined && !wrapsControl && !cr.length)) {
        children(composedChildren(el), st, out);
        return;
      }
      kind = 2;
    }
    emitted++;
    const node = { k: kind, i: order.get(el) };
    if (role) node.r = role;
    if (label) node.l = label;
    if (kind === 22 && el.hasAttribute("href")) node.u = el.href;
    if (closedHost) node.cs = 1;
    if (ft) {
      node.f = ft;
      const nm = el.getAttribute("name");
      if (nm) node.n = nm;
      const ph = el.getAttribute("placeholder");
      if (ph) node.p = ph;
      if (el.checked) node.c = 1;
    }
    if (kind === 3) node.fu = el.src || "about:blank";
    node.b = box(el);
    if (st.visibility !== "hidden" && (typeof el.checkVisibility !== "function" || el.checkVisibility())) node.v = 1;
    if (fo || kind === 28) node.fo = 1;
    if (fo && el.tabIndex >= 0) node.ta = 1;
    if (el.disabled) node.di = 1;
    if (cr.length) {
      node.cl = 1;
      node.cr = cr;
    }
    if (landmark !== undefined) node.a = [landmark];
    const out2 = [];
    if (kind === 9) {
      const alt = el.getAttribute("alt");
      if (alt && alt.trim()) {
        // APC: an image with alt text is a box holding the image and its caption text.
        out.push({ k: 2, ch: [node, { k: 20, t: alt }] });
        return;
      }
    } else if (kind === 24 && tag === "INPUT") {
      // What the user-agent shadow shows: the value (or placeholder) of text-like inputs, a button's label.
      const t = el.type;
      const shown = /^(text|search|number|url|tel|email|submit|button)$/.test(t) ? el.value || (t === "submit" || t === "button" ? "" : el.placeholder) : "";
      if (shown) out2.push({ k: 20, t: shown });
    } else if (kind === 24 && tag === "TEXTAREA") {
      el.value.split("\n").forEach((line, i) => {
        if (i) out2.push({ k: 20, t: "" });
        if (line) out2.push({ k: 20, t: line });
      });
    } else if (kind !== 3) {
      children(composedChildren(el), st, out2);
    }
    if (out2.length) node.ch = out2;
    if (kind === 28 || (el.matches && el.matches(":popover-open"))) {
      topLayer.push(node);
      return;
    }
    // An empty element without a box (e.g. a sized-less role=img div) is not in the APC tree.
    if (!out2.length && kind !== 24 && kind !== 22 && kind !== 3 && !fo && !closedHost && node.b[2] * node.b[3] === 0) return;
    out.push(node);
  };
  const top = [];
  const body = document.body || document.documentElement;
  if (body) children(composedChildren(body), getComputedStyle(body), top);
  top.push(...topLayer);
  return { tags, root: { k: 1, ch: top }, viewport: [innerWidth, innerHeight], url: location.href, cut };
})`;

/**
 * The walker expression for one document. `closedHosts` are element indices (document order) of hosts with a
 * closed shadow root: invisible from an isolated world, they are kept as boxes (`cs`) and filled from the CDP tree.
 */
export function walkerExpression(closedHosts: readonly number[] = []): string {
  return `${WALKER_FN}(${JSON.stringify(closedHosts)})`;
}

/** The walker for a document without closed shadow roots. */
export const WALKER = walkerExpression([]);

/** Input type keyword → FormControlType value. */
const FORM_TYPES: Record<string, number> = (() => {
  const byName: Record<string, number> = {};
  for (const [v, n] of Object.entries(FormControlType)) byName[n] = Number(v);
  const t = (n: string) => byName[`FORM_CONTROL_TYPE_${n}`] ?? 0;
  return {
    contenteditable: t("CONTENT_EDITABLE"), checkbox: t("INPUT_CHECKBOX"), email: t("INPUT_EMAIL"), month: t("INPUT_MONTH"),
    number: t("INPUT_NUMBER"), password: t("INPUT_PASSWORD"), radio: t("INPUT_RADIO"), search: t("INPUT_SEARCH"),
    tel: t("INPUT_TELEPHONE"), text: t("INPUT_TEXT"), url: t("INPUT_URL"), "select-one": t("SELECT_ONE"),
    "select-multiple": t("SELECT_MULTIPLE"), textarea: t("TEXT_AREA"), "button-button": t("BUTTON_BUTTON"),
    "button-submit": t("BUTTON_SUBMIT"), "button-reset": t("BUTTON_RESET"), "button-menu": t("BUTTON_BUTTON"),
    fieldset: t("FIELDSET"), button: t("INPUT_BUTTON"), color: t("INPUT_COLOR"), date: t("INPUT_DATE"),
    "datetime-local": t("INPUT_DATETIME_LOCAL"), file: t("INPUT_FILE"), image: t("INPUT_IMAGE"), range: t("INPUT_RANGE"),
    reset: t("INPUT_RESET"), submit: t("INPUT_SUBMIT"), time: t("INPUT_TIME"), week: t("INPUT_WEEK"), output: t("OUTPUT"),
  };
})();

/** ARIA role word → AXRole value (Chromium's mapping where the names differ). */
const AX_BY_NAME: Map<string, number> = (() => {
  const m = new Map<string, number>();
  for (const [v, n] of Object.entries(AXRole)) m.set(n.replace(/^AX_ROLE_/, "").toLowerCase(), Number(v));
  const alias: Record<string, string> = {
    textbox: "textfield", combobox: "comboboxgrouping", img: "image", image: "image", presentation: "none",
    none: "none", heading: "heading", listitem: "listitem", gridcell: "cell", rowheader: "rowheader",
    "graphics-document": "graphicsdocument", "graphics-object": "graphicsobject", "graphics-symbol": "graphicssymbol",
  };
  for (const [aria, ax] of Object.entries(alias)) {
    const v = m.get(ax);
    if (v !== undefined) m.set(aria, v);
  }
  return m;
})();

function rect(b: [number, number, number, number] | undefined, dx: number, dy: number): Rect | undefined {
  return b ? { x: b[0] + dx, y: b[1] + dy, w: b[2], h: b[3] } : undefined;
}

function intersect(a: Rect | undefined, v: Rect): Rect | undefined {
  if (!a) return undefined;
  const x = Math.max(a.x, v.x);
  const y = Math.max(a.y, v.y);
  const r = Math.min(a.x + a.w, v.x + v.w);
  const b = Math.min(a.y + a.h, v.y + v.h);
  return r > x && b > y ? { x, y, w: r - x, h: b - y } : undefined;
}

/** CDP DOM node (the fields used here). */
interface CdpNode {
  nodeType: number;
  nodeName: string;
  nodeValue?: string;
  attributes?: string[];
  backendNodeId: number;
  frameId?: string;
  children?: CdpNode[];
  shadowRoots?: (CdpNode & { shadowRootType?: string })[];
  contentDocument?: CdpNode;
}

function attr(n: CdpNode, name: string): string | undefined {
  const a = n.attributes ?? [];
  for (let i = 0; i + 1 < a.length; i += 2) if (a[i] === name) return a[i + 1];
  return undefined;
}

/** Input types whose interactive parts live in a user-agent shadow tree that APC shows. */
const UA_PARTS = new Set(["date", "time", "datetime-local", "month", "week", "file"]);

/**
 * The user-agent shadow parts APC shows for date-like and file inputs, read from the CDP tree (an
 * isolated world cannot see user-agent shadow roots): date fields (`role=spinbutton` with their
 * label and placeholder text), separators, and the file input's button and status text.
 */
function uaParts(input: CdpNode): ApcNode[] {
  const base = (type: number, domId: number): ApcNode => ({
    type, domId, ariaRole: 0, hasInteraction: false, focusable: false, clickable: false, disabled: false, tabbable: false,
    clickabilityReasons: [], annotatedRoles: [], children: [],
  });
  const text = (t: string, domId: number): ApcNode => ({ ...base(CA.TEXT, domId), text: t });
  const out: ApcNode[] = [];
  const visit = (n: CdpNode, into: ApcNode[]) => {
    if (n.nodeType === 3) {
      if (n.nodeValue && /[^ \t\n\r\f]/.test(n.nodeValue)) into.push(text(n.nodeValue, n.backendNodeId));
      return;
    }
    if (n.nodeType !== 1) return;
    const role = attr(n, "role");
    if (role === "spinbutton") {
      const node = { ...base(CA.CONTAINER, n.backendNodeId), ariaRole: AX_BY_NAME.get("spinbutton") ?? 0, focusable: true, hasInteraction: true };
      const label = attr(n, "aria-label");
      if (label) node.label = label;
      for (const c of n.children ?? []) visit(c, node.children);
      into.push(node);
      return;
    }
    if (role === "button" && attr(n, "aria-haspopup")) return; // calendar picker icon: not in APC
    if (n.nodeName === "INPUT" && attr(n, "type") === "button") {
      const node = { ...base(CA.FORM_CONTROL, n.backendNodeId), focusable: true, hasInteraction: true };
      node.formControl = { type: FORM_TYPES.button!, fieldName: "", placeholder: "", checked: false };
      for (const sr of n.shadowRoots ?? []) for (const c of sr.children ?? []) visit(c, node.children);
      into.push(node);
      return;
    }
    for (const sr of n.shadowRoots ?? []) for (const c of sr.children ?? []) visit(c, into);
    for (const c of n.children ?? []) visit(c, into);
  };
  for (const sr of input.shadowRoots ?? []) if (sr.shadowRootType === "user-agent") for (const c of sr.children ?? []) visit(c, out);
  return out;
}

const CDP_KIND: Record<string, number> = {
  P: CA.PARAGRAPH, H1: CA.HEADING, H2: CA.HEADING, H3: CA.HEADING, H4: CA.HEADING, H5: CA.HEADING, H6: CA.HEADING,
  OL: CA.ORDERED_LIST, UL: CA.UNORDERED_LIST, LI: CA.LIST_ITEM, FORM: CA.FORM, IMG: CA.IMAGE, TABLE: CA.TABLE,
  TR: CA.TABLE_ROW, TD: CA.TABLE_CELL, TH: CA.TABLE_CELL,
};
const CDP_SKIP = new Set(["SCRIPT", "STYLE", "TEMPLATE", "SLOT", "LINK", "META"]);

/**
 * Content of closed shadow roots, from the CDP tree (an isolated world cannot see it; no style information, so every
 * element is a box and geometry is the host's). Controls and links keep their backendNodeIds so refs act on them.
 */
function closedShadow(host: CdpNode, docUrl: string, outer: Rect | undefined, visible: Rect | undefined): ApcNode[] {
  const base = (type: number, domId: number): ApcNode => ({
    type, domId, ariaRole: 0, hasInteraction: false, focusable: false, clickable: false, disabled: false, tabbable: false,
    clickabilityReasons: [], annotatedRoles: [], children: [],
    ...(outer ? { outer } : {}), ...(visible ? { visible } : {}),
  });
  const conv = (n: CdpNode, into: ApcNode[]): void => {
    if (n.nodeType === 3) {
      if (n.nodeValue && /[^ \t\n\r\f]/.test(n.nodeValue)) into.push({ ...base(CA.TEXT, n.backendNodeId), text: n.nodeValue });
      return;
    }
    if (n.nodeType !== 1 || CDP_SKIP.has(n.nodeName) || attr(n, "hidden") !== undefined) {
      if (n.nodeName === "SLOT") for (const c of n.children ?? []) conv(c, into);
      return;
    }
    const tag = n.nodeName;
    let node: ApcNode;
    if (tag === "A") {
      node = { ...base(CA.ANCHOR, n.backendNodeId) };
      const href = attr(n, "href");
      if (href !== undefined) {
        node.focusable = node.hasInteraction = true;
        try {
          node.url = new URL(href, docUrl).href;
        } catch {
          node.url = href;
        }
      }
    } else if (tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
      if (tag === "INPUT" && attr(n, "type") === "hidden") return;
      node = { ...base(CA.FORM_CONTROL, n.backendNodeId), focusable: true, hasInteraction: true };
      const t = tag === "BUTTON" ? `button-${(attr(n, "type") ?? "submit").toLowerCase()}` : tag === "SELECT" ? (attr(n, "multiple") !== undefined ? "select-multiple" : "select-one") : tag === "TEXTAREA" ? "textarea" : (attr(n, "type") ?? "text").toLowerCase();
      node.formControl = { type: FORM_TYPES[t] ?? FORM_TYPES.text!, fieldName: attr(n, "name") ?? "", placeholder: attr(n, "placeholder") ?? "", checked: attr(n, "checked") !== undefined };
      if (attr(n, "disabled") !== undefined) node.disabled = true;
    } else {
      node = base(CDP_KIND[tag] ?? CA.CONTAINER, n.backendNodeId);
    }
    const role = attr(n, "role");
    if (role) node.ariaRole = AX_BY_NAME.get(role.toLowerCase()) ?? 0;
    const label = attr(n, "aria-label");
    if (label) node.label = label;
    if (attr(n, "tabindex") !== undefined) node.focusable = node.hasInteraction = true;
    for (const sr of n.shadowRoots ?? []) if (sr.shadowRootType !== "user-agent") for (const c of sr.children ?? []) conv(c, node.children);
    for (const c of n.children ?? []) conv(c, node.children);
    into.push(node);
  };
  const out: ApcNode[] = [];
  for (const sr of host.shadowRoots ?? []) if (sr.shadowRootType === "closed") for (const c of sr.children ?? []) conv(c, out);
  return out;
}

/** A `<video controls>`'s timeline slider (user-agent shadow), which APC lists as an interactive part. */
function mediaControls(video: CdpNode): ApcNode[] {
  const out: ApcNode[] = [];
  const find = (n: CdpNode): void => {
    if (n.nodeType === 1 && n.nodeName === "INPUT" && attr(n, "type") === "range" && /timeline/.test(attr(n, "pseudo") ?? "")) {
      const node: ApcNode = {
        type: CA.FORM_CONTROL, domId: n.backendNodeId, ariaRole: 0, hasInteraction: true, focusable: true, clickable: false, disabled: false, tabbable: true,
        clickabilityReasons: [], annotatedRoles: [], children: [],
        formControl: { type: FORM_TYPES.range!, fieldName: "", placeholder: "", checked: false },
      };
      const label = attr(n, "aria-label");
      if (label) node.label = label;
      out.push(node);
      return;
    }
    for (const sr of n.shadowRoots ?? []) for (const c of sr.children ?? []) find(c);
    for (const c of n.children ?? []) find(c);
  };
  for (const sr of video.shadowRoots ?? []) if (sr.shadowRootType === "user-agent") for (const c of sr.children ?? []) find(c);
  return out;
}

/** Element order of the CDP tree (same rule as the walker). */
function cdpOrder(doc: CdpNode): CdpNode[] {
  const out: CdpNode[] = [];
  const visit = (n: CdpNode) => {
    out.push(n);
    for (const sr of n.shadowRoots ?? []) if (sr.shadowRootType === "open") for (const c of sr.children ?? []) if (c.nodeType === 1) visit(c);
    for (const c of n.children ?? []) if (c.nodeType === 1) visit(c);
  };
  for (const c of doc.children ?? []) if (c.nodeType === 1) visit(c);
  return out;
}

/** One document to walk. */
interface DocJob {
  frameId: string;
  sessionId: string;
  /** CDP document node (from the session's getDocument). */
  cdpDoc: CdpNode;
  /** Offset of this document's viewport inside the main viewport. */
  dx: number;
  dy: number;
}

export interface DomWalkContext {
  /** Frame id of the page's main frame. */
  mainFrameId: string;
  /** OOPIF frame id → session. */
  frameSessions: ReadonlyMap<string, string>;
}

/** Builds the page tree by walking every document. */
export async function walkPage(cdp: CdpCall, pageSessionId: string, ctx: DomWalkContext): Promise<ApcPage> {
  const docOf = async (sessionId: string): Promise<CdpNode> => (await cdp("DOM.getDocument", { depth: -1, pierce: true }, sessionId)).root as CdpNode;
  const main: DocJob = { frameId: ctx.mainFrameId, sessionId: pageSessionId, cdpDoc: await docOf(pageSessionId), dx: 0, dy: 0 };
  let viewport: Rect | undefined;
  let mainUrl = "";

  const walkDoc = async (job: DocJob, depth: number): Promise<ApcNode> => {
    let res: WalkResult | undefined;
    let order: CdpNode[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const world = await cdp("Page.createIsolatedWorld", { frameId: job.frameId, worldName: "wwt-snapshot-walk", grantUniveralAccess: false }, job.sessionId);
      order = cdpOrder(job.cdpDoc);
      const closed = order.flatMap((n, i) => ((n.shadowRoots ?? []).some((sr) => sr.shadowRootType === "closed") ? [i] : []));
      const r = await cdp("Runtime.evaluate", { expression: walkerExpression(closed), contextId: world.executionContextId, returnByValue: true }, job.sessionId);
      if (r.exceptionDetails) throw new Error(`DOM walk failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      res = r.result.value as WalkResult;
      if (order.length === res.tags.length && order.every((n, i) => n.nodeName === res!.tags[i])) break;
      if (attempt === 1) throw new Error("DOM changed during the snapshot walk");
      // The page changed between the two reads: read both again.
      job = { ...job, cdpDoc: depth === 0 || job.sessionId !== pageSessionId ? await docOf(job.sessionId) : await refreshChild(job) };
    }
    const walk = res!;
    if (depth === 0) {
      viewport = { x: 0, y: 0, w: walk.viewport[0], h: walk.viewport[1] };
      mainUrl = walk.url;
    }
    const view = viewport!;
    const convert = async (w: WNode): Promise<ApcNode> => {
      const el = w.i !== undefined ? order[w.i] : undefined;
      const outer = rect(w.b, job.dx, job.dy);
      const node: ApcNode = {
        type: w.k,
        domId: el?.backendNodeId ?? (w.k === CA.ROOT ? job.cdpDoc.backendNodeId : 0),
        ariaRole: w.r ? (AX_BY_NAME.get(w.r.toLowerCase()) ?? 0) : 0,
        hasInteraction: !!(w.fo || w.cl),
        focusable: !!w.fo,
        clickable: !!w.cl,
        disabled: !!w.di,
        tabbable: !!w.ta,
        clickabilityReasons: w.cr ?? [],
        annotatedRoles: w.a ?? [],
        children: [],
      };
      if (w.l !== undefined) node.label = w.l;
      if (w.k === CA.TEXT) node.text = w.t ?? "";
      if (w.u !== undefined) node.url = w.u;
      if (w.f !== undefined) node.formControl = { type: FORM_TYPES[w.f] ?? FORM_TYPES.text!, fieldName: w.n ?? "", placeholder: w.p ?? "", checked: !!w.c };
      if (outer) node.outer = outer;
      if (w.v) {
        const vis = intersect(outer, view);
        if (vis) node.visible = vis;
      }
      for (const c of w.ch ?? []) node.children.push(await convert(c));
      if (w.f !== undefined && UA_PARTS.has(w.f) && el) node.children.push(...uaParts(el));
      if (w.cs && el) node.children.unshift(...closedShadow(el, walk.url, outer, node.visible));
      if (w.k === CA.VIDEO && el && attr(el, "controls") !== undefined) node.children.push(...mediaControls(el));
      if (w.k === CA.IFRAME && el) {
        node.frame = { url: w.fu ?? "", documentToken: "", redactedReason: 0 };
        const child = await childDoc(job, el, outer);
        if (child) {
          try {
            node.children.push(await walkDoc(child, depth + 1));
          } catch {
            node.frame.redactedReason = 1; // frame gone or not walkable: no content, like a redacted frame
          }
        }
      }
      return node;
    };
    const root = await convert(walk.root);
    if (walk.cut) {
      // Visible in the output: the agent must know the page is longer than the snapshot.
      const what = walk.cut.reason === "nodes" ? `${walk.cut.nodes} nodes` : `${DOM_WALK_BUDGET_MS}ms`;
      root.children.push({
        type: CA.TEXT, domId: 0, ariaRole: 0, text: `[snapshot truncated after ${what}; DOM walk fallback]`,
        hasInteraction: false, focusable: false, clickable: false, disabled: false, tabbable: false, clickabilityReasons: [], annotatedRoles: [], children: [],
      });
    }
    return root;
  };

  const refreshChild = async (job: DocJob): Promise<CdpNode> => {
    const parent = await docOf(job.sessionId);
    const find = (n: CdpNode): CdpNode | undefined => {
      if (n.frameId === job.frameId && n.contentDocument) return n.contentDocument;
      for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) {
        const f = find(c);
        if (f) return f;
      }
      if (n.contentDocument) return find(n.contentDocument);
      return undefined;
    };
    return find(parent) ?? job.cdpDoc;
  };

  const childDoc = async (parent: DocJob, iframe: CdpNode, outer: Rect | undefined): Promise<DocJob | undefined> => {
    const frameId = iframe.frameId;
    if (!frameId) return undefined;
    // Content box offset: the iframe's border box plus its border (2px default) is close enough for the viewport filter.
    const dx = (outer?.x ?? 0) + 2;
    const dy = (outer?.y ?? 0) + 2;
    const oopif = ctx.frameSessions.get(frameId);
    if (oopif) return { frameId, sessionId: oopif, cdpDoc: await docOf(oopif), dx, dy };
    if (iframe.contentDocument) return { frameId, sessionId: parent.sessionId, cdpDoc: iframe.contentDocument, dx, dy };
    return undefined;
  };

  const root = await walkDoc(main, 0);
  const page: ApcPage = { root, mainFrameUrl: mainUrl };
  if (viewport) page.viewport = viewport;
  return page;
}
