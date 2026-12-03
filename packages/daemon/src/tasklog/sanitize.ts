/**
 * What may reach the task log (hardened plan S4). Everything that is written passes through here:
 * URLs shrink to their origin (scheme and host), free text is capped, and a last scrub removes
 * anything URL-shaped that is left. Typed text, cookies, page content and snapshot bodies are
 * never given to the log in the first place (see {@link TaskLog}); this module is the second line.
 *
 * @module
 */

/** A value the log accepts. */
export type LogValue = string | number | boolean | null | readonly (string | number | boolean | null)[] | { readonly [key: string]: number | string | boolean };

/** Fields of one record. `undefined` values are dropped. */
export type LogFields = Readonly<Record<string, LogValue | undefined>>;

/** Longest string the log keeps. */
export const MAX_LOG_STRING = 120;

/**
 * Reduces a URL to its origin: `scheme://host` (no port, user info, path, query or fragment).
 * URLs without a host keep only their scheme (`data:`, `file:`, `javascript:`, `blob:`); `about:blank` stays.
 * Anything unparsable becomes `(invalid-url)`.
 */
export function originOf(input: unknown): string {
  if (typeof input !== "string" || input === "") return "(none)";
  if (input === "about:blank") return "about:blank";
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return "(invalid-url)";
  }
  const host = url.hostname;
  if (!host) return url.protocol;
  return `${url.protocol}//${host}`;
}

const URL_IN_TEXT = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>)\]]+/g;

/** Control characters become spaces, URLs inside become their origin, and the text is cut to `max`. */
export function cleanText(input: string, max = MAX_LOG_STRING): string {
  let text = input.replace(/[\u0000-\u001f\u007f]/g, " ").replace(URL_IN_TEXT, (m) => originOf(m));
  text = text.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function cleanLeaf(v: unknown): string | number | boolean | null {
  if (typeof v === "string") return cleanText(v);
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean" || v === null) return v;
  return null;
}

/** Applies the last scrub to every field (strings, arrays of leaves, flat objects of leaves). */
export function scrubFields(fields: LogFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      out[key] = value.slice(0, 50).map(cleanLeaf);
    } else if (value !== null && typeof value === "object") {
      const flat: Record<string, string | number | boolean | null> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 100)) flat[cleanText(k, 64)] = cleanLeaf(v);
      out[key] = flat;
    } else {
      out[key] = cleanLeaf(value);
    }
  }
  return out;
}

/**
 * Wire fields that must never appear in a record, whatever their value. A record that carries one is
 * dropped from the log and replaced by a `log.rejected` note (tests rely on this as a tripwire).
 */
export const FORBIDDEN_FIELD_NAMES: readonly string[] = [
  "text",
  "value",
  "cookie",
  "cookies",
  "password",
  "token",
  "params",
  "expression",
  "content",
  "html",
  "snapshot",
  "title",
  "url",
  "headers",
  "body",
  "key",
];
