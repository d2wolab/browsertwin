/**
 * `btwin setup`: the sign-in helper in the terminal.
 * Same steps as the menu bar's sign-in helper: name (skipped when there is one) → "Sign in to Chrome with
 * Google" (optional, skipped unless the person says yes) → sites (the person's own sites added before, with
 * their dates, or addresses they type; no list of named sites is offered) → the pages open as tabs of one
 * window the person controls → the person signs in there if they want and presses Enter → the person says
 * which sites they signed in to (Enter = none). That mark is only their word and is shown as "marked":
 * nothing is checked in the browser, no cookies, passwords or tokens are read, kept, typed or moved.
 * `--list` only prints the person's sites, `--forget` removes some from the list. `--chrome-account` runs the
 * older Chrome account sign-in check instead.
 *
 * @module
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CLI_EXIT } from "@wwt/protocol/ipc";
import { matchUiLang, uiText } from "@wwt/protocol/i18n";
import { dataRoot } from "@wwt/protocol/paths";
import type { PlatformInfo } from "@wwt/protocol/paths";

/** One daemon command call: exit code and what it wrote. */
export interface CallResult {
  code: number;
  out: string;
  err: string;
}

/** What {@link runLoginSetup} needs from the CLI. */
export interface LoginSetupIo {
  stdout(text: string): void;
  stderr(text: string): void;
  stdinIsTTY: boolean;
  platform: PlatformInfo;
  /** Asks one line on the terminal (only called when stdin is a terminal). */
  ask(question: string): Promise<string>;
  /** Runs a daemon command (`login.sites`, `login.open`, `login.done`). */
  call(name: string, args: Record<string, unknown>): Promise<CallResult>;
}

/** Parsed `setup` options of the sign-in helper. */
export interface LoginSetupArgs {
  profile?: string;
  sites?: string[];
  /** Also open the Chrome profile's Google account sign-in (`--google-account`). */
  account: boolean;
  wait: boolean;
  lang?: string;
  /** Only print the person's sites and their dates (`--list`). */
  list?: boolean;
  /** Remove these sites from the list (`--forget`; the browser is not touched). */
  forget?: string[];
}

/** `true` when `setup` should run the older Chrome account flow in the daemon. */
export function wantsChromeAccountFlow(argv: readonly string[]): boolean {
  return argv.some((a) => a === "--chrome-account" || a === "--retention" || a === "--timeout");
}

/** Parses the sign-in helper's options; an error string for bad input. */
export function parseLoginSetupArgs(argv: readonly string[]): LoginSetupArgs | string {
  const out: LoginSetupArgs = { wait: true, account: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string | undefined => {
      const v = argv[++i];
      return v === undefined || v.startsWith("--") ? undefined : v;
    };
    if (a === "--profile") {
      const v = value();
      if (!v) return "--profile needs a name or profile id";
      out.profile = v;
    } else if (a === "--sites") {
      const v = value();
      if (!v) return "--sites needs a comma separated list of addresses (shop.example.com,https://intranet.example/…)";
      out.sites = v.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--google-account") {
      out.account = true;
    } else if (a === "--list") {
      out.list = true;
    } else if (a === "--forget") {
      const v = value();
      if (!v) return "--forget needs a comma separated list of addresses (shop.example.com,…)";
      out.forget = v.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--no-wait") {
      out.wait = false;
    } else if (a === "--lang") {
      const v = value();
      if (!v || !matchUiLang(v)) return "--lang takes a UI language (en, ko, ja, zh-Hans, zh-Hant, es, de, fr, pt-BR, vi, th, id)";
      out.lang = matchUiLang(v);
    } else {
      return `unknown option ${a}`;
    }
  }
  return out;
}

/** UI language: `--lang`, else `WWT_UI_LANG`, else the menu bar's saved choice, else the locale, else English. */
export function setupLang(given: string | undefined, platform: PlatformInfo): string {
  if (given) return given;
  const env = platform.env;
  const fromEnv = matchUiLang(env.WWT_UI_LANG);
  if (fromEnv) return fromEnv;
  try {
    const saved = JSON.parse(readFileSync(join(dataRoot(platform), "daemon-settings.json"), "utf8")) as { env?: Record<string, unknown> };
    const s = matchUiLang(typeof saved.env?.WWT_UI_LANG === "string" ? saved.env.WWT_UI_LANG : undefined);
    if (s) return s;
  } catch {
    /* no saved choice */
  }
  return matchUiLang(env.LC_ALL) ?? matchUiLang(env.LC_MESSAGES) ?? matchUiLang(env.LANG) ?? "en";
}

/** A site of the person's list as `login.sites` lists it. */
export interface LoginEntryView {
  key: string;
  url: string;
  openedAt?: string;
  doneAt?: string;
  recheck?: boolean;
}

interface SitesInfo {
  entries?: Record<string, LoginEntryView[]>;
  marks?: Record<string, Record<string, string>>;
  recheckDays?: number;
  profiles: { id: string; role?: string; isDefault: boolean }[];
}

/** A date as the person reads it (`YYYY-MM-DD` in local time; the same in every language). */
export function shortDate(iso: string | undefined): string {
  const d = new Date(iso ?? "");
  if (Number.isNaN(d.getTime())) return "";
  const z = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

/** One line about a site of the person's list: name, last opened, last marked (their word), "check again". */
export function entryLine(lang: string, e: LoginEntryView, recheckDays = 30): string {
  const t = (k: string, vars: Record<string, string | number> = {}): string => uiText(lang, `login.${k}`, vars);
  const parts = [siteName(lang, e.key)];
  parts.push(e.openedAt ? t("lastOpened", { date: shortDate(e.openedAt) }) : t("neverOpened"));
  if (e.doneAt) parts.push(t("lastDone", { date: shortDate(e.doneAt) }));
  return `${parts.join(" · ")}${e.recheck ? `  ⟳ ${t("recheck")} (${t("cli.recheckWhy", { n: recheckDays })})` : ""}`;
}

/** What to send to `login.open` for a site of the list: its page for an address, else its key (`chrome`). */
const openItem = (e: LoginEntryView): string => (/^https?:\/\//.test(e.key) ? e.url : e.key);

/** "Yes" to a y/N question, in any of the UI languages (anything else, and Enter, is no). */
export function isYes(answer: string): boolean {
  return /^(y|yes|s|si|sí|sim|o|oui|j|ja|c|có|ya|iya|예|네|응|ㅇ|はい|是|是的|好|ใช่)$/i.test(answer.trim());
}

/** Display name: the Google account step, or the host of an address. */
export function siteName(lang: string, key: string): string {
  const t = uiText(lang, `login.site.${key}`);
  if (t !== `login.site.${key}`) return t;
  try {
    return new URL(key).host;
  } catch {
    return key;
  }
}

/**
 * Picks typed by the person → list ids or addresses. Numbers point into `numbered`; anything else is passed
 * on as written (the daemon checks addresses). `undefined` for a number out of range.
 */
export function parsePicks(answer: string, numbered: readonly string[]): string[] | undefined {
  const out: string[] = [];
  for (const raw of answer.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)) {
    if (/^\d+$/.test(raw)) {
      const item = numbered[Number(raw) - 1];
      if (item === undefined) return undefined;
      out.push(item);
    } else {
      out.push(raw);
    }
  }
  return out;
}

const json = <T>(r: CallResult): T => JSON.parse(r.out.trim().split("\n").pop() ?? "{}") as T;

/** Runs the sign-in helper. Returns the exit code. */
export async function runLoginSetup(argv: readonly string[], io: LoginSetupIo): Promise<number> {
  const parsed = parseLoginSetupArgs(argv);
  if (typeof parsed === "string") {
    io.stderr(`error: ${parsed}\nusage: btwin setup [--profile <name|id>] [--google-account] [--sites shop.example.com,https://…] [--no-wait] [--lang <code>]\n       btwin setup --list [--profile <name|id>]\n       btwin setup --forget shop.example.com,… [--profile <name|id>]\n       btwin setup --chrome-account [--retention keep|deleteOnUninstall] [--timeout <sec>]\n`);
    return CLI_EXIT.USAGE;
  }
  const lang = setupLang(parsed.lang, io.platform);
  const t = (k: string, vars: Record<string, string | number> = {}): string => uiText(lang, `login.${k}`, vars);
  const fail = (r: CallResult): number => {
    io.stderr(r.err || `error: exit ${r.code}\n`);
    return r.code === 2 ? CLI_EXIT.USAGE : CLI_EXIT.SCRIPT_ERROR;
  };

  const listed = await io.call("login.sites", {});
  if (listed.code !== 0) return fail(listed);
  const info = json<SitesInfo>(listed);
  const quiet = parsed.list || parsed.forget;
  // The tray shows the short words with the rest on hover; a terminal has no hover, so each is followed by its
  // `.more` line (what is never sent, that other sites need their own sign-in).
  const full = (k: string): string => {
    const more = uiText(lang, `login.${k}.more`);
    return more === `login.${k}.more` ? t(k) : `${t(k)}\n${more}`;
  };
  if (!quiet) io.stdout(`${t("title")}\n${full("intro")}\n${full("privacy")}\n\n`);

  // 1. name (profile): skipped when there is only one
  let profileId: string | undefined;
  const profiles = info.profiles ?? [];
  const label = (p: { id: string; role?: string }): string => (p.role ? `${p.role} (${p.id})` : p.id);
  if (parsed.profile) {
    const want = parsed.profile.toLowerCase();
    const hit = profiles.find((p) => p.id === parsed.profile) ?? profiles.find((p) => (p.role ?? "").toLowerCase() === want);
    if (!hit && profiles.length) {
      io.stderr(`error: no name or profile ${JSON.stringify(parsed.profile)} (${profiles.map(label).join(", ")})\n`);
      return CLI_EXIT.USAGE;
    }
    profileId = hit?.id ?? parsed.profile;
  } else if (profiles.length > 1 && io.stdinIsTTY && !quiet) {
    const def = profiles.find((p) => p.isDefault) ?? profiles[0]!;
    io.stdout(`${t("name")}:\n${profiles.map((p, i) => `  ${i + 1}) ${label(p)}`).join("\n")}\n`);
    for (;;) {
      const a = (await io.ask(t("cli.pickName", { name: def.role || def.id }))).trim();
      if (!a) {
        profileId = def.id;
        break;
      }
      const n = Number(a);
      const hit = Number.isInteger(n) ? profiles[n - 1] : profiles.find((p) => p.id === a || (p.role ?? "") === a);
      if (hit) {
        profileId = hit.id;
        break;
      }
    }
  }
  const effective = profileId ?? (profiles.find((p) => p.isDefault) ?? profiles[0])?.id;
  const marks = (effective && info.marks?.[effective]) || {};
  const entries = ((effective && info.entries?.[effective]) || []).filter((e) => e.key !== "chrome");
  const recheckDays = info.recheckDays ?? 30;

  if (parsed.forget) {
    const r = await io.call("login.forget", { ...(profileId ? { profileId } : {}), keys: parsed.forget });
    if (r.code !== 0) return fail(r);
    const left = (json<{ entries?: LoginEntryView[] }>(r).entries ?? []).filter((e) => e.key !== "chrome");
    io.stdout(left.length ? `${t("cli.yours")}\n${left.map((e) => `  ${entryLine(lang, e, recheckDays)}`).join("\n")}\n` : `${t("cli.listEmpty")}\n`);
    return CLI_EXIT.OK;
  }
  if (parsed.list) {
    io.stdout(entries.length ? `${t("cli.yours")}\n${entries.map((e) => `  ${entryLine(lang, e, recheckDays)}`).join("\n")}\n` : `${t("cli.listEmpty")}\n`);
    return CLI_EXIT.OK;
  }

  // 2. the Chrome profile's Google account: optional, off unless the person says yes
  let account = parsed.account;
  if (!account && !parsed.sites && io.stdinIsTTY) {
    io.stdout(`${t("account.switch")}${marks.chrome ? `  ✓ ${t("marked")} (${t("markedWhy")})` : ""}\n${full("account.info")}\n`);
    account = isYes(await io.ask(t("cli.account")));
  }
  if (account) io.stdout(`${t("account.warn")}\n\n`);

  // 3. sites (none needed when the Google account step was picked)
  let picks = parsed.sites ?? (account && !io.stdinIsTTY ? [] : undefined);
  if (!picks) {
    if (!io.stdinIsTTY) {
      io.stderr(`${t("cli.noTty")}\n`);
      return CLI_EXIT.USAGE;
    }
    const numbered = entries.map(openItem);
    if (entries.length) io.stdout(`${t("cli.yours")}\n${entries.map((e, i) => `  ${i + 1}) ${entryLine(lang, e, recheckDays)}`).join("\n")}\n`);
    io.stdout(`${t("addLabel")}: ${t("offline")}\n`);
    for (;;) {
      const a = await io.ask(t(entries.length ? "cli.pickSites" : "cli.typeSites"));
      const p = parsePicks(a, numbered);
      if (p && (p.length || account)) {
        picks = p;
        break;
      }
      io.stdout(`${t("none")}\n`);
    }
  }

  // 4. open the pages (Manual window; the Google account page is the first tab)
  if (account) picks = ["chrome", ...picks.filter((p) => p.toLowerCase() !== "chrome")];
  const opened = await io.call("login.open", { ...(profileId ? { profileId } : {}), sites: picks });
  if (opened.code !== 0) return fail(opened);
  const o = json<{ profileId: string; spaceId: number; opened: { key: string; url: string }[] }>(opened);
  io.stdout(`${t("cli.opened", { n: o.opened.length, title: t("title") })}\n`);
  if (!parsed.wait || !io.stdinIsTTY) return CLI_EXIT.OK;

  // 5. the person signs in if they want, then says which sites they signed in to (Enter = none; nothing is
  //    checked in the browser); only those get a new "marked" date, the others keep theirs
  await io.ask(`${t("cli.wait")} `);
  const keys = o.opened.map((p) => p.key);
  io.stdout(`${o.opened.map((p, i) => `  ${i + 1}) ${siteName(lang, p.key)}`).join("\n")}\n`);
  let finished: string[] | undefined;
  while (!finished) {
    const a = (await io.ask(t("cli.check"))).trim();
    finished = a ? parsePicks(a, keys)?.filter((k) => keys.includes(k)) : [];
  }
  if (finished.length) {
    const done = await io.call("login.mark", { profileId: o.profileId, keys: finished, done: true });
    if (done.code !== 0) return fail(done);
  }
  io.stdout(`${t("cli.saved")}\n`);
  return CLI_EXIT.OK;
}
