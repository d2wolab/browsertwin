/**
 * Trust service: the user's rules, their file, the action log and the user-only ways to change rules
 * (`btwin rules …` through the daemon's management commands, the menu bar app through the host API).
 *
 * There is no SDK method, script API or MCP tool for rules. Because an agent can still run `btwin rules` from a
 * shell, every change that loosens anything waits for the user's Approve in the BrowserTwin Chrome window; a change
 * that only tightens applies at once.
 *
 * @module
 */

import type { CommandHandler } from "../runner/service.js";
import type { LineSink } from "../tasklog/writer.js";
import { ActionLog } from "./action-log.js";
import type { ActionEntry } from "./action-log.js";
import type { Confirmer } from "./guard.js";
import { DEFAULT_CONFIRM_WORDS, cleanWords, isSiteMode, looseningOf, normalizeSiteKey, RulesFile, SITE_MODES } from "./rules.js";
import type { RulesLoad, SiteMode, SiteRules } from "./rules.js";

/** How long a rule-change question stays open. */
export const RULES_CONFIRM_TIMEOUT_MS = 120_000;

/** Options. */
export interface TrustServiceOptions {
  /** `<data root>/rules.json`. */
  rulesFile: string;
  /** Line sink of the action log (`<logs>/actions.jsonl`); absent = memory only. */
  sink?: LineSink;
  /** A confirm window of any running BrowserTwin Chrome, or `undefined` when none is open. */
  confirmer(): Confirmer | undefined;
  now?: () => number;
  warn?: (message: string, error?: unknown) => void;
}

/** What `state()` reports (menu bar, `btwin rules`). */
export interface TrustState {
  rules: SiteRules;
  file: string;
  /** The file could not be read: everything is read-only until fixed. */
  invalid?: string;
  /** The file was edited outside BrowserTwin. */
  changedOutside?: boolean;
  /** Loosening parts of that edit, held back until `approve`. */
  heldBack?: string[];
}

/** Outcome of a change. */
export interface RulesChangeResult {
  applied: boolean;
  /** What it loosens (asked in the Chrome window). */
  loosens: string[];
  /** The user's answer when asked. */
  answer?: "approve" | "deny" | "timeout";
  /** Why it was not applied. */
  error?: string;
}

/** See the module comment. */
export class TrustService {
  readonly log: ActionLog;
  private rulesNow: SiteRules;
  private readonly file: RulesFile;
  private load: RulesLoad;
  private readonly listeners = new Set<() => void>();
  private seq = 0;
  private readonly notices: string[] = [];

  constructor(private readonly opts: TrustServiceOptions) {
    this.file = new RulesFile(opts.rulesFile);
    this.load = this.file.load();
    this.rulesNow = this.load.rules;
    this.log = new ActionLog(opts.sink, opts.now, () => this.rulesNow.maskNumbers !== false);
    if (this.load.invalid) opts.warn?.(`rules file unreadable (${this.load.invalid}): every site is read-only until it is fixed (btwin rules)`);
    if (this.load.heldBack?.length) opts.warn?.(`rules file changed outside BrowserTwin; held back until approved: ${this.load.heldBack.join("; ")}`);
    if (this.load.changedOutside) this.log.record({ action: "rules", result: this.load.heldBack?.length ? "blocked" : "ok", reason: "rules file changed outside BrowserTwin" });
  }

  /** Current rules (the guard reads this on every decision). */
  rules(): SiteRules {
    return this.rulesNow;
  }

  /** Rule changes. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** State for the user. */
  state(): TrustState {
    return {
      rules: this.rulesNow,
      file: this.file.file,
      ...(this.load.invalid ? { invalid: this.load.invalid } : {}),
      ...(this.load.changedOutside ? { changedOutside: true } : {}),
      ...(this.load.heldBack?.length ? { heldBack: this.load.heldBack } : {}),
    };
  }

  /** Queues a line for the agent's output (deduplicated, at most 20 kept). */
  notice(text: string): void {
    if (this.notices.includes(text)) return;
    this.notices.push(text);
    if (this.notices.length > 20) this.notices.shift();
  }

  /** Lines for the stderr of the run that ends now. */
  takeNotices(): string[] {
    return this.notices.splice(0);
  }

  /** Latest action-log entries. */
  recent(limit?: number): ActionEntry[] {
    return this.log.recent(limit);
  }

  /** Applies `next` (asks first when it loosens anything). `source` names where the request came from. */
  async change(next: SiteRules, source: string): Promise<RulesChangeResult> {
    const loosens = looseningOf(this.rulesNow, next);
    if (loosens.length) {
      const confirmer = this.opts.confirmer();
      if (!confirmer) {
        return { applied: false, loosens, error: "this change loosens a rule and needs your approval in the BrowserTwin Chrome window, but no BrowserTwin Chrome is running (open one, e.g. with btwin setup, and run the command again)" };
      }
      const answer = await confirmer
        .ask(
          {
            id: `r${++this.seq}-${Date.now().toString(36)}`,
            site: "BrowserTwin rules",
            action: "rule change",
            target: loosens.join("; ").slice(0, 300),
            reason: `requested from ${source}`,
          },
          RULES_CONFIRM_TIMEOUT_MS,
        )
        .catch((): "deny" => "deny");
      if (answer !== "approve") {
        this.log.record({ action: "rules", result: answer === "deny" ? "denied" : "timeout", target: loosens.join("; "), reason: source });
        return { applied: false, loosens, answer, error: answer === "deny" ? "the user denied the rule change" : "no answer in the BrowserTwin window (counted as deny)" };
      }
      this.apply(next, source, loosens, "confirmed");
      return { applied: true, loosens, answer };
    }
    this.apply(next, source, [], "ok");
    return { applied: true, loosens };
  }

  /** Applies the outside edit that was held back (asks first). */
  async approveHeld(source: string): Promise<RulesChangeResult> {
    if (!this.load.pending) return { applied: false, loosens: [], error: "nothing is held back" };
    return this.change(this.load.pending, source);
  }

  private apply(next: SiteRules, source: string, loosens: string[], result: "ok" | "confirmed"): void {
    this.file.save(next);
    this.rulesNow = { ...next, sites: { ...next.sites }, confirmWords: [...next.confirmWords], maskNumbers: next.maskNumbers !== false };
    this.load = { rules: this.rulesNow };
    this.log.record({ action: "rules", result, reason: source, ...(loosens.length ? { target: loosens.join("; ") } : {}) });
    for (const l of this.listeners) {
      try {
        l();
      } catch (error) {
        this.opts.warn?.("rules listener failed", error);
      }
    }
  }

  // ---------------------------------------------------------------- edits

  /** A copy of the current rules with one site set (`allow` keeps an explicit allow). */
  withSite(key: string, mode: SiteMode): SiteRules {
    const r = this.copy();
    r.sites[key] = mode;
    return r;
  }

  /** A copy without the site's rule. */
  withoutSite(key: string): SiteRules {
    const r = this.copy();
    delete r.sites[key];
    return r;
  }

  /** A copy with another default. */
  withDefault(mode: SiteMode): SiteRules {
    const r = this.copy();
    r.default = mode;
    return r;
  }

  /** A copy with another word list. */
  withWords(words: readonly string[]): SiteRules {
    const r = this.copy();
    r.confirmWords = cleanWords(words);
    return r;
  }

  /** A copy with the strict option on or off. */
  withStrict(on: boolean): SiteRules {
    const r = this.copy();
    r.strictSubrequests = on;
    return r;
  }

  /** A copy with number masking on or off. */
  withMaskNumbers(on: boolean): SiteRules {
    const r = this.copy();
    r.maskNumbers = on;
    return r;
  }

  private copy(): SiteRules {
    const r = this.rulesNow;
    return { v: 1, default: this.load.invalid ? "allow" : r.default, sites: { ...r.sites }, confirmWords: [...r.confirmWords], maskNumbers: r.maskNumbers !== false, strictSubrequests: r.strictSubrequests === true };
  }
}

// =================================================================== text + commands

const MODE_HELP = SITE_MODES.join("|");

/** `btwin rules` help. */
export const RULES_HELP = `Usage:
  btwin rules                              Show the site rules
  btwin rules set <site> <${MODE_HELP}>
  btwin rules remove <site>
  btwin rules default <${MODE_HELP}>    Mode of sites without a rule (allow unless you change it;
                                           block = allowed sites only)
  btwin rules words                        Show the words that make a click irreversible on confirm sites
  btwin rules words set <w1,w2,...> | add <w...> | remove <w...> | reset
  btwin rules strict <on|off>              Also stop scripts, images and XHR to blocked sites (with default block:
                                           everything not allowed). Default off
  btwin rules masking <on|off>             Mask card, resident registration, account and phone numbers
                                           in typed text of the action log (default on)
  btwin rules approve                      Apply an edit of the rules file made outside BrowserTwin
  btwin rules log [<count>]                Show the latest agent actions (action log)

<site> is an origin (https://shop.example) or a host (example.com, which covers its subdomains).
Modes: allow = as before; confirm = ask in the BrowserTwin window before form submits, clicks or Enter on
submit controls and on controls whose name matches a confirm word, clicks in frames of other sites, and
POST requests a page.evaluate starts; read-only = reading only (no click, fill, type, press, select,
upload, form submit; POSTs started within 1.5 s of an agent script are stopped too, which can also stop
the page's own autosave or analytics); block = the agent cannot open or act on the site.
Changes that loosen a rule wait for your Approve in the BrowserTwin Chrome window. Scripts and MCP tools
have no way to change rules.

Not a complete security boundary. Not covered:
  - allowed sites only (default block) stops pages and frames of other sites, but an allowed page's own
    scripts can still send data to other hosts unless strict is on (WebSocket even then);
  - links or GET requests that change something (e.g. /delete?id=1), WebSocket messages, sendBeacon,
    and requests a script starts more than 1.5 s later;
  - confirm words are matched against what the page shows: a page can label an "order" button with other
    text (form submits and script POSTs are still asked);
  - on confirm pages, scripts that imitate page.evaluate's internal calls; use read-only where it matters;
  - requests from frames of other sites (only the click into them is checked);
  - the fallback connection to Chrome over a 127.0.0.1 port;
  - another program of the same OS user editing the rules files while BrowserTwin is stopped, and agents
    that run their own shell commands (btwin nodejs gives scripts full Node.js).
`;

/** Rules as text. */
export function formatRules(state: TrustState): string {
  const r = state.rules;
  const lines: string[] = [];
  if (state.invalid) lines.push(`! rules file unreadable (${state.invalid}): every site is read-only until fixed`);
  if (state.heldBack?.length) lines.push(`! rules file changed outside BrowserTwin; held back until \`btwin rules approve\`: ${state.heldBack.join("; ")}`);
  else if (state.changedOutside) lines.push("! rules file changed outside BrowserTwin (stricter parts applied)");
  lines.push(`default: ${r.default}`);
  const keys = Object.keys(r.sites).sort();
  if (!keys.length) lines.push("sites: (none)");
  else {
    lines.push("sites:");
    const w = Math.max(...keys.map((k) => k.length));
    for (const k of keys) lines.push(`  ${k.padEnd(w)}  ${r.sites[k]}`);
  }
  lines.push(`confirm words: ${r.confirmWords.join(", ")}`);
  lines.push(`number masking in the action log: ${r.maskNumbers !== false ? "on" : "off"}`);
  lines.push(`strict (block requests of every kind to blocked sites): ${r.strictSubrequests === true ? "on" : "off"}`);
  lines.push(`file: ${state.file}`);
  return `${lines.join("\n")}\n`;
}

/** Action-log entries as text. */
export function formatEntries(entries: readonly ActionEntry[]): string {
  if (!entries.length) return "(no agent actions yet)\n";
  return (
    entries
      .map((e) => {
        const when = new Date(e.t).toISOString().replace("T", " ").slice(0, 19);
        const parts = [when, e.space !== undefined ? `space ${e.space}` : "", e.site ?? "", e.action, e.target ?? "", e.text !== undefined ? `text "${e.text}"` : "", `→ ${e.result}`, e.rule ? `(${e.rule})` : "", e.reason ? `[${e.reason}]` : ""];
        return parts.filter(Boolean).join("  ");
      })
      .join("\n") + "\n"
  );
}

/** The `rules` management command (`btwin rules …`). */
export function trustCommands(service: TrustService): Record<string, CommandHandler> {
  return {
    rules: async (args, io) => {
      const argv = Array.isArray(args.argv) ? (args.argv as unknown[]).map(String) : [];
      const [action, ...rest] = argv;
      const usage = (message: string) => {
        io.stderr(`error: ${message}\n${RULES_HELP}`);
        return 2;
      };
      const apply = async (next: SiteRules) => {
        const r = await service.change(next, "btwin rules");
        if (!r.applied) {
          io.stderr(`${r.error ?? "not applied"}\n`);
          return 1;
        }
        io.stdout(`${r.loosens.length ? "approved and applied" : "applied"}\n${formatRules(service.state())}`);
        return 0;
      };
      const mode = (v: string | undefined): SiteMode | undefined => (isSiteMode(v) ? v : undefined);
      switch (action) {
        case undefined:
        case "list":
          io.stdout(formatRules(service.state()));
          return 0;
        case "help":
        case "--help":
        case "-h":
          io.stdout(RULES_HELP);
          return 0;
        case "set": {
          const key = normalizeSiteKey(rest[0] ?? "");
          const m = mode(rest[1]);
          if (!key || !m || rest.length !== 2) return usage("rules set needs <site> <mode>");
          return apply(service.withSite(key, m));
        }
        case "remove": {
          const key = normalizeSiteKey(rest[0] ?? "");
          if (!key || rest.length !== 1) return usage("rules remove needs <site>");
          if (!(key in service.rules().sites)) {
            io.stderr(`no rule for ${key}\n`);
            return 1;
          }
          return apply(service.withoutSite(key));
        }
        case "default": {
          const m = mode(rest[0]);
          if (!m || rest.length !== 1) return usage("rules default needs a mode");
          return apply(service.withDefault(m));
        }
        case "words": {
          const [op, ...words] = rest;
          const cur = service.rules().confirmWords;
          const list = words.flatMap((w) => w.split(","));
          if (op === undefined) {
            io.stdout(`${cur.join(", ")}\n`);
            return 0;
          }
          if (op === "reset") return apply(service.withWords(DEFAULT_CONFIRM_WORDS));
          if (!list.length) return usage(`rules words ${op} needs words`);
          if (op === "set") return apply(service.withWords(list));
          if (op === "add") return apply(service.withWords([...cur, ...list]));
          if (op === "remove") {
            const drop = new Set(cleanWords(list));
            return apply(service.withWords(cur.filter((w) => !drop.has(w))));
          }
          return usage(`unknown rules words command ${JSON.stringify(op)}`);
        }
        case "strict": {
          if (rest.length !== 1 || (rest[0] !== "on" && rest[0] !== "off")) return usage("rules strict takes on or off");
          return apply(service.withStrict(rest[0] === "on"));
        }
        case "masking": {
          if (rest.length !== 1 || (rest[0] !== "on" && rest[0] !== "off")) return usage("rules masking takes on or off");
          return apply(service.withMaskNumbers(rest[0] === "on"));
        }
        case "approve": {
          const r = await service.approveHeld("btwin rules approve");
          if (!r.applied) {
            io.stderr(`${r.error ?? "not applied"}\n`);
            return 1;
          }
          io.stdout(`applied\n${formatRules(service.state())}`);
          return 0;
        }
        case "log": {
          const n = rest[0] === undefined ? 50 : Number(rest[0]);
          if (!Number.isInteger(n) || n < 1) return usage("rules log takes a positive count");
          io.stdout(formatEntries(service.recent(n)));
          return 0;
        }
        default:
          return usage(`unknown rules command ${JSON.stringify(action)}`);
      }
    },
  };
}
