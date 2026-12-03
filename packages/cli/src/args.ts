/**
 * Command line parsing. Pure: no I/O.
 *
 * @module
 */

import { SESSION_ID_PATTERN, SESSION_TIMEOUT_MS } from "@wwt/protocol/ipc";
import { SERVER_NAME_PATTERN } from "@wwt/protocol/paths";

/** A parsed invocation. */
export type ParsedCommand =
  | { kind: "help"; topic?: string }
  | { kind: "version" }
  | { kind: "wait-control"; spaceId: number; timeoutMin: number; help?: boolean }
  | { kind: "listen"; timeoutMin: number; help?: boolean }
  | { kind: "nodejs"; source?: { kind: "text"; text: string } | { kind: "stdin" }; sdkPath?: string; session?: string; newSession?: boolean; timeoutMs?: number; restricted?: boolean; help?: boolean }
  | { kind: "skill"; sdkPath?: string; help?: boolean }
  | { kind: "import"; argv: string[]; help?: boolean }
  | { kind: "upgrade"; args: string[]; help?: boolean }
  | { kind: "window"; action: string; args: string[]; help?: boolean }
  | { kind: "rules"; args: string[] }
  | { kind: "profile"; action: string; args: string[]; help?: boolean }
  | { kind: "setup"; args: string[]; help?: boolean }
  | { kind: "mcp"; help?: boolean }
  | { kind: "usage-error"; message: string; showUsage: boolean }
  | { kind: "unknown"; command: string };

/** Result of {@link parseArgs}. */
export interface ParsedArgs {
  /** `--server-name`, validated. */
  serverName?: string;
  /** Command. */
  command: ParsedCommand;
}

const USAGE_ERROR = (message: string, showUsage = false): ParsedCommand => ({ kind: "usage-error", message, showUsage });

/**
 * Takes the value of an option that may be `--name value` or `--name=value`.
 * @returns [value, consumedExtra] or undefined when the value is missing.
 */
function optionValue(argv: string[], index: number, name: string): { value: string; next: number } | undefined {
  const token = argv[index];
  if (token.startsWith(`${name}=`)) return { value: token.slice(name.length + 1), next: index + 1 };
  if (index + 1 >= argv.length) return undefined;
  return { value: argv[index + 1], next: index + 2 };
}

function parseNodejs(args: string[]): ParsedCommand {
  let eval_: string | undefined;
  let evalSeen = false;
  const positional: string[] = [];
  let sdkPath: string | undefined;
  let session: string | undefined;
  let newSession = false;
  let timeoutRaw: string | undefined;
  let help = false;
  let restricted = false;
  for (let i = 0; i < args.length; ) {
    const token = args[i];
    if (token === "-e" || token === "--eval" || token.startsWith("--eval=")) {
      const got = token === "-e" || token === "--eval" ? (i + 1 < args.length ? { value: args[i + 1], next: i + 2 } : undefined) : { value: token.slice("--eval=".length), next: i + 1 };
      if (!got) return USAGE_ERROR("--eval needs a value: the script to run", true);
      if (evalSeen) return USAGE_ERROR("--eval was given more than once: pass one script", true);
      evalSeen = true;
      eval_ = got.value;
      i = got.next;
    } else if (token === "--sdk-path" || token.startsWith("--sdk-path=")) {
      const got = optionValue(args, i, "--sdk-path");
      if (!got) return USAGE_ERROR("--sdk-path needs a value: the SDK file to load", true);
      sdkPath = got.value;
      i = got.next;
    } else if (token === "--session" || token.startsWith("--session=")) {
      const got = optionValue(args, i, "--session");
      if (!got) return USAGE_ERROR("--session needs a value: a session id", true);
      session = got.value;
      i = got.next;
    } else if (token === "--new-session") {
      newSession = true;
      i += 1;
    } else if (token === "--timeout-ms" || token.startsWith("--timeout-ms=")) {
      const got = optionValue(args, i, "--timeout-ms");
      if (!got) return USAGE_ERROR("--timeout-ms needs a value: milliseconds", true);
      timeoutRaw = got.value;
      i = got.next;
    } else if (token === "--help" || token === "-h") {
      help = true;
      i += 1;
    } else if (token === "--restricted") {
      // BrowserTwin: restricted Node.js process (used by `btwin mcp`; see RunRequest.restricted).
      restricted = true;
      i += 1;
    } else {
      // Every other token (even `--zzz`) is script text, not an option.
      positional.push(token);
      i += 1;
    }
  }
  if (help) return { kind: "nodejs", help: true };
  if (positional.length + (evalSeen ? 1 : 0) > 1) return USAGE_ERROR("`btwin nodejs` runs one script: give -e/--eval or one positional argument, not both or several");
  if (session !== undefined && !SESSION_ID_PATTERN.test(session)) {
    return USAGE_ERROR(`invalid --session value ${JSON.stringify(session)}: a session id is 1 to 64 characters (a-z, 0-9, -) and starts with a letter or digit`);
  }
  if (newSession && session !== undefined) return USAGE_ERROR("--new-session cannot be used with --session: --new-session starts a session, --session <id> continues one");
  let timeoutMs: number | undefined;
  if (timeoutRaw !== undefined) {
    if (session === undefined && !newSession) return USAGE_ERROR("--timeout-ms needs --session (it limits each script of a session)");
    const n = Number(timeoutRaw);
    if (!/^\d+$/.test(timeoutRaw) || n < SESSION_TIMEOUT_MS.min || n > SESSION_TIMEOUT_MS.max) {
      return USAGE_ERROR(`invalid --timeout-ms value ${JSON.stringify(timeoutRaw)}: give milliseconds from ${SESSION_TIMEOUT_MS.min} to ${SESSION_TIMEOUT_MS.max}`);
    }
    timeoutMs = n;
  }
  let source: { kind: "text"; text: string } | { kind: "stdin" } | undefined;
  if (eval_ !== undefined) source = { kind: "text", text: eval_ };
  else if (positional.length > 0) source = { kind: "text", text: positional.join("\n") };
  else source = { kind: "stdin" };
  return { kind: "nodejs", source, sdkPath, session, ...(newSession ? { newSession: true } : {}), timeoutMs, ...(restricted ? { restricted: true } : {}) };
}

/**
 * Parses `process.argv.slice(2)`.
 * @param argv Arguments after the executable.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  let serverName: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--server-name=")) {
      serverName = token.slice("--server-name=".length);
      if (!SERVER_NAME_PATTERN.test(serverName)) return { command: USAGE_ERROR("invalid --server-name value: a name is 1 to 64 characters (a-z, 0-9, -) and starts with a letter or digit") };
    } else if (token === "--server-name") {
      return { command: USAGE_ERROR("invalid --server-name value: write it as --server-name=<name>") };
    } else {
      rest.push(token);
    }
  }
  const [command, ...args] = rest;
  if (command === undefined) return { serverName, command: USAGE_ERROR("", true) };
  if (command === "--help" || command === "-h") return { serverName, command: { kind: "help" } };
  if (command === "--version" || command === "-v") return { serverName, command: { kind: "version" } };
  switch (command) {
    case "help":
      return { serverName, command: { kind: "help", topic: args[0] } };
    case "nodejs":
      return { serverName, command: parseNodejs(args) };
    case "skill": {
      if (args.includes("--help") || args.includes("-h")) return { serverName, command: { kind: "skill", help: true } };
      let sdkPath: string | undefined;
      for (let i = 0; i < args.length; ) {
        const token = args[i];
        if (token === "--sdk-path" || token.startsWith("--sdk-path=")) {
          const got = optionValue(args, i, "--sdk-path");
          if (!got) return { serverName, command: USAGE_ERROR("--sdk-path needs a value: the SDK file to load", true) };
          sdkPath = got.value;
          i = got.next;
        } else {
          return { serverName, command: USAGE_ERROR(`unknown argument '${token}'`, true) };
        }
      }
      return { serverName, command: { kind: "skill", sdkPath } };
    }
    case "import":
      return { serverName, command: { kind: "import", argv: args, help: args.includes("--help") || args.includes("-h") } };
    case "upgrade":
      return { serverName, command: { kind: "upgrade", args, help: args.includes("--help") || args.includes("-h") } };
    case "rules":
      return { serverName, command: { kind: "rules", args } };
    case "listen": {
      if (args.includes("--help") || args.includes("-h")) return { serverName, command: { kind: "listen", timeoutMin: 0, help: true } };
      let timeoutMin = 30;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "--timeout" || a.startsWith("--timeout=")) {
          const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[++i];
          const n = Number(v);
          if (!(n > 0 && n <= 24 * 60)) return { serverName, command: USAGE_ERROR("--timeout takes minutes (1–1440)", true) };
          timeoutMin = n;
        } else return { serverName, command: USAGE_ERROR(`unknown argument '${a}'`, true) };
      }
      return { serverName, command: { kind: "listen", timeoutMin } };
    }
    case "wait-control": {
      if (args.includes("--help") || args.includes("-h")) return { serverName, command: { kind: "wait-control", spaceId: 0, timeoutMin: 0, help: true } };
      let timeoutMin = 15;
      let spaceId: number | undefined;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "--timeout" || a.startsWith("--timeout=")) {
          const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[++i];
          const n = Number(v);
          if (!(n > 0 && n <= 24 * 60)) return { serverName, command: USAGE_ERROR("--timeout takes minutes (1–1440)", true) };
          timeoutMin = n;
        } else if (/^\d+$/.test(a) && spaceId === undefined) spaceId = Number(a);
        else return { serverName, command: USAGE_ERROR(`unknown argument '${a}'`, true) };
      }
      if (spaceId === undefined) return { serverName, command: USAGE_ERROR("wait-control needs a task space id: wait-control <spaceId> [--timeout <minutes>]", true) };
      return { serverName, command: { kind: "wait-control", spaceId, timeoutMin } };
    }
    case "window":
      return { serverName, command: { kind: "window", action: args[0] ?? "", args: args.slice(1), help: args.includes("--help") || args.includes("-h") } };
    case "setup":
      return { serverName, command: { kind: "setup", args, help: args.includes("--help") || args.includes("-h") } };
    case "profile":
      return { serverName, command: { kind: "profile", action: args[0] ?? "", args: args.slice(1), help: args.includes("--help") || args.includes("-h") } };
    case "mcp":
      if (args.includes("--help") || args.includes("-h")) return { serverName, command: { kind: "mcp", help: true } };
      if (args.length > 0) return { serverName, command: USAGE_ERROR(`unknown argument '${args[0]}'`) };
      return { serverName, command: { kind: "mcp" } };
    default:
      return { serverName, command: { kind: "unknown", command } };
  }
}
