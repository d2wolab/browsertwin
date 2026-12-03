/**
 * Error text for failed scripts. Goals:
 * syntax errors show line and column; stacks hide the temp file name and the worker's
 * own frames so the agent sees `[eval]:LINE:COL` and its own code.
 *
 * @module
 */

import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { Script } from "node:vm";

import { isControlWaitTimeout, userControlGuidance } from "./control-notice.js";

const INTERNAL_FRAME = /\(?(?:node:internal|node:vm|file:\/\/\/[^\s)]*\/packages\/worker\/dist\/|[^\s)]*[\\/]packages[\\/]worker[\\/]dist[\\/])/;

/** The symlink-resolved path (macOS: `/var/...` -> `/private/var/...`); works after the file is gone. */
function resolvedPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    try {
      return join(realpathSync(dirname(file)), basename(file));
    } catch {
      return file;
    }
  }
}

/** Replaces the temp script path / URL with `[eval]` (also with a `?run=` query). */
export function hideScriptPath(text: string, file: string): string {
  const real = resolvedPath(file);
  // Longest first, so a resolved URL is not left as a stray prefix.
  const variants = [...new Set([real, file].flatMap((f) => [pathToFileURL(f).href, f]))];
  let out = text;
  for (const v of variants) out = out.split(v).join("[eval]");
  return out.replace(/\[eval\]\?run=[^:\s)]+/g, "[eval]");
}

/** Drops node-internal and worker frames from a stack text. */
export function dropInternalFrames(stack: string): string {
  return stack
    .split("\n")
    .filter((line) => !(line.startsWith("    at ") && INTERNAL_FRAME.test(line)))
    .join("\n");
}

/**
 * For a module `SyntaxError` without position, finds line and column by compiling the source
 * as an async function body (same line numbers; the wrapper sits on line 1 and is offset away).
 * @returns Extra text (`[eval]:L` header, source line, caret, `(line L, column C)`) or undefined.
 */
export function syntaxPosition(source: string, message: string): string | undefined {
  const prefix = "(async()=>{";
  try {
    new Script(`${prefix}${source}\n})`, { filename: "[eval]", columnOffset: -prefix.length });
  } catch (error) {
    const e = error as Error;
    if (e.name !== "SyntaxError" || e.message !== message) return undefined;
    const lines = (e.stack ?? "").split("\n");
    // Node's decorated stack: "[eval]:LINE", source line, caret line, "", "SyntaxError: msg".
    const header = /^\[eval\]:(\d+)$/.exec(lines[0] ?? "");
    if (!header) return undefined;
    const caret = lines[2] ?? "";
    const column = caret.indexOf("^") + 1;
    return `${lines.slice(0, 3).join("\n")}\n(line ${header[1]}${column > 0 ? `, column ${column}` : ""})`;
  }
  return undefined;
}

/**
 * Formats a thrown value for stderr.
 * @param error Thrown value.
 * @param file Temp script file to hide.
 * @param source Script source (for syntax diagnostics).
 * @param spaceId Selected task space, used in the guidance after a wait-for-control timeout.
 */
export function formatScriptError(error: unknown, file: string, source?: string, spaceId?: number, session?: string, controlNote?: string): string {
  if (!(error instanceof Error)) return `Uncaught ${inspect(error, { depth: 6 })}`;
  const base = typeof error.stack === "string" && error.stack.length > 0 ? error.stack : `${error.name}: ${error.message}`;
  let text = dropInternalFrames(hideScriptPath(base, file));
  if (error.name === "SyntaxError" && source !== undefined && !/^\[eval\]:\d+/m.test(text)) {
    const where = syntaxPosition(source, error.message);
    if (where) text = `${where}\n\n${text.split("\n").filter((l) => !l.startsWith("    at ")).join("\n")}`;
  }
  const code = (error as { error_code?: unknown }).error_code;
  if (typeof code === "string" && !text.includes(code)) text += `\n  error_code: ${code}`;
  if (isControlWaitTimeout(error.message) && !text.includes("the user has control of task space")) text += `\n${userControlGuidance(spaceId)}`;
  if (controlNote && !text.includes(controlNote)) text += `\nbtwin: ${controlNote}`;
  if (session !== undefined) {
    const hint = redeclareHint(error);
    if (hint) text += `\n${hint}`;
  }
  return text;
}

/**
 * In a kept `--session` runtime, a top-level `const task = ...` from an earlier script stays declared, so
 * repeating it fails. Says that the value is still there and how to go on.
 */
export function redeclareHint(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name !== "SyntaxError") return undefined;
  const m = /^Identifier '([^']+)' has already been declared$/.exec(error.message);
  if (!m) return undefined;
  const name = m[1];
  return `btwin: \`${name}\` is still declared from an earlier script of this session, with its value. Use \`${name}\` as it is (do not declare it again), assign it without const/let (\`${name} = ...\`), or pick another name.`;
}

/**
 * Compiles  (as a script, then as an async body) and returns the SyntaxError V8 reports, if any.
 * Used for REPL input that failed as "recoverable" without a message.
 */
export function syntaxMessage(source: string): Error | undefined {
  for (const text of [source, `(async()=>{${source}\n})`]) {
    try {
      new Script(text, { filename: "[eval]" });
      return undefined;
    } catch (error) {
      if (text !== source) return error as Error;
    }
  }
  return undefined;
}
