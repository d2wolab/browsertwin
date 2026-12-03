/**
 * Small agent-facing conveniences on top of the SDK (found in evaluations with agents that had
 * no prior knowledge). The SDK stays unmodified; every change only widens what used to fail:
 *
 * - `help("handOff")`: a short name resolves to the public entry (`TaskSpace.handOff`). Before, it
 *   answered "Unknown helper".
 * - `task.waitForControl()`: the timeout error keeps its first words (`task.waitForControl timed out
 *   after <n>ms`) and adds the current ownership and what to do next, with `spaceId` / `ownership`
 *   fields on the error. Option `onTimeout: "return"` returns `{ control, ownership, spaceId }`
 *   instead of throwing. Without the option the call still throws as before.
 * - File paths given to `page.screenshot({ path })`, `page.fetch(url, { saveAs })`,
 *   `page.setInputFiles(selector, paths)`, `fileChooser.setFiles(paths)` and `download.saveAs(path)`:
 *   `~` and `~/...` expand to the home folder, relative paths resolve against the script's working
 *   folder (the folder `btwin` was run from). Before, anything but an absolute path was refused.
 *
 * @module
 */

import { setNextHandOffMessage } from "../handoff-message.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { userControlGuidance } from "../control-notice.js";

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

/**
 * Public API names of the SDK's `help()` (`PUBLIC_API_SCHEMA` in the vendored SDK). The worker test
 * compares this list with the vendored schema, so a vendor sync that changes it fails the tests.
 */
export const PUBLIC_HELP_NAMES: readonly string[] = [
  "profiles", "listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace",
  "TaskSpace.spaceId", "TaskSpace.name", "TaskSpace.ownership", "TaskSpace.page", "TaskSpace.userPage", "TaskSpace.pages",
  "TaskSpace.tabs", "TaskSpace.newPage", "TaskSpace.adopt", "TaskSpace.release", "TaskSpace.waitForControl", "TaskSpace.handOff",
  "TaskSpace.finish", "TaskSpace.cdp",
  "Page.label", "Page.spaceId", "Page.openedBy", "Page.targetId", "Page.goto", "Page.reload", "Page.snapshot", "Page.screenshot",
  "Page.url", "Page.waitForURL", "Page.waitForEvent",
  "Download.page", "Download.url", "Download.suggestedFilename", "Download.saveAs", "Download.path", "Download.failure",
  "Download.cancel", "Download.delete",
  "Page.waitForTimeout", "Page.title", "Page.info", "Page.acceptDialog", "Page.dismissDialog", "Page.evaluate", "Page.waitForFunction",
  "Page.fetch", "Page.cdp", "Page.waitForSelector", "Page.waitForLoadState", "Page.events", "Page.click", "Page.dblclick", "Page.hover",
  "Page.dragAndDrop", "Page.fill", "Page.selectOption", "Page.focus", "Page.press", "Page.setInputFiles", "Page.waitForFileChooser",
  "FileChooser.isMultiple", "FileChooser.setFiles", "Page.close",
  "Page.mouse.click", "Page.mouse.move", "Page.mouse.down", "Page.mouse.up", "Page.mouse.wheel",
  "Page.keyboard.down", "Page.keyboard.up", "Page.keyboard.press", "Page.keyboard.type", "Page.keyboard.insertText", "Page.keyboard.paste",
];

const PUBLIC = new Set(PUBLIC_HELP_NAMES);

/**
 * Full public names for one name: itself when public, else every public name ending in `.<name>`
 * (`handOff` -> `TaskSpace.handOff`; `press` -> `Page.press`, `Page.keyboard.press`). Also accepts
 * a lower-case owner (`task.handOff`, `page.goto`, `page.mouse.click`).
 */
export function resolveHelpName(name: string): string[] {
  if (PUBLIC.has(name)) return [name];
  const owner = /^(task|page|download|fileChooser)\.(.+)$/.exec(name);
  if (owner) {
    const cap = owner[1] === "task" ? "TaskSpace" : owner[1] === "fileChooser" ? "FileChooser" : owner[1][0].toUpperCase() + owner[1].slice(1);
    const full = `${cap}.${owner[2]}`;
    if (PUBLIC.has(full)) return [full];
  }
  return PUBLIC_HELP_NAMES.filter((n) => n.endsWith(`.${name}`));
}

const WRAPPED = Symbol.for("wwt.agentHelpWrapped");

/**
 * 305 P4: the parts of the usage guide that `btwin skill` no longer prints (`scripts/release/guide-split.mjs`), one file
 * per topic in `<sdk>/btwin/topics/<os>/<topic>.md`. `help("guide")` lists them, `help("guide:files")` prints one.
 */
let topicsDir: string | undefined;

/** Where the guide topics are (`<sdk>/btwin/topics`); set by the worker from its SDK path. */
export function setGuideTopicsDir(dir: string | undefined): void {
  topicsDir = dir;
}

const TOPIC_NAME = /^guide(?::([a-z][a-z0-9-]{0,30}))?$/;

/** The text `help(name)` prints for a guide topic, or `undefined` when `name` is not `guide` / `guide:<topic>`. */
export function guideTopicText(name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const m = TOPIC_NAME.exec(name);
  if (!m) return undefined;
  const os = platform === "win32" ? "windows" : "macos";
  const dirs = topicsDir ? [join(topicsDir, os), join(topicsDir, "default")] : [];
  const dir = dirs.find((d) => existsSync(d));
  if (!dir) return "No guide topics in this BrowserTwin version: `btwin skill` prints the whole guide.";
  const names = readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
  if (m[1] && names.includes(m[1])) return readFileSync(join(dir, `${m[1]}.md`), "utf8").replace(/\s+$/, "");
  const list = names.map((n) => {
    const first = readFileSync(join(dir, `${n}.md`), "utf8").split("\n", 1)[0];
    const about = /\):\s*(.*)$/.exec(first)?.[1] ?? "";
    return `help("guide:${n}")  ${about}`;
  });
  return `${m[1] ? `Unknown guide topic "${m[1]}". ` : ""}Guide topics (parts of the usage guide that \`btwin skill\` names in one line):\n${list.join("\n")}`;
}

/** Wraps `target.help` so short names resolve. Idempotent; call after every `installSdk`. */
export function installHelpAliases(target: object = globalThis): void {
  const record = target as Record<string, unknown>;
  const original = record.help;
  if (typeof original !== "function" || (original as unknown as Record<symbol, unknown>)[WRAPPED]) return;
  const wrapped = function (this: unknown, ...names: unknown[]): unknown {
    // A name that is itself a callable global (the SDK's legacy helpers such as `click`) keeps the
    // SDK's own answer (hidden from default help); only other short names resolve to full names.
    if (names.length === 1 && typeof names[0] === "string") {
      const topic = guideTopicText(names[0]);
      if (topic !== undefined) {
        console.log(topic);
        return undefined;
      }
    }
    if (names.length === 1 && typeof names[0] === "string" && typeof record[names[0]] !== "function") {
      const full = resolveHelpName(names[0]);
      if (full.length > 0 && full[0] !== names[0]) return (original as AnyFunction).apply(this, full);
    }
    return (original as AnyFunction).apply(this, names);
  };
  Object.defineProperty(wrapped, WRAPPED, { value: true });
  Object.defineProperty(wrapped, "name", { value: "help" });
  const d = Object.getOwnPropertyDescriptor(target, "help");
  Object.defineProperty(target, "help", { value: wrapped, writable: d?.writable ?? true, configurable: true, enumerable: d?.enumerable ?? false });
}

/** `~`, `~/x` -> home folder; relative -> against the working folder; anything else unchanged. */
export function expandPath(value: unknown): unknown {
  if (typeof value !== "string" || value.length === 0) return value;
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  if (isAbsolute(value)) return value;
  return resolve(process.cwd(), value);
}

const expandPaths = (value: unknown): unknown => (Array.isArray(value) ? value.map(expandPath) : expandPath(value));

function wrapMethod(proto: object, name: string, map: (args: unknown[]) => unknown[]): void {
  const d = Object.getOwnPropertyDescriptor(proto, name);
  if (!d || typeof d.value !== "function") return;
  const original = d.value as AnyFunction;
  Object.defineProperty(proto, name, {
    ...d,
    value: function (this: unknown, ...args: unknown[]): unknown {
      return original.apply(this, map(args));
    },
  });
}

const withOption = (index: number, key: string) => (args: unknown[]): unknown[] => {
  const opts = args[index];
  if (!opts || typeof opts !== "object" || Array.isArray(opts) || !(key in opts)) return args;
  const out = [...args];
  out[index] = { ...(opts as Record<string, unknown>), [key]: expandPath((opts as Record<string, unknown>)[key]) };
  return out;
};

const withArg = (index: number) => (args: unknown[]): unknown[] => {
  if (args.length <= index) return args;
  const out = [...args];
  out[index] = expandPaths(args[index]);
  return out;
};

const PATCHED = Symbol.for("wwt.pathsPatched");

function once(proto: object): boolean {
  if ((proto as Record<symbol, unknown>)[PATCHED]) return false;
  Object.defineProperty(proto, PATCHED, { value: true });
  return true;
}

/** Patches the prototype of a Download or FileChooser value (found from the value itself). */
function patchArtifact(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const proto = Object.getPrototypeOf(value);
  if (!proto || proto === Object.prototype) return value;
  if (typeof (proto as Record<string, unknown>).saveAs === "function" && once(proto)) wrapMethod(proto, "saveAs", withArg(0));
  else if (typeof (proto as Record<string, unknown>).setFiles === "function" && once(proto)) wrapMethod(proto, "setFiles", withArg(0));
  return value;
}

function wrapResult(proto: object, name: string): void {
  const d = Object.getOwnPropertyDescriptor(proto, name);
  if (!d || typeof d.value !== "function") return;
  const original = d.value as AnyFunction;
  Object.defineProperty(proto, name, {
    ...d,
    value: function (this: unknown, ...args: unknown[]): unknown {
      const r = original.apply(this, args);
      return r && typeof (r as PromiseLike<unknown>).then === "function" ? (r as Promise<unknown>).then(patchArtifact) : patchArtifact(r);
    },
  });
}

/** Path expansion on a Page prototype (and, lazily, on Download / FileChooser). */
export function patchPagePaths(proto: object): void {
  if (!once(proto)) return;
  wrapMethod(proto, "screenshot", withOption(0, "path"));
  wrapMethod(proto, "fetch", withOption(1, "saveAs"));
  wrapMethod(proto, "setInputFiles", withArg(1));
  wrapResult(proto, "waitForEvent");
  wrapResult(proto, "waitForFileChooser");
}

const TASK_PATCHED = Symbol.for("wwt.taskPatched");

interface ControlState {
  /** "agent" when the agent may drive the space; "user" while the user has control. */
  control: "agent" | "user";
  /** `ownership` from `listTaskSpaces()` (undefined if the space is gone). */
  ownership: string | undefined;
  spaceId: number | undefined;
}

async function currentOwnership(spaceId: number | undefined): Promise<string | undefined> {
  const list = (globalThis as Record<string, unknown>).listTaskSpaces;
  if (typeof list !== "function" || spaceId === undefined) return undefined;
  try {
    const spaces = (await (list as () => Promise<unknown>)()) as Array<{ id?: unknown; ownership?: unknown }>;
    const entry = Array.isArray(spaces) ? spaces.find((s) => s?.id === spaceId) : undefined;
    return typeof entry?.ownership === "string" ? entry.ownership : undefined;
  } catch {
    return undefined;
  }
}

/** `waitForControl` with a clearer timeout and an opt-in non-throwing form, on a TaskSpace prototype. */
export function patchTaskPrototype(proto: object): void {
  if ((proto as Record<symbol, unknown>)[TASK_PATCHED]) return;
  Object.defineProperty(proto, TASK_PATCHED, { value: true });
  const d = Object.getOwnPropertyDescriptor(proto, "waitForControl");
  if (!d || typeof d.value !== "function") return;
  const original = d.value as AnyFunction;
  Object.defineProperty(proto, "waitForControl", {
    ...d,
    value: async function (this: { spaceId?: unknown; id?: unknown }, options?: unknown): Promise<unknown> {
      let ret = false;
      let opts = options;
      if (options && typeof options === "object" && !Array.isArray(options) && "onTimeout" in options) {
        const { onTimeout, ...rest } = options as Record<string, unknown>;
        if (onTimeout !== "return" && onTimeout !== "throw") throw new TypeError('task.waitForControl: onTimeout must be "return" or "throw"');
        ret = onTimeout === "return";
        opts = rest;
      }
      const raw = typeof this.spaceId === "number" ? this.spaceId : this.id;
      const spaceId = typeof raw === "number" ? raw : undefined;
      try {
        await original.call(this, opts);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (!/^task\.waitForControl timed out after /.test(message)) throw error;
        const ownership = await currentOwnership(spaceId);
        const state: ControlState = { control: "user", ownership, spaceId };
        if (ret) return state;
        const e = new Error(`${message}. ownership: ${ownership ?? "unknown"}. ${userControlGuidance(spaceId)}`, { cause: error }) as Error & ControlState;
        Object.assign(e, state);
        throw e;
      }
      if (ret) return { control: "agent", ownership: await currentOwnership(spaceId), spaceId } satisfies ControlState;
      return undefined;
    },
  });
  patchHandOff(proto);
}

/** How long `task.handOff({ wait: true })` waits for the person to hand back (ms). */
/** How often a hand-off wait checks for control (ms): the person should not wait for the agent to notice. */
export const HANDOFF_POLL_MS = 1000;
export const HANDOFF_WAIT_MS = 15 * 60_000;
/** A progress line while waiting, this often (ms). */
const HANDOFF_PROGRESS_MS = 60_000;

/**
 * `task.handOff({ message, wait })`:
 * - `message`: what the person should do in the browser; shown in the control bar (BrowserTwin UI, not the page).
 * - `wait`: `true` (up to {@link HANDOFF_WAIT_MS}) or a number of ms: after handing over, wait in the same script until
 *   the person hands back (Resume / Ctrl+Shift+Y), with a progress line on stderr every minute; resolves
 *   `{ control, ownership, spaceId }` like `waitForControl({ onTimeout: "return" })`. The agent never takes control
 *   back itself. Without `wait` it resolves right after handing over, as before.
 */
function patchHandOff(proto: object): void {
  const d = Object.getOwnPropertyDescriptor(proto, "handOff");
  if (!d || typeof d.value !== "function") return;
  const original = d.value as AnyFunction;
  Object.defineProperty(proto, "handOff", {
    ...d,
    value: async function (this: { spaceId?: unknown; id?: unknown; waitForControl?: (o: unknown) => Promise<unknown> }, options?: unknown): Promise<unknown> {
      if (options !== undefined && (typeof options !== "object" || options === null || Array.isArray(options))) {
        throw new TypeError("task.handOff: options must be { message?: string, wait?: boolean | number }");
      }
      const { message, wait, ...rest } = (options ?? {}) as { message?: unknown; wait?: unknown };
      const unknown = Object.keys(rest);
      if (unknown.length) throw new TypeError(`task.handOff: unknown option ${unknown[0]} (expected message, wait)`);
      if (message !== undefined && typeof message !== "string") throw new TypeError("task.handOff: message must be a string");
      if (wait !== undefined && typeof wait !== "boolean" && !(typeof wait === "number" && Number.isFinite(wait) && wait > 0)) {
        throw new TypeError("task.handOff: wait must be true or a number of ms");
      }
      setNextHandOffMessage(message?.trim() || undefined);
      let handed: unknown;
      try {
        handed = await original.call(this);
      } finally {
        setNextHandOffMessage(undefined);
      }
      if (!wait) return handed;
      const timeout = wait === true ? HANDOFF_WAIT_MS : (wait as number);
      const raw = typeof this.spaceId === "number" ? this.spaceId : this.id;
      const started = Date.now();
      process.stderr.write(`btwin: waiting for the person to hand task space ${raw} back (Resume or Ctrl+Shift+Y), up to ${Math.round(timeout / 60_000)} min\n`);
      const progress = setInterval(() => process.stderr.write(`btwin: still waiting for the person (${Math.round((Date.now() - started) / 60_000)} min)\n`), HANDOFF_PROGRESS_MS);
      progress.unref?.();
      try {
        return await this.waitForControl?.({ timeout, interval: HANDOFF_POLL_MS, onTimeout: "return" });
      } finally {
        clearInterval(progress);
      }
    },
  });
}
