/**
 * Activity lines: an action-log entry as a short line a person reads,
 * e.g. `click button "Search"` → "Click the 'Search' button" (worded by the active language). Words are i18n keys `act.*`; the screen fills them in.
 *
 * A line says what was acted on — the role (button, link, field, list, checkbox, tab, menu …) and the
 * name. A target with no name keeps its role ("Click button").
 *
 * Nothing secret gets here: the action log already masks text typed into secret fields (`•••(n)`), tokens and long
 * numbers, and keeps only `host[:port]` of pages. On top of that, a line:
 * - says "typing a password" for a secret field, with no length;
 * - shows typed text (and a chosen option) only when it is short (≤ {@link ACTIVITY_TEXT_MAX} characters), has no
 *   masked part, fewer than 5 digits, no `@`, does not look like a token, and the field's name does not look like
 *   personal data (name, address, phone, e-mail, birth date, ID, account …) — see {@link shownText}; otherwise only
 *   the field is named;
 * - cuts a target name to {@link ACTIVITY_NAME_MAX} characters.
 *
 * @module
 */

/** An action-log entry (the fields an activity line reads). */
export interface ActivitySource {
  t: number;
  space?: number;
  site?: string;
  action: string;
  target?: string;
  text?: string;
  result: string;
}

/** One activity line. */
export interface ActivityLine {
  t: number;
  /** i18n key (`act.*`). */
  key: string;
  vars: Record<string, string>;
  /** `ok` lines read plainly; the others carry a mark (blocked, waiting for the person, …). */
  result: "ok" | "blocked" | "waiting" | "confirmed" | "denied" | "timeout";
}

/** Longest target name shown. */
export const ACTIVITY_NAME_MAX = 40;
/** Longest typed text (or chosen option) shown. */
export const ACTIVITY_TEXT_MAX = 20;

const cutTo = (s: string, max: number): string => {
  const cps = [...s];
  return cps.length > max ? cps.slice(0, max - 1).join("") + "…" : s;
};

/** `button "Register"` → `Register`; `textbox` → `` (role only). A name may itself hold quotes: first to last quote. */
export function targetName(target: string | undefined): string {
  if (!target) return "";
  const a = target.indexOf('"');
  const b = target.lastIndexOf('"');
  const name = (a >= 0 && b > a ? target.slice(a + 1, b) : "").replace(/\s+/g, " ").trim();
  return cutTo(name, ACTIVITY_NAME_MAX);
}

/** `button "Register"` → `button`; `frame of x.test` → `frame`; `` → ``. */
export function targetRole(target: string | undefined): string {
  if (!target) return "";
  const head = target.split('"')[0].trim().toLowerCase();
  return /^[a-z][a-z-]*$/.test(head.split(/\s+/)[0] ?? "") ? head.split(/\s+/)[0] : "";
}

/** What kind of thing a role is, for the wording. */
export type ActivityRoleKind = "button" | "link" | "field" | "list" | "checkbox" | "radio" | "tab" | "menu" | "option" | "frame" | "item";

const KINDS: Record<string, ActivityRoleKind> = {
  button: "button",
  clickable: "button",
  summary: "button",
  switch: "button",
  link: "link",
  textbox: "field",
  searchbox: "field",
  spinbutton: "field",
  input: "field",
  textarea: "field",
  combobox: "list",
  listbox: "list",
  select: "list",
  checkbox: "checkbox",
  menuitemcheckbox: "checkbox",
  radio: "radio",
  menuitemradio: "radio",
  tab: "tab",
  menuitem: "menu",
  option: "option",
  treeitem: "option",
  gridcell: "item",
  frame: "frame",
};

/** Role (`button`, `link`, `textbox` …, or a tag name) → kind; anything else is an `item`. */
export function roleKind(role: string): ActivityRoleKind {
  return KINDS[role.toLowerCase()] ?? "item";
}

/** Key suffix per kind (`act.click` + suffix). */
const CLICK_KEY: Record<ActivityRoleKind, string> = {
  button: "Button",
  link: "Link",
  field: "Field",
  list: "List",
  checkbox: "Checkbox",
  radio: "Radio",
  tab: "Tab",
  menu: "Menu",
  option: "Option",
  frame: "Frame",
  item: "",
};

/** Field names that hold personal data: what is typed there is never shown. */
const PERSONAL_FIELD = /(이름|성명|주소|전화|휴대|연락처|이메일|메일|생년|생일|주민|계좌|아이디|사용자|name|address|phone|mobile|\btel\b|e-?mail|birth|account|user|login|\bid\b)/i;

/**
 * Typed text (or a chosen option) as a line may show it, or `` when it must stay hidden (module comment). `field` is
 * the name of the field it went into.
 */
export function shownText(text: string | undefined, field = ""): string {
  if (!text) return "";
  if (/•••|#\(\d+ digits\)/.test(text)) return "";
  const t = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t || [...t].length > ACTIVITY_TEXT_MAX) return "";
  if ((t.match(/\d/g) ?? []).length >= 5) return "";
  if (t.includes("@")) return "";
  if (/^[A-Za-z0-9_\-+/=.]{12,}$/.test(t) && /\d/.test(t) && /[A-Za-z]/.test(t)) return "";
  if (field && PERSONAL_FIELD.test(field)) return "";
  return t;
}

const KEY_NAMES: Record<string, string> = {
  " ": "Space",
  Spacebar: "Space",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Escape: "Esc",
  Control: "Ctrl",
};

/** Key as people name it: `ArrowDown` → `↓`, `Control+a` → `Ctrl+A`, ` ` → `Space`. */
export function keyLabel(key: string | undefined): string {
  if (!key) return "";
  const parts = key === "+" ? ["+"] : key.split("+");
  return parts
    .map((p) => KEY_NAMES[p] ?? (p.length === 1 ? p.toUpperCase() : p))
    .join("+")
    .slice(0, 24);
}

/** `www.shop.example` → `shop.example`. */
const siteLabel = (site: string): string => site.replace(/^www\./i, "");

const RESULTS = new Set(["ok", "blocked", "waiting", "confirmed", "denied", "timeout"]);

/** See the module comment. */
export function activityLine(e: ActivitySource): ActivityLine {
  const name = targetName(e.target);
  const role = targetRole(e.target);
  const kind = roleKind(role);
  const site = siteLabel(e.site ?? "");
  const result = (RESULTS.has(e.result) ? e.result : "ok") as ActivityLine["result"];
  const line = (key: string, vars: Record<string, string> = {}): ActivityLine => ({ t: e.t, key, vars, result });
  const secret = typeof e.text === "string" && /^•••\(\d+\)$/.test(e.text);
  switch (e.action) {
    case "click": {
      if (kind === "frame") {
        const m = /^frame of (\S+)/.exec(e.target ?? "");
        return m ? line("act.clickFrame", { site: siteLabel(m[1]) }) : line("act.clickFrameBare");
      }
      const k = `act.click${CLICK_KEY[kind]}`;
      return name ? line(k, { name }) : line(`${k}Bare`);
    }
    case "type":
    case "fill": {
      if (secret) return name ? line("act.secretIn", { name }) : line("act.secret");
      const text = shownText(e.text, name);
      if (text) return name ? line("act.typeText", { name, text }) : line("act.typeTextBare", { text });
      return name ? line("act.type", { name }) : line("act.typeBare");
    }
    case "press": {
      const key = keyLabel(e.text);
      return name ? line("act.pressIn", { name, key }) : line("act.press", { key });
    }
    case "select": {
      const option = shownText(e.text);
      if (option) return name ? line("act.selectOption", { name, option }) : line("act.selectOptionBare", { option });
      return name ? line("act.select", { name }) : line("act.selectBare");
    }
    case "upload":
      return name ? line("act.uploadIn", { name }) : line("act.upload");
    case "submit":
      return line("act.submit");
    case "navigate":
      return site ? line("act.open", { site }) : line("act.openBare");
    case "open":
      return site ? line("act.openTab", { site }) : line("act.openTabBare");
    case "reload":
      return line("act.reload");
    case "history":
      return line(e.text === "back" ? "act.back" : e.text === "forward" ? "act.forward" : "act.history");
    case "scroll":
      return line(e.text === "up" ? "act.scrollUp" : e.text === "side" ? "act.scrollSide" : "act.scrollDown");
    case "request":
      return line("act.request");
    default:
      return line("act.other", { action: e.action });
  }
}

/** Every `act.*` key {@link activityLine} can answer (tests check each language has them). */
export const ACTIVITY_KEYS: readonly string[] = [
  "act.click",
  "act.clickBare",
  ...Object.values(CLICK_KEY)
    .filter(Boolean)
    .flatMap((k) => [`act.click${k}`, `act.click${k}Bare`]),
  "act.type",
  "act.typeBare",
  "act.typeText",
  "act.typeTextBare",
  "act.secret",
  "act.secretIn",
  "act.press",
  "act.pressIn",
  "act.select",
  "act.selectBare",
  "act.selectOption",
  "act.selectOptionBare",
  "act.upload",
  "act.uploadIn",
  "act.submit",
  "act.open",
  "act.openBare",
  "act.openTab",
  "act.openTabBare",
  "act.reload",
  "act.back",
  "act.forward",
  "act.history",
  "act.scrollDown",
  "act.scrollUp",
  "act.scrollSide",
  "act.request",
  "act.other",
];
