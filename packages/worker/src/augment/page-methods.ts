/**
 * Page compatibility layer: methods that embedding apps' guard scripts call but SDK 2.2.1
 * `Page` does not have. Semantics follow the
 * Playwright documentation. Everything is built from SDK public methods
 * (`evaluate`, `cdp`, `url`, `waitForLoadState`), so the SDK stays untouched.
 *
 * Selector support: CSS selectors and `xpath=` / `//…` expressions evaluated in the
 * main document. SDK-only selector forms (`@ref`, `loc=`) are rejected with a clear
 * error because their resolution lives inside the SDK.
 *
 * @module
 */

/** Minimal Page surface the layer relies on (satisfied by SDK `Page` and by test fakes). */
export interface PageLike {
  evaluate<T = unknown>(fn: (arg: any) => T | Promise<T>, arg?: unknown): Promise<T>;
  cdp(method: string, params?: Record<string, unknown>): Promise<any>;
  url(): Promise<string>;
  waitForLoadState(state?: "domcontentloaded" | "load" | "networkidle", options?: { timeout?: number }): Promise<unknown>;
}

/** Options shared by the selector readers. */
export interface SelectorOptions {
  /** How long to wait for the element to exist, ms. Default 3000 (SDK action default). */
  timeout?: number;
}

/** Options of `goBack` / `goForward`. */
export interface NavigateHistoryOptions {
  /** Max time for the navigation, ms. Default 15000 (SDK `goto` default). */
  timeout?: number;
  /** Load state to wait for. Default `load`. */
  waitUntil?: "domcontentloaded" | "load" | "networkidle";
}

import { STRUCTURE_METHODS } from "./structure.js";

const DEFAULT_SELECTOR_TIMEOUT_MS = 3000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 15000;

/** Error thrown when an element never showed up (Playwright `TimeoutError` shape). */
export class SelectorTimeoutError extends Error {
  /** Stable code. */
  readonly error_code = "BTWIN_SELECTOR_TIMEOUT";
  constructor(method: string, selector: string, timeoutMs: number) {
    super(`page.${method}: Timeout ${timeoutMs}ms exceeded.\nWaiting for selector ${JSON.stringify(selector)}`);
    this.name = "TimeoutError";
  }
}

function assertSelector(method: string, selector: unknown): string {
  if (typeof selector !== "string" || selector.length === 0) {
    throw new TypeError(`page.${method}(selector) expects a non-empty selector string.`);
  }
  if (/^\s*@\d+\s*$/.test(selector) || /^\s*loc=/.test(selector)) {
    throw new TypeError(
      `page.${method}: the selector ${JSON.stringify(selector)} uses an SDK-only form (@ref / loc=) that this method does not resolve. Use a CSS selector.`,
    );
  }
  return selector;
}

/**
 * Probe run in the page. Returns `{found:false}` or `{found:true, value}`;
 * never throws for a bad selector (returns `{error}`) so the caller can decide.
 * Self-contained: serialised by `page.evaluate`.
 */
// The package compiles without the DOM lib; the probe runs in the page.
declare const document: any;
declare const XPathResult: any;
const probe = (arg: { selector: string; op: string; name?: string }) => {
  const find = (selector: string): any => {
    const s = selector.trim();
    if (s.startsWith("xpath=") || s.startsWith("//") || s.startsWith("(//")) {
      const expression = s.startsWith("xpath=") ? s.slice(6) : s;
      const result = document.evaluate(expression, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
      return result.singleNodeValue;
    }
    return document.querySelector(s);
  };
  let element: any;
  try {
    element = find(arg.selector);
  } catch (error) {
    return { error: `Invalid selector: ${String((error as Error)?.message ?? error)}` };
  }
  if (!element) return { found: false };
  const el = element as any;
  const style = el.ownerDocument.defaultView!.getComputedStyle(el);
  switch (arg.op) {
    case "innerText":
      return { found: true, value: el.innerText ?? "" };
    case "textContent":
      return { found: true, value: el.textContent };
    case "getAttribute":
      return { found: true, value: el.getAttribute(arg.name as string) };
    case "inputValue": {
      const tag = el.tagName;
      if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
        return { error: "Node is not an <input>, <textarea> or <select> element" };
      }
      return { found: true, value: el.value };
    }
    case "isVisible": {
      const rect = el.getBoundingClientRect();
      const hidden = style.visibility === "hidden" || style.visibility === "collapse";
      return { found: true, value: rect.width > 0 && rect.height > 0 && !hidden };
    }
    case "isEnabled": {
      const formTags = ["BUTTON", "INPUT", "SELECT", "TEXTAREA", "OPTION", "OPTGROUP"];
      let disabled = false;
      if (formTags.includes(el.tagName) && el.hasAttribute("disabled")) disabled = true;
      if (!disabled && formTags.includes(el.tagName) && el.closest("fieldset[disabled]")) {
        const legend = el.closest("legend");
        const fieldset = el.closest("fieldset[disabled]");
        disabled = !(legend && fieldset && fieldset.querySelector("legend") === legend);
      }
      if (!disabled) {
        for (let node: any = el; node; node = node.parentElement) {
          if (node.getAttribute("aria-disabled") === "true") {
            disabled = true;
            break;
          }
        }
      }
      return { found: true, value: !disabled };
    }
    case "isChecked": {
      if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
        return { found: true, value: el.checked };
      }
      const role = el.getAttribute("role");
      if (role && ["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio", "treeitem"].includes(role)) {
        return { found: true, value: el.getAttribute("aria-checked") === "true" };
      }
      return { error: "Not a checkbox or radio button" };
    }
    default:
      return { error: `unknown op ${arg.op}` };
  }
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Reads one property of the first element matching `selector`.
 * `waitForElement=false` (isVisible) returns `undefined` when nothing matches.
 */
async function readElement(
  page: PageLike,
  method: string,
  selector: unknown,
  op: string,
  options: SelectorOptions | undefined,
  extra: { name?: string } = {},
  waitForElement = true,
): Promise<{ found: boolean; value?: unknown }> {
  const text = assertSelector(method, selector);
  const timeout = options?.timeout ?? DEFAULT_SELECTOR_TIMEOUT_MS;
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = (await page.evaluate(probe, { selector: text, op, ...extra })) as { found?: boolean; value?: unknown; error?: string };
    if (!result || typeof result !== "object") throw new Error(`page.${method}: the page returned no result (is the tab usable?)`);
    if (result.error) throw new Error(`page.${method}: ${result.error}`);
    if (result.found) return { found: true, value: result.value };
    if (!waitForElement) return { found: false };
    if (Date.now() >= deadline) throw new SelectorTimeoutError(method, text, timeout);
    await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
  }
}

/** Navigates one step through the history; resolves `null` at the edge (Playwright returns the Response). */
async function stepHistory(page: PageLike, method: string, delta: -1 | 1, options: NavigateHistoryOptions = {}): Promise<null> {
  const timeout = options.timeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
  const history = (await page.cdp("Page.getNavigationHistory")) as { currentIndex: number; entries: { id: number; url: string }[] };
  const target = history.entries[history.currentIndex + delta];
  if (!target) return null;
  const before = history.entries[history.currentIndex]?.url;
  await page.cdp("Page.navigateToHistoryEntry", { entryId: target.id });
  // The document is still "complete" until the commit; wait for the URL to move first.
  const deadline = Date.now() + timeout;
  while (target.url !== before) {
    if ((await page.url()) === target.url) break;
    if (Date.now() >= deadline) {
      const error = new Error(`page.${method}: Timeout ${timeout}ms exceeded.\nWaiting for navigation to ${target.url}`) as Error & { error_code?: string };
      error.name = "TimeoutError";
      error.error_code = "BTWIN_NAVIGATION_TIMEOUT";
      throw error;
    }
    await sleep(25);
  }
  await page.waitForLoadState(options.waitUntil ?? "load", { timeout: Math.max(1, deadline - Date.now()) });
  return null;
}

/** The method table added to the Page prototype. `this` is the Page. */
export const PAGE_COMPAT_METHODS = {
  goBack(this: PageLike, options?: NavigateHistoryOptions) {
    return stepHistory(this, "goBack", -1, options);
  },
  goForward(this: PageLike, options?: NavigateHistoryOptions) {
    return stepHistory(this, "goForward", 1, options);
  },
  async content(this: PageLike): Promise<string> {
    return this.evaluate(() => {
      const doctype = document.doctype;
      const head = doctype
        ? `<!DOCTYPE ${doctype.name}${doctype.publicId ? ` PUBLIC "${doctype.publicId}"` : ""}${!doctype.publicId && doctype.systemId ? " SYSTEM" : ""}${doctype.systemId ? ` "${doctype.systemId}"` : ""}>`
        : "";
      return head + document.documentElement.outerHTML;
    });
  },
  async innerText(this: PageLike, selector: string, options?: SelectorOptions): Promise<string> {
    return (await readElement(this, "innerText", selector, "innerText", options)).value as string;
  },
  async textContent(this: PageLike, selector: string, options?: SelectorOptions): Promise<string | null> {
    return (await readElement(this, "textContent", selector, "textContent", options)).value as string | null;
  },
  async getAttribute(this: PageLike, selector: string, name: string, options?: SelectorOptions): Promise<string | null> {
    if (typeof name !== "string" || name.length === 0) throw new TypeError("page.getAttribute(selector, name) expects a non-empty attribute name.");
    return (await readElement(this, "getAttribute", selector, "getAttribute", options, { name })).value as string | null;
  },
  async inputValue(this: PageLike, selector: string, options?: SelectorOptions): Promise<string> {
    return (await readElement(this, "inputValue", selector, "inputValue", options)).value as string;
  },
  /** Like Playwright: does not wait; a missing element is `false`. */
  async isVisible(this: PageLike, selector: string): Promise<boolean> {
    const result = await readElement(this, "isVisible", selector, "isVisible", undefined, {}, false);
    return result.found ? (result.value as boolean) : false;
  },
  async isEnabled(this: PageLike, selector: string, options?: SelectorOptions): Promise<boolean> {
    return (await readElement(this, "isEnabled", selector, "isEnabled", options)).value as boolean;
  },
  async isChecked(this: PageLike, selector: string, options?: SelectorOptions): Promise<boolean> {
    return (await readElement(this, "isChecked", selector, "isChecked", options)).value as boolean;
  },
  ...STRUCTURE_METHODS,
};

/** Names of the compat methods. */
export const PAGE_COMPAT_METHOD_NAMES = Object.keys(PAGE_COMPAT_METHODS) as (keyof typeof PAGE_COMPAT_METHODS)[];
