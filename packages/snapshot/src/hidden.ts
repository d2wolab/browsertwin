/**
 * Visibility check for the agent format (BrowserTwin addition): which main-document nodes a page draws
 * invisibly although Chrome reports them as content — `opacity: 0`, transparent text, `font-size: 0`,
 * off-screen (negative) positions, clip-to-nothing and 1px "visually hidden" boxes. Text a user cannot see is
 * a common carrier of instructions planted for agents; the snapshot marks it (`[hidden: …]`) or leaves it out.
 *
 * One `Runtime.evaluate` in an isolated world (the page cannot read or tamper with it) walks the document
 * once and keeps only the top node of each hidden subtree, its descendant text nodes and its descendant
 * elements Chrome may report on their own (links, controls, labelled or role elements). Their backendNodeIds
 * come from one `DOM.describeNode` each, capped at {@link MAX_HIDDEN_NODES}. Iframe documents are not checked.
 *
 * @module
 */
import type { CdpCall } from "@wwt/protocol";
import type { WorldCache } from "./locator.js";

/** Most nodes resolved per snapshot; past it the rest stays unmarked (and is counted in the log). */
export const MAX_HIDDEN_NODES = 400;

const GROUP = "wwt-snapshot-hidden";

/**
 * Walks the document; leaves `globalThis.__wwtHidden = { nodes, why }` in this (isolated) world and returns
 * `{ count, total }`. Reasons: transparent, zero-size text, off-screen, clipped, zero-size.
 */
export const HIDDEN_FN = `(max) => {
  const nodes = [], why = [];
  let total = 0;
  const de = document.documentElement;
  const docW = Math.max(de.scrollWidth, innerWidth), docH = Math.max(de.scrollHeight, innerHeight);
  const alpha0 = (c) => /^rgba\\(.*,\\s*0\\)$|^transparent$/.test(c) || /\\/\\s*0\\)$/.test(c);
  const ownText = (el) => { for (const c of el.childNodes) if (c.nodeType === 3 && c.data.trim()) return true; return false; };
  const reasonOf = (el, st) => {
    if (Number(st.opacity) === 0) return "transparent";
    const clip = st.clip && st.clip !== "auto" && /rect\\(\\s*0(px)?[ ,]+0(px)?[ ,]+0(px)?[ ,]+0(px)?\\s*\\)/.test(st.clip);
    const cp = st.clipPath && /inset\\(\\s*(50%|100%)/.test(st.clipPath);
    if (clip || cp) return "clipped";
    const r = el.getBoundingClientRect();
    if (r.width > 0 || r.height > 0) {
      const x = r.left + scrollX, y = r.top + scrollY;
      if (x + r.width <= 0 || y + r.height <= 0 || x >= docW || y >= docH) return "off-screen";
    }
    // 1px "visually hidden" boxes and collapsed (height 0) panels whose overflow is cut.
    const tiny = (r.width <= 1 && st.overflowX !== "visible") || (r.height <= 1 && st.overflowY !== "visible");
    if (tiny && (el.firstChild || el.getAttribute("aria-label"))) return "zero-size";
    if (ownText(el)) {
      if (parseFloat(st.fontSize) === 0) return "zero-size text";
      if (alpha0(st.color)) return "transparent text";
    }
    return null;
  };
  const SELF = "a,button,input,select,textarea,img,iframe,[role],[aria-label],[tabindex]";
  const collect = (root, reason) => {
    total++;
    if (nodes.length < max) { nodes.push(root); why.push(reason); }
    const w = document.createTreeWalker(root, 5);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n.nodeType === 3 ? !n.data.trim() : !n.matches(SELF)) continue;
      total++;
      if (nodes.length < max) { nodes.push(n); why.push(reason); }
    }
  };
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD)$/;
  const visit = (el) => {
    if (SKIP.test(el.nodeName)) return;
    const st = getComputedStyle(el);
    if (st.display === "none") return;
    const reason = el === document.body || el === de ? null : reasonOf(el, st);
    if (reason) return collect(el, reason);
    if (el.shadowRoot) for (const c of el.shadowRoot.children) visit(c);
    for (const c of el.children) visit(c);
  };
  if (document.body) visit(document.body);
  globalThis.__wwtHidden = { nodes, why };
  return { count: nodes.length, total };
}`;

/**
 * backendNodeId → reason for the hidden nodes of the main document (`[]` when there are none).
 * @param mainSession page session; `frameId` its main frame.
 */
export async function computeHidden(cdp: CdpCall, worlds: WorldCache, mainSession: string, frameId: string, max = MAX_HIDDEN_NODES): Promise<{ pairs: Array<[number, string]>; total: number }> {
  const run = async (ctxId: number) => {
    const r = await cdp("Runtime.evaluate", { expression: `(${HIDDEN_FN})(${max})`, contextId: ctxId, returnByValue: true, silent: true }, mainSession);
    const v = (r as { result?: { value?: { count?: number; total?: number } } }).result?.value;
    if (!v || !v.count) return { pairs: [], total: v?.total ?? 0 };
    const why = await cdp("Runtime.evaluate", { expression: "globalThis.__wwtHidden.why", contextId: ctxId, returnByValue: true, silent: true }, mainSession);
    const reasons = (why as { result?: { value?: unknown } }).result?.value;
    try {
      const arr = await cdp("Runtime.evaluate", { expression: "globalThis.__wwtHidden.nodes", contextId: ctxId, returnByValue: false, objectGroup: GROUP, silent: true }, mainSession);
      const arrId = (arr as { result?: { objectId?: string } }).result?.objectId;
      if (!arrId || !Array.isArray(reasons)) return { pairs: [], total: v.total ?? 0 };
      const props = await cdp("Runtime.getProperties", { objectId: arrId, ownProperties: true }, mainSession);
      const items = ((props as { result?: Array<{ name: string; value?: { objectId?: string } }> }).result ?? []).filter((p) => /^\d+$/.test(p.name) && p.value?.objectId);
      const pairs = await Promise.all(
        items.map(async (p) => {
          try {
            const d = await cdp("DOM.describeNode", { objectId: p.value!.objectId! }, mainSession);
            const id = (d as { node?: { backendNodeId?: number } }).node?.backendNodeId;
            const reason = reasons[Number(p.name)];
            return typeof id === "number" && typeof reason === "string" ? ([id, reason] as [number, string]) : undefined;
          } catch {
            return undefined;
          }
        }),
      );
      return { pairs: pairs.filter((x): x is [number, string] => !!x), total: v.total ?? 0 };
    } finally {
      await cdp("Runtime.releaseObjectGroup", { objectGroup: GROUP }, mainSession).catch(() => undefined);
      await cdp("Runtime.evaluate", { expression: "delete globalThis.__wwtHidden", contextId: ctxId, silent: true }, mainSession).catch(() => undefined);
    }
  };
  try {
    return await run(await worlds.get(cdp, mainSession, frameId));
  } catch {
    worlds.invalidate(mainSession, frameId);
    return await run(await worlds.get(cdp, mainSession, frameId));
  }
}
