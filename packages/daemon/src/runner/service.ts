/**
 * RunnerService: answers CLI requests (run / skill / import / command / status / shutdown)
 * on authenticated I1 connections and drives {@link ScriptPool} workers.
 *
 * Behaviour:
 * - one script process per `run`; a warm process is replaced after use;
 * - `--session <id>`: the process is kept and runs scripts one at a time; the last
 *   expression is printed; `--timeout-ms` (default 60000) kills it with `BTWIN_DEADLINE`;
 * - `--new-session`: the same with an id the daemon picks (never one in use or used before), so two agents
 *   do not share a runtime by choosing the same name; the id is printed on stderr;
 * - a kept runtime idle for {@link SESSION_IDLE_MS} is stopped; a call on an id whose runtime is gone
 *   (idle, timeout, exit) says on stderr that the session was rebuilt;
 * - a CLI that disconnects (killed, timeout in the caller) takes its script process with it.
 *
 * @module
 */

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CLI_EXIT,
  BTWIN_DEADLINE,
  MAX_SCRIPT_BYTES,
  SESSION_ID_PATTERN,
  SESSION_IDLE_MS,
  SESSION_TIMEOUT_MS,
  currentPlatform,
  GUIDE_SOURCE_FOLDER,
  guideFile,
  NAMES,
} from "@wwt/protocol";
import type { SdkHostService, ExitFrame, IpcRequest, RunRequest, StatusResponse } from "@wwt/protocol";

import type { IpcConnection } from "../ipc/server.js";
import { ScriptPool } from "./script-pool.js";
import { ScriptWorker } from "./script-worker.js";
import type { RunSink, WorkerSpawnOptions } from "./script-worker.js";
import { dirname } from "node:path";
import { normalizeSdkEntry } from "./sdk-locate.js";
import { traceMark } from "../sdk-host/trace.js";
import { BAR_MESSAGE_HINT, formatBarMessage } from "../channel/hub.js";
import { lazyAgentKey } from "./agent-key.js";
import type { ProcTable } from "./agent-key.js";

/** Output channel handed to extension commands. */
export interface CommandIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** Handler of one extension command (`window.show`, `profile.delete`, …). Returns the exit code. */
export type CommandHandler = (args: Record<string, unknown>, io: CommandIo) => Promise<number> | number;

/** Options of {@link RunnerService}. */
export interface RunnerServiceOptions {
  /** I3 host. */
  host: SdkHostService;
  /** Server name. */
  serverName: string;
  /** Daemon version string. */
  version: string;
  /** How script processes are started (default configuration of the warm pool). */
  spawn: WorkerSpawnOptions;
  /** Folder for per-run `.mjs` files (`run/scripts`). */
  scriptsDir: string;
  /** Warm processes (default 2). */
  poolSize?: number;
  /** Extension commands by name. */
  commands?: Record<string, CommandHandler>;
  /** `import …` handler (profile importer). */
  importHandler?: (argv: string[], io: CommandIo) => Promise<number> | number;
  /** Open Space count for `status` / `shutdown` (default 0). */
  spaceCount?(): number;
  /** Chrome instances for `status`. */
  chromeInfo?(): StatusResponse["chrome"];
  /**
   * Daemon notices for the user (e.g. an unverified Chrome version). Taken at the end of
   * each run and written to that run's stderr, so each is seen once and never mixes with stdout.
   */
  takeNotices?(): string[];
  /** Called when `shutdown` was accepted. */
  onShutdown?(): void;
  /** Diagnostics sink. */
  log?(line: string): void;
  /** Idle time after which a kept `--session` runtime is stopped (default {@link SESSION_IDLE_MS}). */
  sessionIdleMs?: number;
  /** Reads the process table for agent keys (tests replace it; default `ps` / PowerShell). */
  readProcTable?: () => Promise<ProcTable | undefined>;
}

interface SessionEntry {
  worker: ScriptWorker;
  tail: Promise<unknown>;
  idle?: NodeJS.Timeout;
}

/** Handles CLI connections. */
export class RunnerService {
  readonly pool: ScriptPool;
  private readonly sessions = new Map<string, SessionEntry>();
  /** Every session id that had a runtime (so a call on a stopped one can say it was rebuilt). */
  private readonly sessionIds = new Set<string>();
  private readonly activeRuns = new Set<ScriptWorker>();
  private closed = false;

  constructor(private readonly options: RunnerServiceOptions) {
    this.pool = new ScriptPool({ host: options.host, spawn: options.spawn, size: options.poolSize, log: options.log });
    mkdirSync(options.scriptsDir, { recursive: true });
  }

  /** Starts the warm pool. */
  start(): void {
    this.pool.start();
  }

  /** Running script processes. */
  get runCount(): number {
    return this.activeRuns.size;
  }

  /** Kills every script process (daemon shutdown). */
  close(): void {
    this.closed = true;
    this.pool.close();
    for (const worker of this.activeRuns) worker.kill("daemon-shutdown");
    for (const entry of this.sessions.values()) {
      if (entry.idle) clearTimeout(entry.idle);
      entry.worker.kill("daemon-shutdown");
    }
    this.sessions.clear();
  }

  /** Attaches to one authenticated `cli` connection. */
  handleConnection(connection: IpcConnection): void {
    const running = new Map<string, { cancel(): void }>();
    connection.onRequest((request) => {
      const req = request as IpcRequest;
      switch (req.type) {
        case "run":
          traceMark("run.received");
          void this.handleRun(connection, req, running);
          return;
        case "cancel":
          running.get(req.runId)?.cancel();
          return;
        case "skill":
          this.handleSkill(connection, req.runId, req.sdkPath);
          return;
        case "import":
          void this.handleNamed(connection, req.runId, (io) => this.options.importHandler?.(req.argv, io), "import");
          return;
        case "command":
          void this.handleNamed(connection, req.runId, (io) => this.options.commands?.[req.name]?.(req.args, io), `command ${req.name}`);
          return;
        case "status":
          connection.send(this.status());
          return;
        case "shutdown":
          this.handleShutdown(connection, req.force === true);
          return;
        default:
          connection.send({ type: "error", code: "BAD_REQUEST", message: `unknown request type ${String((req as { type?: unknown }).type)}` });
      }
    });
    connection.onClose(() => {
      for (const run of running.values()) run.cancel();
      running.clear();
    });
  }

  private status(): StatusResponse {
    return {
      type: "status",
      daemonPid: process.pid,
      version: this.options.version,
      serverName: this.options.serverName,
      spaces: this.options.spaceCount?.() ?? 0,
      runs: this.runCount,
      chrome: this.options.chromeInfo?.() ?? [],
    };
  }

  private handleShutdown(connection: IpcConnection, force: boolean): void {
    const spaces = this.options.spaceCount?.() ?? 0;
    if (spaces > 0 && !force) {
      connection.send({ type: "error", code: "BUSY", message: `${spaces} task space(s) are open; use force to exit anyway` });
      return;
    }
    connection.send(this.status());
    setImmediate(() => this.options.onShutdown?.());
  }

  private handleSkill(connection: IpcConnection, runId: string, sdkPath?: string): void {
    const sdk = sdkPath ? normalizeSdkEntry(sdkPath) : this.options.spawn.sdkPath;
    const platform = currentPlatform();
    const sdkFolder = dirname(sdk);
    const candidates = [guideFile(platform, sdkFolder, true), guideFile(platform, sdkFolder, false), join(sdkFolder, GUIDE_SOURCE_FOLDER, "SKILL.md")];
    const found = candidates.find((path) => existsSync(path));
    if (!found) {
      connection.send({ type: "stderr", runId, chunk: `${NAMES.cli} usage guide not found: ${candidates.join(", ")}\n` });
      connection.send({ type: "exit", runId, code: CLI_EXIT.SCRIPT_ERROR });
      return;
    }
    connection.send({ type: "stdout", runId, chunk: readFileSync(found, "utf8") });
    connection.send({ type: "exit", runId, code: CLI_EXIT.OK });
  }

  private async handleNamed(connection: IpcConnection, runId: string, call: (io: CommandIo) => Promise<number> | number | undefined, label: string): Promise<void> {
    const io: CommandIo = {
      stdout: (chunk) => connection.send({ type: "stdout", runId, chunk }),
      stderr: (chunk) => connection.send({ type: "stderr", runId, chunk }),
    };
    try {
      const result = await call(io);
      if (result === undefined) {
        io.stderr(`error: ${label} is not available in this daemon build\n`);
        connection.send({ type: "exit", runId, code: CLI_EXIT.SCRIPT_ERROR });
        return;
      }
      connection.send({ type: "exit", runId, code: result });
    } catch (error) {
      io.stderr(`error: ${String((error as Error)?.message ?? error)}\n`);
      connection.send({ type: "exit", runId, code: CLI_EXIT.SCRIPT_ERROR });
    }
  }

  private async handleRun(connection: IpcConnection, request: RunRequest, running: Map<string, { cancel(): void }>): Promise<void> {
    const { runId } = request;
    const exit = (frame: Omit<ExitFrame, "type" | "runId">): void => connection.send({ type: "exit", runId, ...frame });
    const stderr = (chunk: string): void => connection.send({ type: "stderr", runId, chunk });
    const usage = (message: string): void => {
      stderr(`error: ${message}\n`);
      exit({ code: CLI_EXIT.USAGE });
    };

    if (this.closed) return exit({ code: CLI_EXIT.SCRIPT_ERROR, reason: "daemon-shutdown" });
    if ((request.code === undefined) === (request.file === undefined)) return usage("run needs exactly one of code or file");
    if (request.session !== undefined && !SESSION_ID_PATTERN.test(request.session)) return usage(`invalid --session value ${JSON.stringify(request.session)}`);
    if (request.newSession && request.session !== undefined) return usage("--new-session cannot be used with --session");
    if (request.timeoutMs !== undefined && request.session === undefined && !request.newSession) return usage("--timeout-ms needs --session (it limits each script of a session)");
    if (request.timeoutMs !== undefined && (!Number.isInteger(request.timeoutMs) || request.timeoutMs < SESSION_TIMEOUT_MS.min || request.timeoutMs > SESSION_TIMEOUT_MS.max)) {
      return usage(`invalid --timeout-ms value ${request.timeoutMs}`);
    }

    let source: string;
    try {
      source = request.code ?? readFileSync(request.file as string, "utf8");
    } catch (error) {
      return usage(`cannot read ${request.file}: ${(error as Error).message}`);
    }
    if (Buffer.byteLength(source) > MAX_SCRIPT_BYTES) return usage(`script is larger than ${MAX_SCRIPT_BYTES} bytes`);

    // A restricted process may read only the real path of the scripts folder.
    const file = join(request.restricted ? this.restrictedSpawn().scriptsDir : this.options.scriptsDir, `${randomUUID()}.mjs`);
    writeFileSync(file, source);
    const cleanup = (): void => {
      try {
        rmSync(file, { force: true });
      } catch {
        // best effort
      }
    };

    let worker: ScriptWorker | undefined;
    let cancelled = false;
    let timer: NodeJS.Timeout | undefined;
    const handle = {
      cancel: () => {
        cancelled = true;
        worker?.kill("cancelled");
      },
    };
    running.set(runId, handle);
    const sink: RunSink = {
      stdout: (chunk) => connection.send({ type: "stdout", runId, chunk }),
      stderr,
    };
    const override = {
      sdkPath: request.sdkPath && !request.restricted ? normalizeSdkEntry(request.sdkPath) : undefined,
      output: request.output,
      ...(request.restricted ? { restricted: this.restrictedSpawn() } : {}),
    };

    if (request.newSession) {
      const id = this.newSessionId();
      request = { ...request, session: id };
      delete request.newSession;
      stderr(`${NAMES.cli}: new session ${id}. Its top-level variables (task, page, ...) stay for the next script: run it with \`${NAMES.cli} nodejs --session ${id}\`. Use this id only in this conversation.\n`);
    }
    try {
      if (request.session) {
        await this.runInSession(request, file, override, sink, (w) => {
          worker = w;
          w.setAgentKey(this.agentKeyOf(request));
          this.options.host.setClientCaller?.(w.clientId, request.caller);
        }, (result) => {
          this.finishRun(result, request, exit, stderr, cancelled || request.barMessages === false ? undefined : { clientId: worker?.clientId }, connection);
        }, () => cancelled, (t) => (timer = t));
      } else {
        worker = await this.pool.take(override);
        worker.setAgentKey(this.agentKeyOf(request));
        this.options.host.setClientCaller?.(worker.clientId, request.caller);
        this.activeRuns.add(worker);
        if (cancelled) worker.kill("cancelled");
        const started = await worker.ready.then(() => true, () => false);
        if (!started) {
          await new Promise((resolve) => setTimeout(resolve, 20)); // let the last stderr bytes arrive
          if (worker.startupStderr) stderr(worker.startupStderr);
          this.finishRun({ code: 1, abnormal: true }, request, exit, stderr);
          return;
        }
        const result = await worker.run(
          { runId, file, sdkPath: worker.sdkPath, cwd: request.cwd, argv: request.argv ?? [], output: worker.output },
          sink,
        );
        this.finishRun(result, request, exit, stderr, cancelled || request.barMessages === false ? undefined : { clientId: worker.clientId }, connection);
      }
    } catch (error) {
      stderr(`error: ${String((error as Error)?.message ?? error)}\n`);
      exit({ code: CLI_EXIT.SCRIPT_ERROR });
    } finally {
      if (timer) clearTimeout(timer);
      if (worker) this.activeRuns.delete(worker);
      running.delete(runId);
      cleanup();
    }
  }

  private async runInSession(
    request: RunRequest,
    file: string,
    override: { sdkPath?: string; output?: "stream" | "buffered"; restricted?: { execArgv: string[]; stateDir: string; tmpDir: string; scriptsDir: string } },
    sink: RunSink,
    setWorker: (worker: ScriptWorker) => void,
    finish: (result: import("./script-worker.js").WorkerRunResult) => void,
    isCancelled: () => boolean,
    setTimer: (timer: NodeJS.Timeout) => void,
  ): Promise<void> {
    // A restricted session never shares a runtime with an unrestricted one of the same name.
    const id = request.restricted ? `restricted:${request.session as string}` : (request.session as string);
    let entry = this.sessions.get(id);
    if (!entry || entry.worker.dead) {
      if (this.sessionIds.has(id)) {
        sink.stderr(`${NAMES.cli}: session ${id} was rebuilt: its earlier runtime stopped (a timeout, an exit, or no script for a while), so earlier top-level variables are gone. Open the task space again, e.g. \`const task = await taskSpace(<taskSpaceId>)\`.\n`);
      }
      const worker = await this.pool.take(override, { session: id });
      entry = { worker, tail: Promise.resolve() };
      this.sessions.set(id, entry);
      this.sessionIds.add(id);
      worker.onExit(() => {
        const gone = this.sessions.get(id);
        if (gone?.worker === worker) {
          if (gone.idle) clearTimeout(gone.idle);
          this.sessions.delete(id);
        }
      });
    }
    const current = entry;
    if (current.idle) clearTimeout(current.idle);
    current.idle = undefined;
    // Scripts of one session run one at a time.
    const previous = current.tail;
    let release!: () => void;
    current.tail = new Promise<void>((resolve) => (release = resolve));
    await previous.catch(() => {});
    if (current.idle) clearTimeout(current.idle); // armed when the script before this one ended
    current.idle = undefined;
    try {
      const worker = current.worker;
      setWorker(worker);
      if (isCancelled()) worker.kill("cancelled");
      if (worker.dead) throw new Error("the session's runtime stopped before this script started");
      this.activeRuns.add(worker);
      const timeoutMs = request.timeoutMs ?? SESSION_TIMEOUT_MS.default;
      setTimer(setTimeout(() => worker.kill(BTWIN_DEADLINE), timeoutMs));
      await worker.ready;
      const result = await worker.run({ runId: request.runId, file, sdkPath: worker.sdkPath, cwd: request.cwd, argv: request.argv ?? [], session: id, output: worker.output }, sink);
      this.activeRuns.delete(worker);
      if (result.reason === BTWIN_DEADLINE) sink.stderr(`${BTWIN_DEADLINE}: the script ran longer than ${timeoutMs} ms; the session's runtime was stopped.\n`);
      finish(result);
    } finally {
      release();
      this.armIdle(current);
    }
  }

  /** Stops a kept runtime once no script used it for `sessionIdleMs` (re-armed after every script). */
  private armIdle(entry: SessionEntry): void {
    if (entry.idle) clearTimeout(entry.idle);
    if (entry.worker.dead) return;
    const ms = this.options.sessionIdleMs ?? SESSION_IDLE_MS;
    entry.idle = setTimeout(() => {
      entry.idle = undefined;
      entry.worker.kill("session-idle");
    }, ms);
    entry.idle.unref?.();
  }

  /** Who runs `request` (see `agent-key.ts`); the process table is read only if a name lookup needs it. */
  private agentKeyOf(request: RunRequest): () => Promise<string | undefined> {
    const agent = request.agent;
    return lazyAgentKey(
      {
        agentId: typeof agent?.id === "string" && /^[0-9a-f]{1,64}$/.test(agent.id) ? agent.id : undefined,
        session: request.session,
        pid: typeof agent?.pid === "number" && Number.isInteger(agent.pid) && agent.pid > 1 ? agent.pid : undefined,
      },
      this.options.readProcTable,
    );
  }

  /** A session id that no runtime has used in this daemon: `s-` and 8 hex digits. */
  private newSessionId(): string {
    for (;;) {
      const id = `s-${randomBytes(4).toString("hex")}`;
      if (!this.sessionIds.has(id) && !this.sessions.has(id)) return id;
    }
  }

  private restricted: { execArgv: string[]; stateDir: string; tmpDir: string; scriptsDir: string } | undefined;

  /**
   * Node options of a restricted script process (MCP scripts, `btwin nodejs --restricted`): the Node permission model
   * with reads of BrowserTwin's own code, the SDK, the run's script file and the SDK state only, writes only to the
   * SDK state and a temporary folder, and no child processes, worker threads, native addons or inspector. The token
   * file, the rules files and the user's own files are out of reach. Network access is not limited by Node 24.
   */
  restrictedSpawn(): { execArgv: string[]; stateDir: string; tmpDir: string; scriptsDir: string } {
    if (this.restricted) return this.restricted;
    const spawn = this.options.spawn;
    const tmp = join(dirname(this.options.scriptsDir), "restricted-tmp");
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    mkdirSync(spawn.stateDir, { recursive: true, mode: 0o700 });
    // Real paths only (macOS: /var → /private/var): resolving a path through a symlink needs the symlink's folder.
    const real = (p: string) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    };
    const scriptsDir = real(this.options.scriptsDir);
    const stateDir = real(spawn.stateDir);
    const tmpDir = real(tmp);
    const reads = [real(appRootOf(spawn.entry)), real(dirname(spawn.sdkPath)), scriptsDir, stateDir, tmpDir];
    const writes = [stateDir, tmpDir];
    const execArgv = ["--permission", ...reads.map((r) => `--allow-fs-read=${r}`), ...writes.map((w) => `--allow-fs-write=${w}`)];
    this.restricted = { execArgv, stateDir, tmpDir, scriptsDir };
    return this.restricted;
  }

  private finishRun(
    result: import("./script-worker.js").WorkerRunResult,
    request: RunRequest,
    exit: (f: Omit<ExitFrame, "type" | "runId">) => void,
    stderr: (chunk: string) => void,
    bar?: { clientId: string | undefined },
    connection: { readonly open: boolean } = { open: true },
  ): void {
    if (result.abnormal && !result.reason && result.code !== 0) {
      stderr(`${NAMES.cli}: the script's Node.js runtime exited with code ${result.code}.\n`);
    }
    void request;
    for (const notice of this.options.takeNotices?.() ?? []) stderr(notice.endsWith("\n") ? notice : `${notice}\n`);
    // What the person typed in the bar of a space this run used, and nobody has read yet, follows the run's
    // output on stderr, so an agent that is not listening still reads it with its next command. Never on stdout: that
    // is the script's result alone (`| jq`, `> out.json`). Not for a cancelled run (its output may never be read) or
    // when the CLI said its stderr goes nowhere an agent reads (`barMessages: false`, e.g. `2>/dev/null`): then the
    // messages stay unread for the next run or `btwin listen`.
    if (bar?.clientId && connection.open) {
      let taken: { body: string; spaceId?: number }[] = [];
      try {
        taken = this.options.host.takeBarMessages?.(bar.clientId) ?? [];
      } catch {
        taken = [];
      }
      for (const m of taken) stderr(`\n${formatBarMessage(m)}`);
      if (taken.length > 0) stderr(BAR_MESSAGE_HINT);
    }
    exit({ code: result.code, ...(result.reason ? { reason: result.reason } : {}), ...(result.errorCode ? { errorCode: result.errorCode } : {}) });
  }
}

/** The folder holding a worker entry and the packages it loads (the nearest one with `node_modules`, else two up). */
export function appRootOf(entry: string): string {
  let dir = dirname(entry);
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, "node_modules"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirname(dirname(entry));
}
