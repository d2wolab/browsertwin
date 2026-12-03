/**
 * Names for icon-only controls (305 N1, found on a large Korean shop: a campaign gate's close button was a
 * `clickable` holding only an SVG, so the snapshot showed `clickable [ref=36]` and the agent could not tell it was
 * the way out; it spent 161 s going around the gate).
 *
 * For a ref with no name and no text or named node under it, the isolated world (read only) looks at what the
 * page gives the control and its icon: `class`, `id`, `title`, `data-icon`/`data-testid`/`name`, an SVG `<title>`,
 * the `href` of an SVG `<use>`, an image's file name, an icon font's ligature word, and a lone "×"-like glyph. A
 * match picks one word from a fixed list ({@link INFERRED_WORDS}); the snapshot shows it with what it came from
 * ({@link INFER_SOURCES}), as `[inferred: close from class]` before the ref, apart from the page's own names. With no clue (hashed class names), a small square control in the top
 * right corner of a layer (a dialog, or a fixed or absolute box of at least 200×120) gets `[inferred: close? from corner]`.
 * Page text is never copied: a page can only choose among these words. No match, nothing is added.
 *
 * @module
 */
import type { CdpCall } from "@wwt/protocol";
import type { RenderedRef } from "./render.js";
import type { LocatorDoc, WorldCache } from "./locator.js";

/** Icon-only refs looked at per snapshot (document order); later ones get no inferred name. */
export const MAX_INFERRED = 150;

/** Every word an inferred name can be, in the order they are tried (the first match wins). */
export const INFERRED_WORDS = ["close", "back", "previous", "next", "search", "menu", "more", "share", "like", "cart", "settings", "delete", "play", "pause", "refresh", "home"] as const;
/** The weaker answer from position alone (a small control in a layer's top right corner). */
export const CORNER_CLOSE = "close?";
/**
 * What a word was inferred from (an agent could not tell a banner's close from the popup's), shown as
 * `[inferred: close from class]`: the control's or its icon's `class`, `id`, `title`, a `data-*`/`name` attribute, an
 * SVG (`<use>` href or `<title>`), an image (file name or alt), an icon font word, a lone "×"-like glyph, or only its
 * place in a layer's top right corner.
 */
export const INFER_SOURCES = ["class", "id", "title", "data", "svg", "image", "icon-font", "glyph", "corner"] as const;

const INFER_FN = `function(words, ...els) {
  // Clues the page gives the control and its icon, joined, lower case; camelCase split into words.
  const RULES = {
    close: /(?:^|[^a-z])(?:close|dismiss|btnclose|icoclose|iconclose|icclose|closebtn|closeicon|btnx|icox|times|xmark)(?:[^a-z]|$)|닫기|창\\s*닫|팝업\\s*닫/,
    back: /(?:^|[^a-z])(?:back|goback|btnback|icoback)(?:[^a-z]|$)|뒤로/,
    previous: /(?:^|[^a-z])(?:prev|previous|arrowleft|chevronleft)(?:[^a-z]|$)|이전/,
    next: /(?:^|[^a-z])(?:next|arrowright|chevronright)(?:[^a-z]|$)|다음/,
    search: /(?:^|[^a-z])(?:search|srch|magnifier|magnify|loupe)(?:[^a-z]|$)|검색/,
    menu: /(?:^|[^a-z])(?:menu|hamburger|burger|gnbmenu|allmenu)(?:[^a-z]|$)|메뉴/,
    more: /(?:^|[^a-z])(?:more|kebab|ellipsis|dots)(?:[^a-z]|$)|더\\s*보기/,
    share: /(?:^|[^a-z])(?:share)(?:[^a-z]|$)|공유/,
    like: /(?:^|[^a-z])(?:like|heart|wish|wishlist|favorite|favourite)(?:[^a-z]|$)|좋아요|찜/,
    cart: /(?:^|[^a-z])(?:cart|basket)(?:[^a-z]|$)|장바구니/,
    settings: /(?:^|[^a-z])(?:settings|setting|gear|cog)(?:[^a-z]|$)|설정/,
    delete: /(?:^|[^a-z])(?:delete|trash|remove)(?:[^a-z]|$)|삭제/,
    play: /(?:^|[^a-z])(?:play)(?:[^a-z]|$)|재생/,
    pause: /(?:^|[^a-z])(?:pause)(?:[^a-z]|$)|일시\\s*정지/,
    refresh: /(?:^|[^a-z])(?:refresh|reload)(?:[^a-z]|$)|새로\\s*고침/,
    home: /(?:^|[^a-z])(?:home)(?:[^a-z]|$)|홈/,
  };
  const GLYPH = /^[×✕✖✗╳⨯xX]$/;
  const words1 = (s) => String(s || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[-_.:/#]+/g, " ");
  // Each clue keeps its kind (one of SOURCES), shown next to the word so the agent can judge it.
  const clues = (el) => {
    const out = [];
    const take = (e) => {
      for (const [a, k] of [["class", "class"], ["id", "id"], ["title", "title"], ["data-icon", "data"], ["data-testid", "data"], ["data-name", "data"], ["name", "data"]]) {
        const v = e.getAttribute && e.getAttribute(a);
        if (v) out.push([k, v]);
      }
      const tag = e.localName;
      if (tag === "use") out.push(["svg", e.getAttribute("href") || e.getAttribute("xlink:href") || ""]);
      if (tag === "title" && e.closest && e.closest("svg")) out.push(["svg", e.textContent || ""]);
      if (tag === "img") {
        out.push(["image", (e.getAttribute("src") || "").split(/[?#]/)[0].split("/").pop() || ""]);
        out.push(["image", e.getAttribute("alt") || ""]);
      }
    };
    take(el);
    const all = el.querySelectorAll ? [...el.querySelectorAll("*")].slice(0, 40) : [];
    for (const e of all) take(e);
    // Icon fonts: a short ligature word in an <i>/<span> (Material "close").
    for (const e of all) {
      if ((e.localName === "i" || e.localName === "span") && !e.children.length) {
        const t = (e.textContent || "").trim();
        if (/^[a-z_]{3,20}$/.test(t)) out.push(["icon-font", t]);
      }
    }
    return out.map(([k, v]) => [k, words1(v)]).filter(([, v]) => v.trim());
  };
  // No clue (hashed class names): a small square control in the top right corner of a layer (a dialog, or a fixed
  // or absolute box) is most likely its close button. Weaker, so the word carries a "?".
  const corner = (el) => {
    if (text0(el)) return undefined;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8 || r.width > 72 || r.height > 72 || r.width / r.height > 2 || r.height / r.width > 2) return undefined;
    let a = el.parentElement;
    for (let i = 0; a && i < 10; i++, a = a.parentElement) {
      if (a === document.body || a === document.documentElement) return undefined;
      const st = getComputedStyle(a);
      const layer = a.localName === "dialog" || a.getAttribute("role") === "dialog" || a.getAttribute("role") === "alertdialog" || a.getAttribute("aria-modal") === "true" || st.position === "fixed" || st.position === "absolute";
      if (!layer) continue;
      const b = a.getBoundingClientRect();
      if (b.width < 200 || b.height < 120) continue;
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const near = cx >= b.right - Math.max(80, b.width * 0.2) && cx <= b.right + 40 && cy <= b.top + Math.max(80, b.height * 0.2) && cy >= b.top - 40;
      return near ? { layer: a, dist: Math.hypot(b.right - cx, cy - b.top) } : undefined;
    }
    return undefined;
  };
  const text0 = (el) => (el.textContent || "").trim().length > 0;
  // Per layer only the control nearest its corner (an icon row there has one close button, at the end).
  const best = new Map();
  const corners = els.map((el) => {
    const c = el && el.nodeType === 1 && el.getBoundingClientRect ? corner(el) : undefined;
    if (c && (!best.has(c.layer) || best.get(c.layer).dist > c.dist)) best.set(c.layer, c);
    return c;
  });
  return els.map((el, i) => {
    if (!el || el.nodeType !== 1) return null;
    const text = (el.textContent || "").trim();
    if (text.length > 30) return null;
    if (GLYPH.test(text)) return "close|glyph";
    const c = clues(el);
    for (const w of words) {
      const re = RULES[w];
      const hit = re && c.find(([, v]) => re.test(v));
      if (hit) return w + "|" + hit[0];
    }
    const k = corners[i];
    return k && best.get(k.layer) === k ? "close?|corner" : null;
  });
}`;

const GROUP = "wwt-snapshot-inf";

/** refId -> inferred word, for refs marked `icon` (the first {@link MAX_INFERRED} in document order). */
export async function computeInferred(cdp: CdpCall, worlds: WorldCache, refs: readonly RenderedRef[], docs: readonly LocatorDoc[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const byDoc = new Map<number, RenderedRef[]>();
  let n = 0;
  for (const r of refs) {
    if (!r.icon || n >= MAX_INFERRED) continue;
    n++;
    let list = byDoc.get(r.doc);
    if (!list) byDoc.set(r.doc, (list = []));
    list.push(r);
  }
  const docByIndex = new Map(docs.map((d) => [d.doc, d]));
  const allowed = new Set<string>([...INFERRED_WORDS, CORNER_CLOSE]);
  const sources = new Set<string>(INFER_SOURCES);
  await Promise.all(
    [...byDoc].map(async ([doc, list]) => {
      const d = docByIndex.get(doc);
      if (!d) return;
      const run = async (ctxId: number) => {
        const objs = await Promise.all(
          list.map((r) =>
            cdp("DOM.resolveNode", { backendNodeId: r.backendNodeId, executionContextId: ctxId, objectGroup: GROUP }, d.sessionId)
              .then((x: { object: { objectId?: string } }) => x.object.objectId)
              .catch(() => undefined),
          ),
        );
        try {
          const res = await cdp(
            "Runtime.callFunctionOn",
            {
              functionDeclaration: INFER_FN,
              executionContextId: ctxId,
              arguments: [{ value: [...INFERRED_WORDS] }, ...objs.map((objectId) => (objectId ? { objectId } : { value: null }))],
              returnByValue: true,
              silent: true,
            },
            d.sessionId,
          );
          const values = (res as { result?: { value?: unknown } }).result?.value;
          if (Array.isArray(values))
            values.forEach((v, i) => {
              if (typeof v !== "string") return;
              const [word, src] = v.split("|");
              if (word && allowed.has(word)) out.set(list[i]!.refId, src && sources.has(src) ? `${word} from ${src}` : word);
            });
        } finally {
          await cdp("Runtime.releaseObjectGroup", { objectGroup: GROUP }, d.sessionId).catch(() => undefined);
        }
      };
      try {
        await run(await worlds.get(cdp, d.sessionId, d.frameId));
      } catch {
        worlds.invalidate(d.sessionId, d.frameId);
        await run(await worlds.get(cdp, d.sessionId, d.frameId));
      }
    }),
  );
  return out;
}

/** The inference rules as a plain function (tests run them on a fake DOM). */
export const INFER_FUNCTION_SOURCE = INFER_FN;
