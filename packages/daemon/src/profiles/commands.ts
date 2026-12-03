/**
 * CLI command handlers: `setup`, `profile.retention`, `profile.delete`, and the
 * `import` handler. They plug into `runner.commands` / `runner.importHandler`
 * (see {@link createProfileCommands}); the output goes to the terminal through `CommandIo`.
 *
 * @module
 */

import type { ImportBrowser, ProfileRetention } from "@wwt/protocol/profile";
import { pickLocale, retentionNotice, securityNotice, signinSteps, type NoticeLocale } from "@wwt/profile";
import type { CommandHandler, CommandIo } from "../runner/service.js";
import type { ProfilesService, ProfilesStore } from "./service.js";

/** Default wait of `setup` for the user to sign in. */
export const SETUP_DEFAULT_TIMEOUT_S = 900;

/** Parsed `setup` arguments. */
export interface SetupArgs {
  profile?: string;
  sites: string[];
  retention?: ProfileRetention;
  wait: boolean;
  timeoutS: number;
  lang?: NoticeLocale;
}

/** Parses `btwin setup` options. Returns an error string for bad input. */
export function parseSetupArgs(argv: readonly string[]): SetupArgs | string {
  const out: SetupArgs = { sites: [], wait: true, timeoutS: SETUP_DEFAULT_TIMEOUT_S };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string | undefined => argv[++i];
    if (a === "--profile") {
      const v = value();
      if (!v || v.startsWith("--")) return "--profile needs a profile id";
      out.profile = v;
    } else if (a === "--sites") {
      const v = value();
      if (!v || v.startsWith("--")) return "--sites needs a comma separated list of https:// URLs";
      for (const s of v.split(",").map((x) => x.trim()).filter(Boolean)) {
        if (!/^https?:\/\/\S+$/i.test(s)) return `not a http(s) URL: ${s}`;
        out.sites.push(s);
      }
    } else if (a === "--retention") {
      const v = value();
      if (v === "keep") out.retention = "keep";
      else if (v === "deleteOnUninstall" || v === "delete") out.retention = "deleteOnUninstall";
      else return "--retention takes keep or deleteOnUninstall";
    } else if (a === "--no-wait") {
      out.wait = false;
    } else if (a === "--timeout") {
      const n = Number(value());
      if (!Number.isFinite(n) || n < 1 || n > 86_400) return "--timeout takes seconds (1-86400)";
      out.timeoutS = Math.floor(n);
    } else if (a === "--lang") {
      const v = value();
      if (v !== "ko" && v !== "en") return "--lang takes ko or en";
      out.lang = v;
    } else {
      return `unknown option ${a}`;
    }
  }
  return out;
}

const line = (io: CommandIo, lines: readonly string[]): void => io.stdout(lines.join("\n") + "\n");

/** `setup` handler. */
export function setupCommand(service: ProfilesService, store: ProfilesStore, env: Readonly<Record<string, string | undefined>> = process.env): CommandHandler {
  return async (args, io) => {
    const argv = Array.isArray(args.argv) ? (args.argv as unknown[]).map(String) : [];
    const parsed = parseSetupArgs(argv);
    if (typeof parsed === "string") {
      io.stderr(`error: ${parsed}\nusage: btwin setup [--profile <id>] [--sites a,b] [--retention keep|deleteOnUninstall] [--no-wait] [--timeout <sec>] [--lang ko|en]\n`);
      return 2;
    }
    const locale = parsed.lang ?? pickLocale(env);
    try {
      if (parsed.retention) await store.setRetention(parsed.retention);
      const current = await store.retention();
      line(io, [...securityNotice(locale), "", ...retentionNotice(locale, current), ""]);
      const started = await service.startSetup({ profileId: parsed.profile, sites: parsed.sites });
      line(io, [...signinSteps(locale, parsed.sites.length > 0), ""]);
      io.stdout(`profile: ${started.profileId}  window(space): ${started.spaceId}\n`);
      if (!parsed.wait) {
        io.stdout(locale === "ko" ? "로그인은 창에서 계속하세요. 판정을 기다리지 않고 종료합니다.\n" : "Keep signing in in the window. Not waiting for completion.\n");
        return 0;
      }
      io.stdout(locale === "ko" ? `로그인 완료를 최대 ${parsed.timeoutS}초 기다립니다(Ctrl+C로 중단해도 창은 그대로 남습니다)...\n` : `Waiting up to ${parsed.timeoutS}s for sign-in (Ctrl+C is safe; the window stays)...\n`);
      const done = await service.waitForSetup(started.profileId, parsed.timeoutS * 1000);
      if (done) {
        io.stdout(locale === "ko" ? "로그인이 확인되었습니다. 설정 창은 그대로 둡니다.\n" : "Sign-in detected. The settings window stays open for you.\n");
        return 0;
      }
      io.stderr(locale === "ko" ? "아직 로그인이 확인되지 않았습니다. 로그인한 뒤 `btwin setup`을 다시 실행해 상태를 확인할 수 있습니다.\n" : "Sign-in not detected yet. Finish signing in, then run `btwin setup` again to re-check.\n");
      return 1;
    } catch (err) {
      io.stderr(`error: ${(err as Error).message}\n`);
      return 1;
    }
  };
}

/** `profile.retention` handler: args `{value?: "keep"|"delete"|"deleteOnUninstall"}`. */
export function retentionCommand(service: ProfilesService, store: ProfilesStore): CommandHandler {
  return async (args, io) => {
    try {
      const v = args.value;
      if (v === undefined) {
        io.stdout(`${await store.retention()}\n`);
        return 0;
      }
      const mode: ProfileRetention | undefined = v === "keep" ? "keep" : v === "delete" || v === "deleteOnUninstall" ? "deleteOnUninstall" : undefined;
      if (!mode) {
        io.stderr("error: retention takes keep or delete\n");
        return 2;
      }
      const { retention } = await service.setRetention(mode);
      io.stdout(`retention: ${retention}\n`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${(err as Error).message}\n`);
      return 1;
    }
  };
}

/** `profile.delete` handler: args `{profileId, backup?}`. */
export function deleteCommand(service: ProfilesService): CommandHandler {
  return async (args, io) => {
    const id = typeof args.profileId === "string" ? args.profileId : "";
    if (!id) {
      io.stderr("error: profile delete needs a profile id\n");
      return 2;
    }
    try {
      const res = await service.remove(id, args.backup === true);
      io.stdout(`deleted profile ${id}\n`);
      if (res.backupPath) io.stdout(`backup: ${res.backupPath}\n`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${(err as Error).message}\n`);
      return 1;
    }
  };
}

/** One parsed `--browser` block of `import`. */
export interface ImportBlock {
  browser: ImportBrowser;
  profiles: string[];
  dataPath?: string;
}

/** Parsed `import` arguments. */
export interface ImportArgs {
  list: boolean;
  blocks: ImportBlock[];
  clearExisting: boolean;
}

const SUPPORTED_IMPORT: readonly string[] = ["chrome", "edge"];

/** Parses `btwin import` argv (SDK flag shapes). Returns an error string for bad input. */
export function parseImportArgs(argv: readonly string[]): ImportArgs | string {
  const out: ImportArgs = { list: false, blocks: [], clearExisting: false };
  if (argv[0] === "list") {
    if (argv.length > 1) return "import list takes no arguments";
    out.list = true;
    return out;
  }
  let cur: ImportBlock | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--browser") {
      const b = argv[++i];
      if (!b || b.startsWith("--")) return "--browser needs a browser name";
      if (!SUPPORTED_IMPORT.includes(b)) return `browser ${JSON.stringify(b)} is not supported (chrome, edge)`;
      cur = { browser: b as ImportBrowser, profiles: [] };
      out.blocks.push(cur);
    } else if (a === "--profile") {
      if (!cur) return "--profile must follow --browser";
      while (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) cur.profiles.push(argv[++i]!);
      if (cur.profiles.length === 0) return "--profile needs a directory name";
    } else if (a === "--data-path") {
      const v = argv[++i];
      if (!cur) return "--data-path must follow --browser";
      if (!v || v.startsWith("--")) return "--data-path needs a directory";
      cur.dataPath = v;
    } else if (a === "--clear-existing-profiles") {
      out.clearExisting = true;
    } else if (a === "--no-default") {
      /* accepted for SDK compatibility; nothing to do */
    } else {
      return `unknown option ${a}`;
    }
  }
  if (out.blocks.length === 0) return "import needs `list` or --browser <browser>";
  return out;
}

/** `import` handler (non-secret data only). */
export function importHandler(store: ProfilesStore): (argv: string[], io: CommandIo) => Promise<number> {
  return async (argv, io) => {
    const parsed = parseImportArgs(argv);
    if (typeof parsed === "string") {
      io.stderr(`error: ${parsed}\n`);
      return 2;
    }
    try {
      if (parsed.list) {
        for (const browser of SUPPORTED_IMPORT as ImportBrowser[]) {
          const info = store.listImportSources(browser);
          if (!info.dataFolderFound) {
            io.stdout(`${browser}: not found\n`);
            continue;
          }
          io.stdout(`${browser}:${info.running ? " (running: close it before importing)" : ""}\n`);
          for (const p of info.profiles) io.stdout(`  ${p.folder}${p.lastUsed ? "  (last used)" : ""}\n`);
        }
        io.stdout("Only bookmarks, a few settings and the extension list are imported. Passwords and cookies are not. Sign in to your Chrome account in the dedicated window (btwin setup) to sync them.\n");
        return 0;
      }
      let code = 0;
      for (const block of parsed.blocks) {
        const [first, ...rest] = block.profiles;
        const res = await store.importFrom(
          { browser: block.browser, profile: first, dataPath: block.dataPath },
          { clearExisting: parsed.clearExisting },
        );
        io.stdout(`${block.browser}: imported ${res.imported.length ? res.imported.join(", ") : "nothing"} into profile ${res.profileId}\n`);
        for (const s of res.skipped) io.stdout(`  skipped ${s.part}: ${s.reason}\n`);
        if (rest.length) io.stdout(`  only the first profile (${first}) is imported into one dedicated profile; skipped: ${rest.join(", ")}\n`);
        if (res.extensionIds.length) {
          io.stdout(`  extensions to install from the Web Store (${res.extensionIds.length}):\n`);
          for (const id of res.extensionIds) io.stdout(`    https://chromewebstore.google.com/detail/${id}\n`);
        }
        if (res.imported.length === 0 && res.skipped.length > 0) code = 1;
      }
      return code;
    } catch (err) {
      io.stderr(`error: ${(err as Error).message}\n`);
      return 1;
    }
  };
}

/** Handlers for `runner.commands` and `runner.importHandler`. */
export function createProfileCommands(service: ProfilesService, store: ProfilesStore, env?: Readonly<Record<string, string | undefined>>) {
  return {
    commands: {
      setup: setupCommand(service, store, env),
      "profile.retention": retentionCommand(service, store),
      "profile.delete": deleteCommand(service),
    } satisfies Record<string, CommandHandler>,
    importHandler: importHandler(store),
  };
}
