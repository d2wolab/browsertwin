/**
 * REPL-like globals for scripts: `nodejs` runs scripts in a Node
 * REPL-style scope where built-in modules are available by bare name
 * (`fs`, `path`, `child_process`, …). We install lazy getters for the same names.
 * (`require`, `__dirname`, … are separate: {@link installScriptGlobals}.)
 *
 * @module
 */

import { builtinModules, createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Script } from "node:vm";

/** Names that must never be shadowed by a module getter. */
const KEEP = new Set(["constructor", "process", "console"]);

/**
 * Installs one lazy getter per public built-in module on `target`.
 * Existing own/inherited globals win (e.g. `crypto`, `performance`).
 * @param target Usually `globalThis`.
 * @returns The names installed.
 */
export function installBuiltinGlobals(target: object = globalThis): string[] {
  const installed: string[] = [];
  for (const name of builtinModules) {
    if (name.startsWith("_") || name.includes("/") || KEEP.has(name)) continue;
    if (name in target) continue;
    let cached: unknown;
    let loaded = false;
    Object.defineProperty(target, name, {
      configurable: true,
      enumerable: false,
      get() {
        if (!loaded) {
          cached = process.getBuiltinModule(name);
          loaded = true;
        }
        return cached;
      },
      set(value: unknown) {
        // A script may declare its own variable with the same name.
        Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
      },
    });
    installed.push(name);
  }
  return installed;
}

/**
 * CommonJS-style script globals of `nodejs`:
 * `require` (function, resolves from the cwd), `__dirname` = `"."`, `__filename` = `"[eval]"`,
 * `module` (`id: "[eval]"`, `filename: <cwd>/[eval]`, `paths` = `node_modules` folders from the cwd upward,
 * `exports: {}`) and `exports`. Top-level `await` keeps working (the script itself is still an ES module).
 * Re-run before every script because the cwd changes per run.
 * @param cwd Script working directory.
 * @param target Usually `globalThis`.
 */
export function installScriptGlobals(cwd: string, target: object = globalThis): void {
  const filename = join(cwd, "[eval]");
  const require = createRequire(filename);
  const exports = {};
  const paths: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    paths.push(join(dir, "node_modules"));
    if (dirname(dir) === dir) break;
  }
  const module = { id: "[eval]", path: ".", exports, filename, loaded: false, children: [] as unknown[], paths, require };
  const define = (name: string, value: unknown): void => {
    Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
  };
  define("require", require);
  define("__dirname", ".");
  define("__filename", "[eval]");
  define("module", module);
  define("exports", exports);
}

/**
 * Picks the script format the way Node `--eval` does: source that compiles as a
 * CommonJS function body is a CommonJS script (with `require`, `module`, …), source with
 * top-level `await` or `import`/`export` is an ES module without them (`typeof require`
 * is `undefined`, `typeof module` is the built-in `module` function, `import` works).
 * Not replicated: Node's "both __dirname and top-level await" ReferenceError text, and `var`/`function`
 * declarations becoming globals in CommonJS scripts.
 * @param source Script text.
 */
export function isCommonJsCompatible(source: string): boolean {
  try {
    new Script(`(function (exports, require, module, __filename, __dirname) {${source}\n})`, { filename: "[eval]" });
    return true;
  } catch {
    return false;
  }
}
