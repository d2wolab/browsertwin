// A tiny HTML parser + DOM subset, enough to run page probes over local fixtures in Node.
// Not a browser: no CSS, no layout; `hidden` / aria-hidden are the only visibility signals.
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "title", "textarea"]);

class Text {
  constructor(data, parent) { this.nodeType = 3; this.data = data; this.parentNode = parent; }
  get textContent() { return this.data; }
}

class Element {
  constructor(name, attrs, parent, doc) {
    this.nodeType = 1; this.localName = name; this.tagName = name.toUpperCase();
    this.attrs = attrs; this.parentNode = parent; this.childNodes = []; this.doc = doc;
  }
  get ownerDocument() { return this.doc; }
  get parentElement() { return this.parentNode instanceof Element ? this.parentNode : null; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  getAttribute(n) { return Object.hasOwn(this.attrs, n) ? this.attrs[n] : null; }
  hasAttribute(n) { return Object.hasOwn(this.attrs, n); }
  get id() { return this.attrs.id ?? ""; }
  get hidden() { return this.hasAttribute("hidden"); }
  get type() { return (this.attrs.type ?? (this.localName === "input" ? "text" : "")).toLowerCase(); }
  get value() { return this.localName === "textarea" ? this.textContent : this.attrs.value ?? ""; }
  get checked() { return this.hasAttribute("checked"); }
  get selected() { return this.hasAttribute("selected"); }
  get label() { return this.attrs.label ?? ""; }
  get text() { return this.textContent; }
  get options() { return this.localName === "select" ? this.descendants().filter((e) => e.localName === "option") : undefined; }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(""); }
  getRootNode() { return this.doc; }
  get nodeName() { return this.tagName; }
  get innerText() { return this.textContent; }
  get classList() { return (this.attrs.class ?? "").split(/\s+/).filter(Boolean); }
  /** Only `tag`, `#id` and `tag.cls.cls`. */
  matches(sel) {
    const m = /^([a-z0-9]*)((?:\.[\w-]+)*)(?:#([\w-]+))?$/i.exec(sel);
    if (!m) return false;
    const cls = m[2] ? m[2].slice(1).split(".") : [];
    return (!m[1] || this.localName === m[1].toLowerCase()) && cls.every((c) => this.classList.includes(c)) && (!m[3] || this.id === m[3]);
  }
  contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
  /** Hidden (hidden attribute on it or an ancestor) → 0×0, else 10×10. */
  getBoundingClientRect() {
    for (let n = this; n instanceof Element; n = n.parentNode) if (n.hidden) return { x: 0, y: 0, width: 0, height: 0 };
    return { x: 0, y: 0, width: 10, height: 10 };
  }
  descendants() {
    const out = [];
    const walk = (e) => { for (const c of e.children) { out.push(c); walk(c); } };
    walk(this);
    return out;
  }
}

class Document {
  constructor() { this.nodeType = 9; this.childNodes = []; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get documentElement() { return this.children[0]; }
  getElementById(id) { return this.documentElement.descendants().find((e) => e.id === id) ?? null; }
  /** `body *`, or a selector `matches()` understands. */
  querySelectorAll(sel) {
    const all = [this.documentElement, ...this.documentElement.descendants()];
    if (sel.trim() === "body *") return this.querySelector("body").descendants();
    return all.filter((e) => e.matches(sel.trim()));
  }
  querySelector(sel) {
    const m = /^([a-z0-9]*)(?:#([\w-]+))?$/i.exec(sel.trim());
    if (!m) throw new SyntaxError(`mini-dom: unsupported selector ${sel}`);
    const [, tag, id] = m;
    return [this.documentElement, ...this.documentElement.descendants()].find((e) => (!tag || e.localName === tag.toLowerCase()) && (!id || e.id === id)) ?? null;
  }
}

const decode = (s) => s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** Parses well-formed fixture HTML. */
export function parseHtml(html) {
  const doc = new Document();
  let cur = doc;
  let i = 0;
  while (i < html.length) {
    if (html.startsWith("<!--", i)) { i = html.indexOf("-->", i) + 3; continue; }
    if (html.startsWith("<!", i)) { i = html.indexOf(">", i) + 1; continue; }
    if (html.startsWith("</", i)) {
      const end = html.indexOf(">", i);
      const name = html.slice(i + 2, end).trim().toLowerCase();
      for (let n = cur; n instanceof Element; n = n.parentNode) if (n.localName === name) { cur = n.parentNode; break; }
      i = end + 1;
      continue;
    }
    if (html[i] === "<" && /[a-z]/i.test(html[i + 1] ?? "")) {
      const m = /^<([a-z0-9-]+)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>/i.exec(html.slice(i));
      const name = m[1].toLowerCase();
      const attrs = {};
      for (const a of m[2].matchAll(/([^\s=>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? "");
      const el = new Element(name, attrs, cur, doc);
      cur.childNodes.push(el);
      i += m[0].length;
      if (RAW.has(name)) {
        const end = html.toLowerCase().indexOf(`</${name}`, i);
        if (name === "textarea" || name === "title") el.childNodes.push(new Text(decode(html.slice(i, end)), el));
        i = html.indexOf(">", end) + 1;
      } else if (!VOID.has(name) && !m[0].endsWith("/>")) cur = el;
      continue;
    }
    const next = html.indexOf("<", i + 1);
    const end = next < 0 ? html.length : next;
    cur.childNodes.push(new Text(decode(html.slice(i, end)), cur));
    i = end;
  }
  return doc;
}

/** Globals a page-world expression expects, for running it against `doc` in a vm context. */
export function pageGlobals(doc) {
  return { document: doc, getComputedStyle: () => ({ display: "block", visibility: "visible" }) };
}
