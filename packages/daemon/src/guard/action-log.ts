/**
 * Action log: a local, time-ordered list of what agents did — site, action, target, typed text (secret
 * fields masked), result (ok / blocked / confirmed / denied / timeout). Shown by the menu bar app.
 *
 * Local only: `<logs dir>/actions.jsonl`, owner-only, rotated at 2 MiB, 5 old files kept (the task-log writer).
 * Never stored: passwords (text typed into secret fields is `•••(n)`), cookies, tokens, URLs beyond scheme + host,
 * page content. Long token-like strings in typed text are masked too, and (option `maskNumbers`, default on)
 * resident registration, card, account and phone numbers.
 *
 * @module
 */

import type { LineSink } from "../tasklog/writer.js";

/** What the agent tried. */
export type ActionKind = "click" | "type" | "press" | "select" | "upload" | "fill" | "focus" | "submit" | "request" | "navigate" | "open" | "act" | "rules" | "scroll" | "reload" | "history";

/** How it ended. */
export type ActionResult = "ok" | "blocked" | "confirmed" | "denied" | "timeout" | "waiting";

/** One entry. */
export interface ActionEntry {
  /** Epoch ms. */
  t: number;
  /** Space id. */
  space?: number;
  /** `host[:port]` of the page (never a path). */
  site?: string;
  action: ActionKind;
  /** Role and visible name of the target, cut to 60 characters. */
  target?: string;
  /** Typed text, key, chosen option (`select`) or direction (`scroll`: down/up/side; `history`: back/forward), cut to 200 characters; secret fields masked. */
  text?: string;
  result: ActionResult;
  /** Rule mode that applied (absent: allow). */
  rule?: string;
  /** Short reason (matched word, "form submit", …). */
  reason?: string;
}

/** Entries kept in memory for the menu bar. */
export const ACTION_LOG_RECENT = 500;

/** Masks text typed into a secret field. */
export function maskSecret(text: string): string {
  return `•••(${[...text].length})`;
}

/** Masks token-like runs (20+ characters without spaces of letters, digits and `_-+/=.`) in typed text. */
export function maskTokens(text: string): string {
  return text.replace(/[A-Za-z0-9_\-+/=.]{20,}/g, (m) => (/[0-9]/.test(m) && /[A-Za-z]/.test(m) ? maskSecret(m) : m));
}

/** `true` when a digit string passes the Luhn check (card numbers). */
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * Masks number patterns (rules option `maskNumbers`, default on): resident registration numbers (`900101-1234567`),
 * card numbers of 13–19 digits that pass the Luhn check (spaces or dashes allowed), and any other run of 9 or more
 * digits (account, phone and ID numbers; dashes and spaces between groups count as one run).
 */
export function maskNumbers(text: string): string {
  return text.replace(/\d(?:[ -]?\d){8,}/g, (m) => {
    const digits = m.replace(/[ -]/g, "");
    if (/^\d{6}-?[1-8]\d{6}$/.test(m.trim()) || (digits.length >= 13 && digits.length <= 19 && luhn(digits)) || digits.length >= 9) return `#(${digits.length} digits)`;
    return m;
  });
}

/** Cuts to `max` characters (code points) with `…`. */
export function cut(text: string, max: number): string {
  const s = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const cps = [...s];
  return cps.length > max ? `${cps.slice(0, max - 1).join("")}…` : s;
}

/** Writes entries to a line sink and keeps the latest in memory. */
export class ActionLog {
  private readonly recentEntries: ActionEntry[] = [];
  private readonly listeners = new Set<(e: ActionEntry) => void>();

  constructor(
    private readonly sink: LineSink | undefined,
    private readonly now: () => number = Date.now,
    /** Rules option `maskNumbers` (read for every entry). */
    private readonly numbersMasked: () => boolean = () => true,
  ) {}

  /** Records one entry (fields are cut and masked here as a second line of defence). */
  record(entry: Omit<ActionEntry, "t"> & { t?: number; secret?: boolean }): ActionEntry {
    const { secret, ...rest } = entry;
    const e: ActionEntry = { ...rest, t: entry.t ?? this.now() };
    if (e.target !== undefined) e.target = cut(e.target, 60);
    if (e.text !== undefined) e.text = secret ? maskSecret(e.text) : cut(maskTokens(this.numbersMasked() ? maskNumbers(e.text) : e.text), 200);
    if (e.reason !== undefined) e.reason = cut(e.reason, 120);
    for (const k of Object.keys(e) as (keyof ActionEntry)[]) if (e[k] === undefined) delete e[k];
    this.recentEntries.push(e);
    if (this.recentEntries.length > ACTION_LOG_RECENT) this.recentEntries.shift();
    this.sink?.append(JSON.stringify({ v: 1, ...e }));
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* listeners must not throw */
      }
    }
    return e;
  }

  /** Latest entries, newest last. */
  recent(limit = 100): ActionEntry[] {
    return this.recentEntries.slice(-Math.max(1, Math.min(limit, ACTION_LOG_RECENT)));
  }

  /** Called for every new entry. */
  onEntry(listener: (e: ActionEntry) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Flushes the file. */
  flush(): Promise<void> {
    return this.sink?.flush() ?? Promise.resolve();
  }

  /** Flushes and closes the file. */
  close(): Promise<void> {
    return this.sink?.close() ?? Promise.resolve();
  }
}
