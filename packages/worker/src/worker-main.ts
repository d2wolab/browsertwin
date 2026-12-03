/**
 * Script process main. Forked by the daemon with an IPC channel
 * (`serialization: 'advanced'`). Warm-up: Node boot, builtin globals, SdkProxy,
 * default SDK import (first `installSdk`). On `runScript`: stream mode
 * re-installs the SDK with a streaming `cliLog` (public option,
 * `BTWIN_WRAPPED` prevents double wrapping), runs the script, reports `runDone`.
 *
 * @module
 */

import { makeChannel } from "./channel.js";
import { readFileSync, writeSync } from "node:fs";
import { READ_PROBE_TIMEOUT_MS, setReadProbeSource } from "./augment/read-probe.js";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";

import { NAMES, WORKER_ENV, WORKER_RPC_PROTO, applyEnvAliases } from "@wwt/protocol";
import type { DaemonToWorker, RunScriptMessage, WorkerToDaemon } from "@wwt/protocol";

import { installBuiltinGlobals, installScriptGlobals, isCommonJsCompatible } from "./builtins.js";
import { createSdkProxy } from "./sdk-proxy.js";
import type { SdkProxyHandle } from "./sdk-proxy.js";
import { configureSettle, configureSnapshotDelta, installPageAugment, setGuideTopicsDir, setActionHintSource, setPageProbeSource, setSpaceOwnersSource } from "./augment/index.js";
import { formatScriptError, syntaxMessage } from "./diagnostics.js";

/** The slice of `process` the worker uses (replaceable in tests). */
export interface WorkerProcess {
  send?(message: WorkerToDaemon, callback?: (error: Error | null) => void): boolean;
  on(event: "message", listener: (message: DaemonToWorker) => void): unknown;
  channel?: { ref(): void; unref(): void };
}

/** Options of {@link startWorker}. */
export interface StartWorkerOptions {
  /** Process-like object (default: the real `process`). */
  proc?: WorkerProcess;
  /** SDK `index.js` to import during warm-up. */
  sdkPath?: string;
  /** Output mode for runs; default from `WWT_OUTPUT` (`buffered`) else `stream`. */
  output?: "stream" | "buffered";
}

/** Returned by {@link startWorker}. */
export interface WorkerHandle {
  /** SdkProxy of this process. */
  proxy: SdkProxyHandle;
  /** Resolves after `workerReady` was sent. */
  ready: Promise<void>;
}

type SdkModule = {
  installSdk?: (target: object, options?: Record<string, unknown>) => unknown;
  disposeSdk?: () => Promise<void>;
};

/** Written to stdout after the last byte of a one-shot run (the daemon strips it). */
export const STDOUT_FENCE = "\u0000wwt-fence\u0000";

interface ActiveRun {
  runId: string;
}

/** `console.log()`-style rendering of a session's last expression, but never truncated. */
export function formatSessionValue(value: unknown): string {
  if (typeof value === "string") return value;
  return inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null, breakLength: Infinity, compact: 3 });
}

/**
 * Boots the worker. Returns once the message listener is installed; `ready`
 * resolves after the SDK was imported and `workerReady` was sent.
 * @param options See {@link StartWorkerOptions}.
 */
export function startWorker(options: StartWorkerOptions = {}): WorkerHandle {
  if (!options.proc) applyEnvAliases(process.env); // BTWIN_* -> WWT_* for scripts and the SDK layer
  const proc: WorkerProcess = options.proc ?? (process as unknown as WorkerProcess);
  const mode: "stream" | "buffered" = options.output ?? (process.env[WORKER_ENV.output] === "buffered" ? "buffered" : "stream");
  const send = (message: WorkerToDaemon): void => {
    proc.send?.(message);
  };

  let pendingCalls = 0;
  const proxy = createSdkProxy(
    {
      send(message) {
        if (message.type === "sdkCall") setPending(++pendingCalls);
        send(message);
      },
    },
    { notice: (line) => emit("stdout", `${line}\n`) },
  );
  // Keep the loop alive only while a host call is outstanding (otherwise a drained
  // script could never be detected through `beforeExit`, with the IPC channel ref'd).
  const trackedHandle = proxy.handleMessage.bind(proxy);
  proxy.handleMessage = (message) => {
    if (message.type === "sdkResult" || message.type === "sdkReject") setPending(Math.max(0, --pendingCalls));
    return trackedHandle(message);
  };
  let runActive = false;
  function setPending(count: number): void {
    pendingCalls = count;
    if (!runActive || !proc.channel) return;
    if (count > 0) proc.channel.ref();
    else proc.channel.unref();
  }

  // "What covers it" hints for "not visible" errors (obstruction.ts in the daemon): own ids, 500 ms at most.
  let nextHintId = 1;
  const hintWaiters = new Map<number, (v: { text?: string; at?: number } | undefined) => void>();
  setActionHintSource(
    () =>
      new Promise((resolve) => {
        if (!proc.send) return resolve(undefined);
        const callId = nextHintId++;
        const timer = setTimeout(() => {
          hintWaiters.delete(callId);
          resolve(undefined);
        }, 500);
        hintWaiters.set(callId, (v) => {
          clearTimeout(timer);
          resolve(v);
        });
        send({ type: "actionHint", callId });
      }),
  );

  // Spaces this run's agent made, for `taskSpace("<name>")` (space-names.ts): own ids, 2 s at most.
  let nextOwnersId = 1;
  const ownersWaiters = new Map<number, (v: { id: number; name: string }[] | undefined) => void>();
  setSpaceOwnersSource(
    () =>
      new Promise((resolve) => {
        if (!proc.send) return resolve(undefined);
        const callId = nextOwnersId++;
        // The daemon always answers, but on Windows only after it has read the process table through PowerShell
        // (0.5–2 s idle, up to 6 s with six lookups at once; bounded by its own 15 s limit, two tries, two reads).
        // With 2 s here the answer came too late about once per E2E run and 34 of 36 times under load: the script
        // then saw no space of its own and opened "<name> (2)". Other platforms read `ps` in milliseconds.
        const timer = setTimeout(() => {
          ownersWaiters.delete(callId);
          resolve(undefined);
        }, process.platform === "win32" ? 65_000 : 2000);
        ownersWaiters.set(callId, (v) => {
          clearTimeout(timer);
          resolve(v);
        });
        send({ type: "spaceOwners", callId });
      }),
  );

  // Read-only page probes of the change report (action-diff.ts) in the daemon's isolated world: own ids, 400 ms at
  // most; counted as a pending host call so the script is not taken for finished while one is out.
  let nextProbeId = 1;
  const probeWaiters = new Map<number, (v: { value?: unknown; error?: string }) => void>();
  setPageProbeSource(
    (targetId, probe) =>
      new Promise((resolve) => {
        if (!proc.send) return resolve(undefined);
        const callId = nextProbeId++;
        setPending(++pendingCalls);
        const done = (v: { value?: unknown; error?: string } | undefined): void => {
          if (!probeWaiters.delete(callId)) return;
          clearTimeout(timer);
          setPending(Math.max(0, --pendingCalls));
          resolve(v && !v.error ? v.value : undefined);
        };
        const timer = setTimeout(() => done(undefined), 400);
        probeWaiters.set(callId, done);
        send({ type: "pageProbe", callId, targetId, probe });
      }),
  );
  // Read probes with arguments (page.readTables / readPairs, the MCP light read): same IPC call, longer wait, the
  // daemon's error is passed on.
  setReadProbeSource(
    (targetId, probe, args) =>
      new Promise((resolve) => {
        if (!proc.send) return resolve({ error: "no daemon connection" });
        const callId = nextProbeId++;
        setPending(++pendingCalls);
        const done = (v: { value?: unknown; error?: string }): void => {
          if (!probeWaiters.delete(callId)) return;
          clearTimeout(timer);
          setPending(Math.max(0, --pendingCalls));
          resolve(v.error ? { error: v.error } : { value: v.value });
        };
        const timer = setTimeout(() => done({ error: `the page did not answer within ${READ_PROBE_TIMEOUT_MS / 1000} s` }), READ_PROBE_TIMEOUT_MS);
        probeWaiters.set(callId, done);
        send({ type: "pageProbe", callId, targetId, probe, args });
      }),
  );

  // Why control is with the person when it is the extension's doing: 1 s at most.
  let nextNoteId = 1;
  const noteWaiters = new Map<number, (text: string | undefined) => void>();
  const askControlNote = (spaceId: number | undefined): Promise<string | undefined> =>
    new Promise((resolve) => {
      if (!proc.send || spaceId === undefined) return resolve(undefined);
      const callId = nextNoteId++;
      const timer = setTimeout(() => {
        noteWaiters.delete(callId);
        resolve(undefined);
      }, 1000);
      noteWaiters.set(callId, (text) => {
        clearTimeout(timer);
        resolve(text);
      });
      send({ type: "controlNote", callId, spaceId });
    });

  // `channel`: own ids; a receive that waits counts as a pending host call.
  let nextChannelId = 1;
  const channelWaiters = new Map<number, (v: { value?: unknown; error?: string }) => void>();
  const channel = makeChannel(
    (request) =>
      new Promise((resolve, reject) => {
        if (!proc.send) return reject(new Error("channel: no daemon connection"));
        const callId = nextChannelId++;
        setPending(++pendingCalls);
        channelWaiters.set(callId, (v) => {
          channelWaiters.delete(callId);
          setPending(Math.max(0, --pendingCalls));
          if (v.error) reject(new Error(`channel: ${v.error}`));
          else resolve(v.value);
        });
        send({ type: "channel", callId, request });
      }),
  );
  if (!("channel" in globalThis)) {
    // A script may declare its own `channel`.
    Object.defineProperty(globalThis, "channel", { value: channel, writable: true, configurable: true, enumerable: false });
  }

  if (!("configureSnapshotDelta" in globalThis)) {
    // whether a plain page.snapshot() is a delta snapshot in this script (`configureSnapshotDelta({ on, fullEvery })`).
    Object.defineProperty(globalThis, "configureSnapshotDelta", { value: configureSnapshotDelta, writable: true, configurable: true, enumerable: false });
  }
  if (!("configureSettle" in globalThis)) {
    // smart settle settings of this script (`configureSettle({ smart, quietMs, capMs, ignoreHosts })`).
    Object.defineProperty(globalThis, "configureSettle", { value: configureSettle, writable: true, configurable: true, enumerable: false });
  }

  installBuiltinGlobals();
  (globalThis as Record<string, unknown>).btwinRuntime = proxy.runtime;

  let sdk: SdkModule | undefined;
  let streamInstalled = false;
  let active: ActiveRun | undefined;
  let session: { id: string; server: unknown } | undefined;
  let busy = false;
  const queue: RunScriptMessage[] = [];

  // Output: everything the script and the SDK print goes through runOutput (ordered with runDone).
  const writeStdout = process.stdout.write.bind(process.stdout);
  const writeStderr = process.stderr.write.bind(process.stderr);
  const emit = (stream: "stdout" | "stderr", chunk: string): void => {
    if (!active) {
      (stream === "stdout" ? writeStdout : writeStderr)(chunk);
      return;
    }
    send({ type: "runOutput", runId: active.runId, stream, chunk });
  };
  const patchWrite = (stream: "stdout" | "stderr") => (chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    emit(stream, text);
    const cb = typeof encoding === "function" ? encoding : callback;
    if (typeof cb === "function") (cb as () => void)();
    return true;
  };
  process.stdout.write = patchWrite("stdout") as typeof process.stdout.write;
  process.stderr.write = patchWrite("stderr") as typeof process.stderr.write;

  const cliLog = (...args: unknown[]): void => {
    emit("stdout", `${args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 6, breakLength: Infinity, compact: true }))).join(" ")}\n`);
  };

  const ready = (async () => {
    if (options.sdkPath) {
      // Stream mode: `getBrowserVersion` appears only at run start so the update notice
      // (printed by installSdk) is emitted once, into the run's stream.
      const version = proxy.runtime.getBrowserVersion;
      if (mode === "stream") delete proxy.runtime.getBrowserVersion;
      try {
        sdk = (await import(pathToFileURL(options.sdkPath).href)) as SdkModule;
      } catch (error) {
        // e.g. a bad --sdk-path: show Node's own error (ERR_MODULE_NOT_FOUND …) and stop.
        writeStderr(`${(error as Error)?.stack ?? String(error)}
`, () => process.exit(1));
        return;
      }
      if (mode === "stream") proxy.runtime.getBrowserVersion = version;
      setGuideTopicsDir(join(dirname(options.sdkPath), NAMES.skill, "topics"));
      installPageAugment(globalThis);
    }
    send({ type: "workerReady", proto: WORKER_RPC_PROTO, pid: process.pid, sdkPath: options.sdkPath });
  })();

  async function execute(message: RunScriptMessage): Promise<void> {
    active = { runId: message.runId };
    runActive = true;
    let code = 0;
    let errorInfo: { message: string; stack?: string; error_code?: string } | undefined;
    try {
      await ready;
      try {
        process.chdir(message.cwd);
      } catch {
        // keep the previous cwd
      }
      // CommonJS-style scripts (and --session REPL input) get require/module/…; ES-module scripts do not.
      if (message.session || isCommonJsCompatible(sourceOf(message) ?? "")) installScriptGlobals(process.cwd());
      process.argv = [process.argv[0], message.file, ...message.argv];
      if (mode === "stream" && !streamInstalled && sdk?.installSdk) {
        streamInstalled = true;
        sdk.installSdk(globalThis, { cliLog });
        installPageAugment(globalThis); // installSdk redefined the helpers
      }
      if (message.session) {
        await runSession(message);
      } else {
        await import(`${pathToFileURL(message.file).href}?run=${encodeURIComponent(message.runId)}`);
      }
    } catch (error) {
      code = 1;
      const gateNote = (error as { error_code?: unknown } | undefined)?.error_code === "BTWIN_TASK_SPACE_USER_IN_CONTROL" ? await askControlNote(proxy.selectedSpace()) : undefined;
      emit("stderr", `${formatScriptError(error, message.file, sourceOf(message), proxy.selectedSpace(), message.session, gateNote)}\n`);
      const e = error as { message?: unknown; stack?: unknown; error_code?: unknown };
      errorInfo = {
        message: String(e?.message ?? error),
        stack: typeof e?.stack === "string" ? e.stack : undefined,
        error_code: typeof e?.error_code === "string" ? e.error_code : undefined,
      };
    }
    if (message.session) {
      finish(message, code, errorInfo);
      return;
    }
    // One-shot: wait for the loop to drain (timers etc.), then report and exit.
    proc.channel?.unref();
    if (pendingCalls > 0) proc.channel?.ref();
    await new Promise<void>((resolve) => process.once("beforeExit", () => resolve()));
    process.exitCode = code;
    const done: WorkerToDaemon = { type: "runDone", runId: message.runId, code, ...(errorInfo ? { error: errorInfo } : {}) };
    active = undefined;
    // Fence: marks the end of everything written to fd 1 (SDK exit flush included), so the daemon can
    // finish the run without waiting for the process to be torn down.
    try {
      writeSync(1, STDOUT_FENCE);
    } catch {
      // pipe gone; the daemon falls back to the exit event
    }
    proc.send?.(done, () => process.exit(code));
  }

  function finish(message: RunScriptMessage, code: number, errorInfo?: { message: string; stack?: string; error_code?: string }): void {
    active = undefined;
    runActive = false;
    proc.channel?.ref();
    send({ type: "runDone", runId: message.runId, code, ...(errorInfo ? { error: errorInfo } : {}) });
    busy = false;
    const next = queue.shift();
    if (next) void pump(next);
  }

  function sourceOf(message: RunScriptMessage): string | undefined {
    try {
      return readFileSync(message.file, "utf8");
    } catch {
      return undefined;
    }
  }

  interface SessionRepl {
    eval: (...a: unknown[]) => void;
    context: object;
    /** Node <= 24: the REPL runs user code in a domain and its errors arrive here. Gone in Node 26. */
    _domain?: { prependListener(event: string, listener: (error: unknown) => void): void };
    /** Node 26+: the REPL asks this handler about uncaught user errors; it must answer "ignore" | "print" | "unhandled". */
    _userErrorHandler?: (error: unknown) => "ignore" | "print" | "unhandled";
  }
  let sessionFail: ((error: unknown) => void) | undefined;

  async function runSession(message: RunScriptMessage): Promise<void> {
    const source = readFileSync(message.file, "utf8");
    if (!session || session.id !== message.session) {
      const repl = await import("node:repl");
      const { Writable, PassThrough } = await import("node:stream");
      const sink = new Writable({ write: (_chunk, _encoding, done) => done() });
      const server = repl.start({ prompt: "", input: new PassThrough(), output: sink, terminal: false, useGlobal: true, ignoreUndefined: true }) as unknown as SessionRepl;
      // The REPL routes runtime errors (throw, rejected await) away from the eval callback: to its domain
      // (Node <= 24) or to its user-error handler (Node 26+, no `_domain`). Feature-detect; same behaviour.
      if (server._domain) server._domain.prependListener("error", (error) => sessionFail?.(error));
      else
        server._userErrorHandler = (error) => {
          sessionFail?.(error);
          return "ignore";
        };
      session = { id: message.session as string, server };
    }
    const server = session.server as SessionRepl;
    const value = await new Promise<unknown>((resolve, reject) => {
      sessionFail = reject;
      server.eval(`${source}\n`, server.context, "[eval]", (error: unknown, result: unknown) => (error ? reject(error) : resolve(result)));
    }).catch((error: unknown) => {
      // A recoverable (incomplete input) error carries no message; compile it to get the real diagnostics.
      if (error instanceof SyntaxError && error.message === "") {
        const detail = syntaxMessage(source);
        if (detail) throw detail;
      }
      throw error;
    });
    sessionFail = undefined;
    if (value !== undefined) emit("stdout", `${formatSessionValue(value)}\n`);
  }

  async function pump(message: RunScriptMessage): Promise<void> {
    if (busy) {
      queue.push(message);
      return;
    }
    busy = true;
    await execute(message);
  }

  proc.on("message", (message: DaemonToWorker) => {
    if (message.type === "runScript") {
      void pump(message);
      return;
    }
    if (message.type === "controlNoteResult") {
      const waiter = noteWaiters.get(message.callId);
      noteWaiters.delete(message.callId);
      waiter?.(typeof message.text === "string" ? message.text : undefined);
      return;
    }
    if (message.type === "spaceOwnersResult") {
      const waiter = ownersWaiters.get(message.callId);
      ownersWaiters.delete(message.callId);
      waiter?.(Array.isArray(message.mine) ? message.mine : undefined);
      return;
    }
    if (message.type === "pageProbeResult") {
      probeWaiters.get(message.callId)?.({ value: message.value, ...(message.error ? { error: message.error } : {}) });
      return;
    }
    if (message.type === "channelResult") {
      channelWaiters.get(message.callId)?.({ value: message.value, ...(message.error ? { error: message.error } : {}) });
      return;
    }
    if (message.type === "actionHintResult") {
      const waiter = hintWaiters.get(message.callId);
      hintWaiters.delete(message.callId);
      waiter?.(message.text ? { text: message.text, ...(typeof message.at === "number" ? { at: message.at } : {}) } : undefined);
      return;
    }
    proxy.handleMessage(message);
  });

  return { proxy, ready };
}
