/**
 * Per-site rules the user sets (trust features). The engine only enforces them; it never decides which
 * site is risky. Unknown sites follow `default`, which is `allow` unless the user changes it.
 *
 * Modes, from loosest to strictest:
 * - `allow`: as before.
 * - `confirm`: before an irreversible action (form submit, a click or Enter on an element whose text or role matches
 *   {@link DEFAULT_CONFIRM_WORDS} or the user's own list) the engine asks the user in the BrowserTwin Chrome window.
 * - `read-only`: observing and reading pass; click, fill, type, press, select, check, upload and form submit fail.
 * - `block`: the agent cannot open or act on the site.
 *
 * Keys: an origin (`https://shop.example:8443`) or a host (`example.com`, also matching every subdomain; `host:port`
 * matches that port only). An origin key beats a host key; a longer host beats a shorter one. There is no public
 * suffix list: `example.com` covers `a.example.com`, nothing else is guessed.
 *
 * File: `<data root>/rules.json` (owner-only). Only the daemon writes it, for the user (menu bar app, `btwin rules`).
 * Scripts and MCP tools have no API to change rules. A change that loosens anything waits for the user's approval in
 * the BrowserTwin Chrome window (an agent has a shell and could run `btwin rules` itself); tightening applies at once.
 *
 * @module
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** What a site allows. */
export type SiteMode = "allow" | "confirm" | "read-only" | "block";

/** All modes, loosest first. */
export const SITE_MODES: readonly SiteMode[] = ["allow", "confirm", "read-only", "block"];

/** Strictness rank (higher is stricter). */
export function strictness(mode: SiteMode): number {
  return SITE_MODES.indexOf(mode);
}

/**
 * Words that make a click or Enter "irreversible" on a `confirm` site (case-insensitive; Latin words match whole
 * words, Korean words match anywhere in the text). The user can replace the list (`btwin rules words …`).
 */
export const DEFAULT_CONFIRM_WORDS: readonly string[] = [
  "buy",
  "sell",
  "order",
  "pay",
  "transfer",
  "send",
  "delete",
  "submit",
  "매수",
  "매도",
  "주문",
  "결제",
  "송금",
  "이체",
  "전송",
  "삭제",
  "제출",
];

/** Contents of the rules file. */
export interface SiteRules {
  v: 1;
  /** Mode of sites without a rule. */
  default: SiteMode;
  /** Rule per origin or host. */
  sites: Record<string, SiteMode>;
  /** Words of irreversible actions on `confirm` sites. */
  confirmWords: string[];
  /**
   * Mask number patterns in typed text of the action log (resident registration numbers, card numbers that pass the
   * Luhn check, any run of 9 or more digits such as account or phone numbers). Default on; turning it off loosens.
   */
  maskNumbers: boolean;
  /**
   * Strict: requests of any kind (XHR, scripts, images, beacons …) to sites whose rule is `block` — including every
   * unlisted site when the default is `block` ("allowed sites only") — fail too. Default off: an allowed page still
   * loads what it needs from other hosts. For closed networks. Turning it off loosens.
   */
  strictSubrequests: boolean;
}

/** Rules when there is no file: nothing changes for existing users. */
export function defaultRules(): SiteRules {
  return { v: 1, default: "allow", sites: {}, confirmWords: [...DEFAULT_CONFIRM_WORDS], maskNumbers: true, strictSubrequests: false };
}

/** `true` for a valid mode name. */
export function isSiteMode(v: unknown): v is SiteMode {
  return typeof v === "string" && (SITE_MODES as readonly string[]).includes(v);
}

/**
 * Normalizes a site key typed by the user: `https://A.example/path` → `https://a.example`, `A.Example.` → `a.example`,
 * `*.example.com` → `example.com`. Returns `undefined` for something that is neither.
 */
export function normalizeSiteKey(input: string): string | undefined {
  const raw = input.trim();
  if (!raw) return undefined;
  if (raw.includes("://")) {
    try {
      const u = new URL(raw);
      if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
      return u.origin.toLowerCase();
    } catch {
      return undefined;
    }
  }
  const host = raw.replace(/^\*\./, "").replace(/\.$/, "").toLowerCase();
  if (!/^(\[[0-9a-f:.]+\]|[a-z0-9_-]+(\.[a-z0-9_-]+)*)(:\d{1,5})?$/.test(host)) return undefined;
  return host;
}

/** Parses rules from JSON text; throws with a short reason on anything invalid. */
export function parseRules(text: string): SiteRules {
  const data = JSON.parse(text) as Partial<SiteRules> | null;
  if (!data || typeof data !== "object") throw new Error("not an object");
  if (data.v !== 1) throw new Error("unknown version");
  const def = data.default ?? "allow";
  if (!isSiteMode(def)) throw new Error(`bad default ${String(def)}`);
  const sites: Record<string, SiteMode> = {};
  for (const [k, m] of Object.entries(data.sites ?? {})) {
    const key = normalizeSiteKey(k);
    if (!key) throw new Error(`bad site ${k}`);
    if (!isSiteMode(m)) throw new Error(`bad mode for ${k}`);
    sites[key] = m;
  }
  const words = data.confirmWords ?? [...DEFAULT_CONFIRM_WORDS];
  if (!Array.isArray(words) || words.some((w) => typeof w !== "string")) throw new Error("bad confirmWords");
  if (data.maskNumbers !== undefined && typeof data.maskNumbers !== "boolean") throw new Error("bad maskNumbers");
  if (data.strictSubrequests !== undefined && typeof data.strictSubrequests !== "boolean") throw new Error("bad strictSubrequests");
  return { v: 1, default: def, sites, confirmWords: cleanWords(words), maskNumbers: data.maskNumbers !== false, strictSubrequests: data.strictSubrequests === true };
}

/** Trims, lowercases and de-duplicates a word list. */
export function cleanWords(words: readonly string[]): string[] {
  return [...new Set(words.map((w) => w.trim().toLowerCase()).filter((w) => w.length > 0 && w.length <= 40))];
}

/** Stable JSON text of rules (sorted keys), as written to the file. */
export function serializeRules(rules: SiteRules): string {
  const sites: Record<string, SiteMode> = {};
  for (const k of Object.keys(rules.sites).sort()) sites[k] = rules.sites[k]!;
  return `${JSON.stringify({ v: 1, default: rules.default, sites, confirmWords: rules.confirmWords, maskNumbers: rules.maskNumbers !== false, strictSubrequests: rules.strictSubrequests === true }, null, 2)}\n`;
}

/** The scheme, host and port of an http(s) URL, or `undefined` (about:blank, data:, chrome:// …). */
export function siteOf(url: string | undefined): { origin: string; host: string; hostname: string } | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return { origin: u.origin.toLowerCase(), host: u.host.toLowerCase(), hostname: u.hostname.toLowerCase() };
  } catch {
    return undefined;
  }
}

/** The rule that applies to a URL and the key it came from (`undefined` key = the default). */
export function ruleFor(rules: SiteRules, url: string | undefined): { mode: SiteMode; key?: string; site?: string } {
  const s = siteOf(url);
  if (!s) return { mode: "allow" }; // not a web site (about:blank, data:, the extension's own pages)
  const byOrigin = rules.sites[s.origin];
  if (byOrigin) return { mode: byOrigin, key: s.origin, site: s.host };
  let best: { mode: SiteMode; key: string } | undefined;
  for (const [key, mode] of Object.entries(rules.sites)) {
    if (key.includes("://")) continue;
    const hasPort = /:\d+$/.test(key) && !key.endsWith("]");
    const subject = hasPort ? s.host : s.hostname;
    if (subject === key || subject.endsWith(`.${key}`)) {
      if (!best || key.length > best.key.length) best = { mode, key };
    }
  }
  return best ? { ...best, site: s.host } : { mode: rules.default, site: s.host };
}

/** Word matching of {@link SiteRules.confirmWords}: the first word found in `text`, or `undefined`. */
export function matchConfirmWord(words: readonly string[], text: string): string | undefined {
  const t = text.toLowerCase();
  for (const w of words) {
    if (/^[a-z0-9 ]+$/.test(w)) {
      const re = new RegExp(`(^|[^a-z0-9])${w.replace(/ /g, "\\s+")}([^a-z0-9]|$)`);
      if (re.test(t)) return w;
    } else if (t.includes(w)) {
      return w;
    }
  }
  return undefined;
}

/** What a change between two rule sets loosens (empty: nothing, it can apply at once). */
export function looseningOf(before: SiteRules, after: SiteRules): string[] {
  const out: string[] = [];
  if (strictness(after.default) < strictness(before.default)) out.push(`default: ${before.default} → ${after.default}`);
  for (const key of new Set([...Object.keys(before.sites), ...Object.keys(after.sites)])) {
    const was = ruleFor(before, urlOfKey(key)).mode;
    const now = ruleFor(after, urlOfKey(key)).mode;
    if (strictness(now) < strictness(was)) out.push(`${key}: ${was} → ${now}`);
  }
  const removed = before.confirmWords.filter((w) => !after.confirmWords.includes(w));
  if (removed.length) out.push(`confirm words removed: ${removed.join(", ")}`);
  if (before.maskNumbers !== false && after.maskNumbers === false) out.push("number masking in the action log: on → off");
  if (before.strictSubrequests === true && after.strictSubrequests !== true) out.push("strict (block requests of every kind): on → off");
  return out;
}

/** The stricter of two rule sets, key by key (used when the file changed outside BrowserTwin). */
export function stricterOf(a: SiteRules, b: SiteRules): SiteRules {
  const sites: Record<string, SiteMode> = { ...a.sites };
  for (const [k, m] of Object.entries(b.sites)) if (!sites[k] || strictness(m) > strictness(sites[k]!)) sites[k] = m;
  for (const k of Object.keys(sites)) {
    const ma = ruleFor(a, urlOfKey(k)).mode;
    const mb = ruleFor(b, urlOfKey(k)).mode;
    sites[k] = strictness(ma) >= strictness(mb) ? ma : mb;
  }
  return {
    v: 1,
    default: strictness(a.default) >= strictness(b.default) ? a.default : b.default,
    sites,
    confirmWords: cleanWords([...a.confirmWords, ...b.confirmWords]),
    maskNumbers: a.maskNumbers !== false || b.maskNumbers !== false,
    strictSubrequests: a.strictSubrequests === true || b.strictSubrequests === true,
  };
}

/** A URL a key applies to (for comparing rule sets). */
function urlOfKey(key: string): string {
  return key.includes("://") ? key : `https://${key}`;
}

/** SHA-256 of text. */
export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** State of the rules file at daemon start. */
export interface RulesLoad {
  rules: SiteRules;
  /** The file existed but could not be read: everything is `read-only` until the user fixes it. */
  invalid?: string;
  /** The file differs from what BrowserTwin last wrote (edited outside BrowserTwin). */
  changedOutside?: boolean;
  /** What the outside change loosened (held back: the stricter of both applies until the user approves). */
  heldBack?: string[];
  /** The file as found (outside change), applied in full after approval. */
  pending?: SiteRules;
}

/**
 * Rules file + the copy of what the daemon last wrote (`rules.json` and `rules.last.json`, owner-only).
 * The copy lets a start notice an outside edit; an agent that edits both while the daemon is stopped is not caught
 * (same OS user; documented limit).
 */
export class RulesFile {
  constructor(
    readonly file: string,
    private readonly lastFile: string = file.replace(/\.json$/, ".last.json"),
  ) {}

  /** Reads the rules at start. */
  load(): RulesLoad {
    if (!existsSync(this.file)) return { rules: defaultRules() };
    let text: string;
    let rules: SiteRules;
    try {
      text = readFileSync(this.file, "utf8");
      rules = parseRules(text);
    } catch (error) {
      const r = defaultRules();
      r.default = "read-only";
      return { rules: r, invalid: (error as Error).message };
    }
    let last: SiteRules | undefined;
    let lastText: string | undefined;
    try {
      lastText = readFileSync(this.lastFile, "utf8");
      last = parseRules(lastText);
    } catch {
      last = undefined;
    }
    if (!last) return { rules, changedOutside: false };
    if (hashText(serializeRules(last)) === hashText(serializeRules(rules))) return { rules };
    const heldBack = looseningOf(last, rules);
    if (!heldBack.length) return { rules, changedOutside: true };
    return { rules: stricterOf(last, rules), changedOutside: true, heldBack, pending: rules };
  }

  /** Writes rules (atomic, owner-only) and the copy. */
  save(rules: SiteRules): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const text = serializeRules(rules);
    for (const f of [this.file, this.lastFile]) {
      const tmp = `${f}.${process.pid}.tmp`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, f);
    }
  }
}
