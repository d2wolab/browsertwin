/**
 * Fixed read-only page probes that take arguments: the structured readers (`page.readTables` / `page.readPairs`,
 * probe kinds `tables` / `pairs`) and the MCP light read (`text`). The daemon runs them in its own isolated world of
 * the tab through its internal tab session (`pageProbe` IPC): page scripts cannot hook them, the SDK's snapshot refs
 * stay valid and nothing is stall-watched (the SDK's `page.cdp` activates the tab and drops every ref). A script
 * sends only the kind and plain JSON arguments, which {@link readProbeExpression} checks key by key; it never sends
 * code.
 *
 * @module
 */

// The package compiles without the DOM lib; the probe runs in the page.
declare const document: any;

/**
 * The probe. Self-contained (serialised by `page.evaluate`): no closures over module scope.
 */
export const structureProbe = (arg: {
  kind: "tables" | "pairs";
  selector?: string;
  maxTables: number;
  maxRows: number;
  maxPairs: number;
  maxChars: number;
}): any => {
  let secrets = 0;
  const norm = (s: unknown) => String(s ?? "").replace(/[\s ]+/g, " ").trim();
  const lower = (el: any) => String(el.localName ?? el.tagName ?? "").toLowerCase();
  const attr = (el: any, n: string) => (el.getAttribute ? el.getAttribute(n) : null);
  const role = (el: any) => norm(attr(el, "role")).split(" ")[0]!.toLowerCase();
  const kids = (el: any): any[] => [...(el.children ?? [])];
  const hidden = (el: any): boolean => {
    if (el.hidden || attr(el, "aria-hidden") === "true") return true;
    if (typeof el.checkVisibility === "function") return !el.checkVisibility();
    return false;
  };
  const SECRET_AUTOCOMPLETE = /password|one-time-code|cc-/;
  const isField = (el: any) => ["input", "select", "textarea"].includes(lower(el));
  // Same rule as the MCP light reads: type, autocomplete, name and id only, never the value.
  const isSecret = (el: any) =>
    lower(el) === "input" &&
    (String(el.type ?? attr(el, "type") ?? "").toLowerCase() === "password" ||
      SECRET_AUTOCOMPLETE.test(String(attr(el, "autocomplete") ?? "")) ||
      /pass|pwd|cvc|cvv|(^|[_-])(otp|pin)([_-]|$)/i.test(String(attr(el, "name") ?? "") + " " + String(el.id ?? "")));
  const fieldValue = (el: any): string => {
    const t = lower(el);
    if (t === "select") {
      const opts = [...(el.options ?? kids(el).filter((o: any) => lower(o) === "option"))];
      return opts.filter((o: any) => o.selected ?? o.hasAttribute?.("selected")).map((o: any) => norm(o.label || o.text || o.textContent)).join(", ");
    }
    if (t === "input") {
      const type = String(el.type ?? attr(el, "type") ?? "text").toLowerCase();
      if (type === "checkbox" || type === "radio") return (el.checked ?? el.hasAttribute?.("checked")) ? "checked" : "unchecked";
      if (type === "hidden") return "";
    }
    return norm(el.value ?? attr(el, "value") ?? el.textContent);
  };
  /** Visible text of an element, with the values of fields inside it in place (secret ones left out). */
  const text = (el: any): string => {
    if (isField(el)) {
      if (isSecret(el)) {
        secrets++;
        return "";
      }
      return fieldValue(el);
    }
    const parts: string[] = [];
    const walk = (n: any) => {
      if (n.nodeType === 3) {
        parts.push(n.data ?? n.textContent ?? "");
        return;
      }
      if (n.nodeType !== 1 || hidden(n)) return;
      const t = lower(n);
      if (t === "script" || t === "style" || t === "template") return;
      if (isField(n)) {
        if (isSecret(n)) secrets++;
        else if (String(n.type ?? attr(n, "type") ?? "").toLowerCase() !== "hidden") parts.push(" " + fieldValue(n) + " ");
        return;
      }
      if (t === "br") parts.push(" ");
      const kidsN = n.shadowRoot ? [...n.shadowRoot.childNodes] : [...(n.childNodes ?? [])];
      for (const c of kidsN) walk(c);
      if (/^(div|p|li|tr|dt|dd|h[1-6])$/.test(t)) parts.push(" ");
    };
    walk(el);
    return norm(parts.join(""));
  };
  /** Pre-order over elements: open shadow roots, same-origin iframe documents. Skips hidden subtrees. */
  const each = (root: any, fn: (el: any) => boolean | void) => {
    const visit = (el: any) => {
      if (hidden(el)) return;
      if (fn(el) === false) return;
      if (el.shadowRoot) for (const c of kids(el.shadowRoot)) visit(c);
      if (lower(el) === "iframe" || lower(el) === "frame") {
        let d: any;
        try {
          d = el.contentDocument;
        } catch {
          d = null;
        }
        if (d && d.documentElement) visit(d.documentElement);
        return;
      }
      for (const c of kids(el)) visit(c);
    };
    visit(root);
  };
  const byId = (el: any, id: string) => {
    const r = el.getRootNode ? el.getRootNode() : null;
    return (r && r.getElementById ? r.getElementById(id) : null) ?? (el.ownerDocument ?? document).getElementById(id);
  };
  const cssPath = (el: any): string => {
    const parts: string[] = [];
    for (let n = el; n && n.nodeType === 1 && parts.length < 6; n = n.parentElement) {
      const t = lower(n);
      if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) {
        parts.unshift(`#${n.id}`);
        break;
      }
      const p = n.parentElement;
      if (!p) {
        parts.unshift(t);
        break;
      }
      const same = kids(p).filter((c: any) => lower(c) === t);
      parts.unshift(same.length > 1 ? `${t}:nth-of-type(${same.indexOf(n) + 1})` : t);
    }
    return parts.join(" > ");
  };
  const labelText = (el: any): string | undefined => {
    const ids = norm(attr(el, "aria-labelledby"));
    if (ids) {
      const s = norm(ids.split(" ").map((id) => byId(el, id)).filter(Boolean).map((n: any) => text(n)).join(" "));
      if (s) return s;
    }
    const a = norm(attr(el, "aria-label"));
    return a || undefined;
  };

  let root: any = document.documentElement;
  const scope = arg.selector ? `"${arg.selector}"` : "the page";
  if (arg.selector) {
    try {
      root = document.querySelector(arg.selector);
    } catch (e) {
      return { error: `Invalid selector: ${String((e as Error)?.message ?? e)}` };
    }
    if (!root) return { missing: true };
  }
  const fit = (out: any, list: any[], trim: () => boolean) => {
    // Drop entries from the end until the JSON fits.
    while (JSON.stringify(out).length > arg.maxChars && list.length) {
      if (!trim()) list.pop();
      out.truncated = true;
    }
  };

  if (arg.kind === "tables") {
    const found: any[] = [];
    each(root, (el) => {
      const t = lower(el);
      const r = role(el);
      if (r === "presentation" || r === "none") return;
      if (t === "table" || r === "grid" || r === "table" || r === "treegrid") {
        found.push(el);
        return false; // nested tables are read as cell text of the outer one
      }
    });
    const tables: any[] = [];
    for (const el of found.slice(0, arg.maxTables)) {
      const native = lower(el) === "table" && !role(el);
      // rows: arrays of { header: boolean, text, span }
      const rows: { cells: { th: boolean; text: string; span: number }[]; head: boolean }[] = [];
      if (native) {
        const sections = kids(el).filter((c: any) => ["thead", "tbody", "tfoot", "tr"].includes(lower(c)));
        for (const s of sections) {
          const trs = lower(s) === "tr" ? [s] : kids(s).filter((c: any) => lower(c) === "tr");
          for (const tr of trs) {
            if (hidden(tr)) continue;
            const cells = kids(tr).filter((c: any) => (lower(c) === "td" || lower(c) === "th") && !hidden(c));
            rows.push({ head: lower(s) === "thead", cells: cells.map((c: any) => ({ th: lower(c) === "th", text: text(c), span: Math.max(1, Math.min(50, Number(attr(c, "colspan")) || 1)) })) });
          }
        }
      } else {
        each(el, (n) => {
          if (n === el) return;
          const r = role(n);
          if (r === "grid" || r === "table" || r === "treegrid") return false;
          if (r === "row") {
            const cells: any[] = [];
            each(n, (c) => {
              if (c === n) return;
              const cr = role(c);
              if (["columnheader", "rowheader", "cell", "gridcell"].includes(cr)) {
                cells.push({ th: cr === "columnheader", text: text(c), span: Math.max(1, Math.min(50, Number(attr(c, "aria-colspan")) || 1)) });
                return false;
              }
              if (cr === "row") return false;
            });
            rows.push({ head: false, cells });
            return false;
          }
        });
      }
      const expand = (cells: { text: string; span: number }[]) => cells.flatMap((c) => [c.text, ...Array(c.span - 1).fill("")]);
      let headRows = rows.filter((r) => r.head);
      let body = rows.filter((r) => !r.head);
      if (!headRows.length && body.length && body[0]!.cells.length && body[0]!.cells.every((c) => c.th)) {
        headRows = [body[0]!];
        body = body.slice(1);
      }
      const width = Math.max(0, ...rows.map((r) => expand(r.cells).length));
      const headerTexts = headRows.length ? expand(headRows[headRows.length - 1]!.cells) : [];
      const seen = new Map<string, number>();
      const headers: string[] = [];
      for (let i = 0; i < width; i++) {
        let h = headerTexts[i] || `col${i + 1}`;
        const n = (seen.get(h) ?? 0) + 1;
        seen.set(h, n);
        if (n > 1) h = `${h} (${n})`;
        headers.push(h);
      }
      const objs = body.map((r) => {
        const vals = expand(r.cells);
        const o: Record<string, string> = {};
        vals.forEach((v, i) => (o[headers[i]!] = v));
        return o;
      });
      const caption = native ? kids(el).find((c: any) => lower(c) === "caption") : undefined;
      const t: any = { selector: cssPath(el), kind: native ? "table" : role(el) || "table" };
      const cap = (caption && text(caption)) || labelText(el);
      if (cap) t.caption = cap;
      t.headers = headers;
      if (!headerTexts.length) t.noHeader = true;
      t.rows = objs.slice(0, arg.maxRows);
      t.totalRows = objs.length;
      if (objs.length > arg.maxRows) t.truncated = true;
      tables.push(t);
    }
    const out: any = { tables, total: found.length };
    if (found.length > arg.maxTables) out.truncated = true;
    if (secrets) out.secretsOmitted = secrets;
    if (!found.length) out.note = `No <table> and no role=grid/table/treegrid in ${scope}. Nothing is inferred from layout; read the text or use page.evaluate with selectors.`;
    if (secrets) out.note = [out.note, `${secrets} secret field value(s) (password, card, one-time code) were left out.`].filter(Boolean).join(" ");
    fit(out, tables, () => {
      const last = tables[tables.length - 1];
      if (!last || last.rows.length <= 1) return false;
      last.rows.pop();
      last.truncated = true;
      return true;
    });
    return out;
  }

  // pairs
  const pairs: any[] = [];
  const keys = new Set<string>();
  const used = new Set<any>();
  const add = (label: string, value: string, source: string, field?: any) => {
    label = norm(label).replace(/\s*:$/, "");
    if (!label) return;
    const p: any = { label, value: norm(value), source };
    if (field && isSecret(field)) {
      p.value = "";
      p.secret = true;
      secrets++;
    }
    const k = `${p.label}\u0000${p.value}`;
    if (keys.has(k)) return;
    keys.add(k);
    pairs.push(p);
  };
  each(root, (el) => {
    const t = lower(el);
    if (t === "dl") {
      const items = kids(el).flatMap((c: any) => (lower(c) === "div" ? kids(c) : [c])).filter((c: any) => !hidden(c));
      let label: string | undefined;
      let values: string[] = [];
      const flush = () => {
        if (label !== undefined) add(label, values.join("; "), "dl");
        values = [];
      };
      for (const c of items) {
        if (lower(c) === "dt") {
          if (values.length || label === undefined) {
            flush();
            label = text(c);
          } else {
            label = norm(`${label} ${text(c)}`); // several dt share the dd that follows
          }
        } else if (lower(c) === "dd") values.push(text(c));
      }
      flush();
    } else if (t === "label") {
      const forId = attr(el, "for");
      const field = forId ? byId(el, forId) : kids(el).length ? (() => {
        let f: any;
        each(el, (n) => {
          if (n !== el && !f && isField(n)) f = n;
        });
        return f;
      })() : undefined;
      if (field && isField(field) && !hidden(field)) {
        used.add(field);
        const own = forId ? text(el) : (() => {
          // A wrapping label's own words, without the field's value.
          const parts: string[] = [];
          const walk = (n: any) => {
            if (n.nodeType === 3) parts.push(n.data ?? n.textContent ?? "");
            else if (n.nodeType === 1 && n !== field && !isField(n) && !hidden(n)) for (const c of n.childNodes ?? []) walk(c);
          };
          walk(el);
          return norm(parts.join(" "));
        })();
        add(own, isSecret(field) ? "" : fieldValue(field), forId ? "label-for" : "label-wrap", field);
      }
    } else if (t === "tr") {
      const cells = kids(el).filter((c: any) => (lower(c) === "td" || lower(c) === "th") && !hidden(c));
      const alternating = cells.length >= 2 && cells.length % 2 === 0 && cells.every((c: any, i: number) => lower(c) === (i % 2 === 0 ? "th" : "td"));
      if (alternating) for (let i = 0; i < cells.length; i += 2) add(text(cells[i]), text(cells[i + 1]), "th-td");
    }
    if (attr(el, "aria-labelledby") && !used.has(el) && t !== "label") {
      const lt = labelText(el);
      if (lt) add(lt, text(el), "aria-labelledby", isField(el) ? el : undefined);
      used.add(el);
    } else if (isField(el) && !used.has(el) && norm(attr(el, "aria-label"))) {
      add(norm(attr(el, "aria-label")), isSecret(el) ? "" : fieldValue(el), "aria-label", el);
    }
  });
  const out: any = { pairs: pairs.slice(0, arg.maxPairs), total: pairs.length };
  if (pairs.length > arg.maxPairs) out.truncated = true;
  if (secrets) out.secretsOmitted = secrets;
  if (!pairs.length) out.note = `No label–value structure (<dl>, <label for>, aria-labelledby, th+td rows) in ${scope}. Nothing is paired from layout; read the text or use page.evaluate with selectors.`;
  if (secrets) out.note = [out.note, `${secrets} secret field value(s) (password, card, one-time code) were left out.`].filter(Boolean).join(" ");
  fit(out, out.pairs, () => false);
  return out;
};

/**
 * Form values are not in `innerText` (a read-only input holding an amount reads as a blank
 * cell), so light reads walk the tree and put field values in place. A secret field
 * (password, one-time code, card data) never gives its value: this check looks only at the
 * field's type, autocomplete, name and id, never at its value.
 */
export const SECRET_FIELD_FN = `(f) =>
      f.type === "password" ||
      /password|one-time-code|cc-/.test(String(f.getAttribute?.("autocomplete") ?? "")) ||
      /pass|pwd|cvc|cvv|(^|[_-])(otp|pin)([_-]|$)/i.test(String(f.getAttribute?.("name") ?? "") + " " + String(f.id ?? ""))`;

/** Characters kept per list item. */
export const LIST_ITEM_CHARS = 300;

/**
 * The light read itself (JS source of a function of `{ format, selector, maxChars, limit, itemChars }`). It runs in
 * an isolated world (the daemon's `text` read probe): page scripts there cannot replace `String.prototype.replace`,
 * `Array.prototype.join`, `innerText` or `checked` getters and so forge what the agent reads. Every page string in
 * the result is escaped: no control characters (ANSI, NUL, C1, U+2028), and the summary quotes as JSON strings.
 */
export const LIGHT_READ_FN = `({ format, selector, maxChars, limit, itemChars }) => {
    const secret = ${SECRET_FIELD_FN};
    const esc = (s) => String(s ?? "").replace(/[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u2028\\u2029]/g, (c) => "\\\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    const NO_TEXT = /^(checkbox|radio|button|submit|reset|image|file|hidden|range|color)$/;
    const fieldText = (f) => {
      if (secret(f)) return "";
      if (f.localName === "select") return [...f.selectedOptions].map((o) => o.label || o.text).join(", ");
      if (f.localName === "textarea") return f.value;
      if (f.localName === "input" && !NO_TEXT.test(f.type)) return f.value;
      return "";
    };
    const shown = (e) => (e.checkVisibility ? e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : e.getClientRects().length > 0);
    const FIELDS = "input,select,textarea";
    const hasValues = (node) =>
      typeof node.querySelectorAll === "function" &&
      [...(node.matches?.(FIELDS) ? [node] : []), ...node.querySelectorAll(FIELDS)].some((f) => fieldText(f) && shown(f));
    const BLOCK = /^(block|flex|grid|list-item|flow-root|table|table-row|table-caption|table-row-group|table-header-group|table-footer-group)$/;
    const walk = (n, out) => {
      if (n.nodeType === 3) return void out.push(n.data);
      if (n.nodeType !== 1 || /^(script|style|template|noscript)$/.test(n.localName) || !shown(n)) return;
      if (n.localName === "br") return void out.push("\\n");
      const display = getComputedStyle(n).display;
      if (display === "table-cell" && n.previousElementSibling) out.push("\\t");
      const block = BLOCK.test(display);
      if (block) out.push("\\n");
      if (n.matches(FIELDS)) out.push(" " + fieldText(n) + " ");
      else for (const c of n.childNodes) walk(c, out);
      if (block) out.push("\\n");
    };
    const raw = (node) => {
      if (!hasValues(node)) return String(node.innerText ?? node.textContent ?? "");
      const out = [];
      walk(node, out);
      return out.join("");
    };
    const lines = (node) =>
      raw(node)
        .split("\\n")
        .map((l) =>
          esc(
            l
              .replace(/\\t/g, " | ")
              .replace(/[\\s\\u00a0]+/g, " ")
              .replace(/( \\|)+ ?$|^ ?(\\| ?)+/g, "")
              .replace(/\\|( \\|)+/g, "|")
              .trim(),
          ),
        )
        .filter((l) => l && l !== "|");
    if (format === "summary") {
      const vis = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden" && Number(getComputedStyle(e).opacity) > 0;
      const one = (s) => String(s ?? "").replace(/[\\s\\u00a0]+/g, " ").trim();
      const q = (s) => JSON.stringify(one(s).slice(0, 80)).replace(/[\\u007f-\\u009f\\u2028\\u2029]/g, (c) => "\\\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
      const sel = (e) => {
        if (e.id && document.querySelectorAll("#" + CSS.escape(e.id)).length === 1) return "#" + CSS.escape(e.id);
        const n = e.getAttribute("name");
        if (n && document.querySelectorAll(e.localName + '[name="' + CSS.escape(n) + '"]').length === 1) return e.localName + '[name="' + CSS.escape(n) + '"]';
        return "";
      };
      const labelText = (l) => {
        if (!l) return "";
        const c = l.cloneNode(true);
        c.querySelectorAll("input,select,textarea,button").forEach((x) => x.remove());
        return c.textContent;
      };
      const rowHead = (e) => {
        const th = e.closest("td")?.previousElementSibling;
        return th?.localName === "th" ? th.textContent : "";
      };
      const label = (e) => one(e.getAttribute("aria-label") || labelText(e.labels?.[0]) || rowHead(e) || e.placeholder || e.getAttribute("name") || "");
      const out = ["title: " + q(document.title)];
      const heads = [...document.querySelectorAll("h1,h2,h3")].filter(vis).slice(0, 15);
      if (heads.length) out.push("headings:", ...heads.map((h) => "- " + h.localName + " " + q(h.innerText)));
      const fields = [...document.querySelectorAll("input:not([type=hidden]),select,textarea,[contenteditable=true],[role=combobox],[role=textbox]")].filter(vis).slice(0, 40);
      if (fields.length) {
        out.push("fields:");
        for (const f of fields) {
          const kind = f.localName === "select" ? (f.multiple ? "listbox" : "combobox") : f.localName === "input" ? (f.type || "text") : f.getAttribute("role") || f.localName;
          let line = "- " + esc(kind) + " " + q(label(f)) + (sel(f) ? " " + esc(sel(f)) : "");
          if (f.localName === "select") {
            const all = [...f.options];
            line += " options " + all.slice(0, 30).map((o) => q(o.label || o.text) + (o.selected ? " (selected)" : "")).join(", ") + (all.length > 30 ? ", … +" + (all.length - 30) + " more" : "");
          } else if (f.type === "checkbox" || f.type === "radio") line += f.checked ? " checked" : " unchecked";
          else if (secret(f)) line += f.value ? " (value hidden)" : "";
          else if ("value" in f && f.value) line += " value=" + q(f.value);
          if (f.disabled || f.getAttribute("aria-disabled") === "true") line += " disabled";
          out.push(line);
        }
      }
      const buttons = [...document.querySelectorAll("button,[role=button],input[type=submit],input[type=button]")].filter(vis).map((b) => one(b.innerText || b.value || b.getAttribute("aria-label"))).filter(Boolean).slice(0, 25);
      if (buttons.length) out.push("buttons: " + buttons.map(q).join(", "));
      const links = [...document.querySelectorAll("a[href]")].filter(vis);
      if (links.length) out.push("links (" + Math.min(links.length, 30) + " of " + links.length + "):", ...links.slice(0, 30).map((a) => "- " + q(a.innerText || a.getAttribute("aria-label") || a.title) + " -> " + esc(String(a.getAttribute("href")).replace(/\\s/g, (c) => encodeURIComponent(c)))));
      const body = lines(document.querySelector("main") || document.body).join("\\n");
      out.push("text (" + Math.min(body.length, maxChars) + " of " + body.length + " characters" + (document.querySelector("main") ? ", <main>" : "") + "):", body.slice(0, maxChars));
      return { summary: out.join("\\n") };
    }
    if (format === "list") {
      const nodes = [...document.querySelectorAll(selector)];
      return { total: nodes.length, items: nodes.slice(0, limit).map((n) => lines(n).join(" | ").slice(0, itemChars)) };
    }
    const root = selector ? document.querySelector(selector) : document.body;
    if (!root) return { missing: true };
    const text = lines(root).join("\\n");
    return { length: text.length, text: text.slice(0, maxChars) };
  }`;



// ---------------------------------------------------------------------------------------------------------------
// `ref` probe: the small read-only lookups the worker uses to explain a failed ref (stale ref, role locator that
// matched nothing, snapshot of a page still drawing, a check box's state after a fallback). They run through the
// daemon's tab session like the other read probes, never through the SDK's `page.cdp`, which drops every snapshot ref
// (a hint for one stale ref made the other, still valid, refs stale too).
// ---------------------------------------------------------------------------------------------------------------

/** Selectors per snapshot role (ARIA role or the snapshot's own name for it). */
export const ROLE_SELECTORS: Record<string, string> = {
  button: 'button, input[type=button], input[type=submit], input[type=reset], [role=button]',
  link: "a[href], [role=link]",
  anchor: "a, [role=link]",
  textbox: 'input:not([type]), input[type=text], input[type=search], input[type=email], input[type=tel], input[type=url], input[type=number], input[type=password], textarea, [role=textbox], [role=searchbox]',
  searchbox: "input[type=search], [role=searchbox]",
  checkbox: "input[type=checkbox], [role=checkbox]",
  radio: "input[type=radio], [role=radio]",
  combobox: "select, [role=combobox]",
  heading: "h1, h2, h3, h4, h5, h6, [role=heading]",
  tab: "[role=tab]",
  menuitem: "[role=menuitem]",
  option: "option, [role=option]",
  image: "img, [role=img]",
  img: "img, [role=img]",
};

/**
 * `clickable` (an element Chrome reports as clickable without a role) has no selector of its own, so any
 * visible element whose text is the name is a candidate. A chain of nested elements with that same text (a `div`
 * around a `span`) is one candidate and counts as its outermost element: a click there reaches the inner ones too.
 */
export const CLICKABLE = "clickable";

export const findRoleExpression = (role: string, name: string) => `(() => {
  const clickable = ${JSON.stringify(role === CLICKABLE)};
  const sel = ${JSON.stringify(role === CLICKABLE ? "body *" : (ROLE_SELECTORS[role] ?? `[role="${role.replace(/"/g, "")}"]`))};
  const name = ${JSON.stringify(name)};
  const ws = (s) => String(s ?? "").replace(/\\s+/g, " ").trim();
  const css = (s) => /^[A-Za-z_][\\w-]*$/.test(s);
  const one = (s) => { try { return document.querySelectorAll(s).length === 1; } catch { return false; } };
  const visible = (e) => { const st = getComputedStyle(e), r = e.getBoundingClientRect(); return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0; };
  const said = (e) => ws(e.getAttribute("aria-label") || e.getAttribute("alt") || e.getAttribute("title") || (e.labels && e.labels[0] && e.labels[0].innerText) || e.value || e.innerText || e.textContent);
  const path = (e) => {
    if (e.id && css(e.id) && one("#" + e.id)) return "#" + e.id;
    const parts = [];
    for (let n = e; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
      if (n !== e && n.id && css(n.id) && one("#" + n.id)) { parts.unshift("#" + n.id); break; }
      let p = n.nodeName.toLowerCase();
      const cls = Array.from(n.classList).filter(css).slice(0, 2);
      if (cls.length) p += "." + cls.join(".");
      const par = n.parentElement;
      if (par && Array.from(par.children).filter((c) => c !== n && c.matches(p)).length) p += ":nth-of-type(" + (Array.from(par.children).filter((c) => c.nodeName === n.nodeName).indexOf(n) + 1) + ")";
      parts.unshift(p);
      if (one(parts.join(" > "))) return parts.join(" > ");
    }
    const s = parts.join(" > ");
    return one(s) ? s : null;
  };
  let hits = Array.from(document.querySelectorAll(sel)).filter((e) => (!clickable || ws(e.textContent).includes(name)) && visible(e) && said(e) === name);
  if (clickable) hits = hits.filter((e) => !hits.some((o) => o !== e && o.contains(e)));
  return { count: hits.length, selector: hits.length === 1 ? path(hits[0]) : null };
})()`;


/** Isolated-world search for elements that show a role locator's name without that role (read-only). */
export const noRoleExpression = (role: string, name: string, substring: boolean) => `(() => {
  const role = ${JSON.stringify(role)}, name = ${JSON.stringify(name)}, sub = ${substring};
  const ws = (s) => (s || "").replace(/\\s+/g, " ").trim();
  const css = (s) => /^[A-Za-z_][\\w-]*$/.test(s);
  const one = (s) => { try { return document.querySelectorAll(s).length === 1; } catch { return false; } };
  const said = (e) => ws(e.getAttribute("aria-label") || e.getAttribute("title") || e.innerText || e.value || "");
  const fits = (t) => (sub ? t.includes(name) : t === name) && t.length <= name.length + 8;
  const out = [];
  let n = 0;
  for (const e of document.querySelectorAll("body *")) {
    if (out.length >= 3 || ++n > 6000) break;
    const t = said(e);
    if (!t || !fits(t)) continue;
    if (Array.from(e.children).some((c) => fits(said(c)))) continue;
    const r = e.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || getComputedStyle(e).visibility === "hidden") continue;
    let sel = e.id && css(e.id) && one("#" + e.id) ? "#" + e.id : null;
    const cls = Array.from(e.classList).filter(css);
    if (!sel) for (const c of cls) if (one("." + c)) { sel = "." + c; break; }
    out.push({
      tag: "<" + e.nodeName.toLowerCase() + (e.id ? ' id="' + e.id.slice(0, 40) + '"' : "") + (cls.length && !e.id ? ' class="' + cls.slice(0, 2).join(" ") + '"' : "") + ">",
      role: e.getAttribute("role") || "",
      sel,
      text: t.slice(0, 40),
    });
  }
  return out;
})()`;


/** Page state read while a snapshot looks empty (text length, protocol, readyState). */
/**
 * Page readiness for the empty-snapshot / empty-read waits: visible text length, protocol, `readyState`, and
 * `loading`: the page's only text is a short loading line ("Please wait a moment" in Korean, "Loading…"), i.e. it is still drawing.
 */
export const PAGE_READY_EXPRESSION =
  "(() => { const t = document.body ? document.body.innerText.trim() : ''; return { text: t.length, url: location.protocol, ready: document.readyState, loading: t.length > 0 && t.length <= 80 && /(로딩|불러오|잠시만|기다려|진행\\s*중|loading|please wait|読み込み|加载)/i.test(t) }; })()";

/** Arguments of one `ref` probe. */
export type RefProbeArgs =
  | { op: "find"; role: string; name: string }
  | { op: "noRole"; role: string; name: string; substring: boolean }
  | { op: "ready" }
  | { op: "checked"; selector: string };

/** The expression of a `ref` probe (arguments inserted as JSON data), or an error string. */
export function refProbeExpression(args: unknown): string | { error: string } {
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "ref probe arguments must be an object" };
  const a = args as Record<string, unknown>;
  const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
  if (a.op === "ready") return PAGE_READY_EXPRESSION;
  if (a.op === "find") return text(a.role, 40) && /^[A-Za-z0-9_-]+$/.test(a.role) && text(a.name, 400) ? findRoleExpression(a.role, a.name) : { error: "bad ref find arguments" };
  if (a.op === "noRole") return text(a.role, 40) && /^[A-Za-z0-9_-]+$/.test(a.role) && text(a.name, 400) && typeof a.substring === "boolean" ? noRoleExpression(a.role, a.name, a.substring) : { error: "bad ref noRole arguments" };
  if (a.op === "checked") return text(a.selector, 500) ? `(() => { const e = document.querySelector(${JSON.stringify(a.selector)}); return e ? !!e.checked : null; })()` : { error: "bad ref checked arguments" };
  return { error: "unknown ref probe" };
}

/** Most characters of the JSON arguments of one read probe. */
export const READ_PROBE_ARGS_MAX = 2000;

const int = (v: unknown, max: number) => Number.isInteger(v) && (v as number) > 0 && (v as number) <= max;
const sel = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.length > 0 && v.length <= 500);

/**
 * The expression the daemon evaluates for a read probe, or an error string. Only known keys with the expected types
 * pass; the arguments are inserted as JSON (data, never code).
 */
export function readProbeExpression(kind: string, args: unknown): string | { error: string } {
  if (kind === "ref") return refProbeExpression(args);
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "read probe arguments must be an object" };
  const a = args as Record<string, unknown>;
  let clean: Record<string, unknown>;
  let source: string;
  if (kind === "tables" || kind === "pairs") {
    if (a.kind !== kind || !sel(a.selector) || !int(a.maxTables, 1000) || !int(a.maxRows, 100000) || !int(a.maxPairs, 100000) || !int(a.maxChars, 200000)) return { error: `bad ${kind} probe arguments` };
    clean = { kind, ...(typeof a.selector === "string" ? { selector: a.selector } : {}), maxTables: a.maxTables, maxRows: a.maxRows, maxPairs: a.maxPairs, maxChars: a.maxChars };
    source = structureProbe.toString();
  } else if (kind === "text") {
    if (!(a.format === "summary" || a.format === "text" || a.format === "list") || !sel(a.selector) || !int(a.maxChars, 200000) || !int(a.limit, 500) || !int(a.itemChars, 2000)) return { error: "bad text probe arguments" };
    clean = { format: a.format, selector: typeof a.selector === "string" ? a.selector : null, maxChars: a.maxChars, limit: a.limit, itemChars: a.itemChars };
    source = LIGHT_READ_FN;
  } else return { error: `not a read probe: ${JSON.stringify(String(kind).slice(0, 40))}` };
  const json = JSON.stringify(clean);
  if (json.length > READ_PROBE_ARGS_MAX) return { error: "read probe arguments too long" };
  return `(${source})(${json})`;
}
