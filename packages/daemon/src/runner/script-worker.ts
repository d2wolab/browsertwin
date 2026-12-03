/**
 * Daemon side of one script process: forks the worker entry, bridges I2 messages to the
 * {@link SdkHostService}, and runs one script at a time.
 *
 * `process.ppid` of the child is the daemon PID, which the SDK uses as its ledger instance id
 * — that is why the daemon (not the CLI) forks script processes.
 *
 * @module
 */

import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";

import { SDK_METHODS, PAGE_PROBE_KINDS, READ_PROBE_KINDS, WORKER_ENV, WORKER_RPC_PROTO, validateSdkArgs } from "@wwt/protocol";
import { agentSpacesOf } from "./agent-key.js";
import type { ChannelRequest, DaemonToWorker, SdkHostService, SdkMethod, RunScriptMessage, WorkerToDaemon } from "@wwt/protocol";

/** Methods a script process may call through `sdkCall` (the public SDK API). */
const SDK_METHOD_SET: ReadonlySet<string> = new Set<string>(SDK_METHODS);

/** How to start a script process. */
export interface WorkerSpawnOptions {
  /** `packages/worker/dist/entry.js`. */
  entry: string;
  /** SDK entry preloaded by the worker. */
  sdkPath: string;
  /** Output mode the worker is configured for. */
  output: "stream" | "buffered";
  /** Environment for the child (the caller's environment is never forwarded). */
  env: NodeJS.ProcessEnv;
  /** Server name (for `WWT_SERVER_NAME`). */
  serverName: string;
  /** SDK state dir (`BTWIN_STATE_DIR`). */
  stateDir: string;
  /** Initial cwd of the child. */
  cwd?: string;
  /** Node options of the child (the restricted mode's permission flags); default none. */
  execArgv?: string[];
}

/** Where a run's output goes. */
export interface RunSink {
  stdout(chunk: string): void;
  stderr(chunk: string): void;
}

/** Outcome of {@link ScriptWorker.run}. */
export interface WorkerRunResult {
  /** Exit code for the CLI. */
  code: number;
  /** The process ended without reporting `runDone` (process.exit / crash / killed). */
  abnormal: boolean;
  /** Set when the daemon killed the process (`BTWIN_DEADLINE`, `cancelled`, `daemon-shutdown`). */
  reason?: string;
  /** `error_code` of the error the script ended with (from `runDone`). */
  errorCode?: string;
}

interface CurrentRun {
  runId: string;
  sink: RunSink;
  oneShot: boolean;
  done?: { code: number; errorCode?: string };
  settle(result: WorkerRunResult): void;
}

let workerCounter = 0;

/** Must equal STDOUT_FENCE in @wwt/worker (worker-main.ts). */
const STDOUT_FENCE = "\u0000wwt-fence\u0000";

/** One script process. */
export class ScriptWorker {
  /** Unique id; also the SdkHostService client id. */
  readonly clientId: string;
  /** Child PID. */
  readonly pid: number;
  /** Resolves when `workerReady` arrived; rejects when the child dies first. */
  readonly ready: Promise<void>;
  /** True after the child exited. */
  dead = false;
  /** Output mode this process was started for. */
  readonly output: "stream" | "buffered";
  /** SDK this process preloaded. */
  readonly sdkPath: string;

  private readonly child: ChildProcess;
  private current?: CurrentRun;
  private killReason?: string;
  private stdoutTail = "";
  /** Stderr written while no run was active (start-up failures such as a bad --sdk-path). */
  startupStderr = "";
  private fenceSeen = false;
  private readonly exitListeners: (() => void)[] = [];
  /** Agent key of the current run, set by the runner before each run. */
  private agentKey: () => Promise<string | undefined> = () => Promise.resolve(undefined);

  /** Sets who runs the next scripts (see `agent-key.ts`). */
  setAgentKey(key: () => Promise<string | undefined>): void {
    this.agentKey = key;
  }

  constructor(private readonly host: SdkHostService, options: WorkerSpawnOptions, info: { session?: string } = {}) {
    this.clientId = `worker-${process.pid}-${++workerCounter}`;
    this.output = options.output;
    this.sdkPath = options.sdkPath;
    const env: NodeJS.ProcessEnv = {
      ...options.env,
      [WORKER_ENV.stateDir]: options.stateDir,
      [WORKER_ENV.serverName]: options.serverName,
      [WORKER_ENV.output]: options.output === "buffered" ? "buffered" : "stream",
    };
    this.child = fork(options.entry, ["--sdk", options.sdkPath], {
      serialization: "advanced",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env,
      cwd: options.cwd,
      execArgv: options.execArgv ?? [],
      windowsHide: true,
    });
    this.pid = this.child.pid ?? -1;
    host.openClient(
      this.clientId,
      {
        cdpMessage: (payload) => this.post({ type: "cdpMessage", payload }),
        cdpSendError: (message, error_code) => this.post({ type: "cdpSendError", message, error_code }),
      },
      { pid: this.pid, session: info.session },
    );

    this.ready = new Promise<void>((resolve, reject) => {
      this.onceReady = resolve;
      this.failReady = reject;
    });
    this.ready.catch(() => {});

    this.child.on("message", (message: WorkerToDaemon) => this.onMessage(message));
    this.child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk.toString("utf8")));
    this.child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (this.current) this.current.sink.stderr(text);
      else this.startupStderr += text;
    });
    this.child.on("error", () => {
      // spawn failure surfaces through 'close'
    });
    this.child.on("close", (code, signal) => this.onClose(code, signal));
  }

  private onceReady: () => void = () => {};
  private failReady: (error: Error) => void = () => {};

  /** Registers a listener fired once when the process is gone. */
  onExit(listener: () => void): void {
    if (this.dead) listener();
    else this.exitListeners.push(listener);
  }

  /** True when a script is running. */
  get busy(): boolean {
    return this.current !== undefined;
  }

  /**
   * Runs one script. Resolves when the process reported `runDone` (session) or exited (one-shot).
   * @param request What to run (the `type` field is added here).
   * @param sink Output destination.
   */
  run(request: Omit<RunScriptMessage, "type">, sink: RunSink): Promise<WorkerRunResult> {
    if (this.current) throw new Error("worker is busy");
    return new Promise<WorkerRunResult>((resolve) => {
      this.current = { runId: request.runId, sink, oneShot: !request.session, settle: resolve };
      this.post({ type: "runScript", ...request });
      if (this.dead) this.finish({ code: 1, abnormal: true });
    });
  }

  /** Terminates the process. The pending run (if any) settles with `reason`. */
  kill(reason: string): void {
    if (this.dead) return;
    this.killReason = reason;
    this.child.kill();
  }

  /** Forwards raw stdout, cutting at the worker's end-of-run fence. */
  private onStdout(text: string): void {
    const all = this.stdoutTail + text;
    this.stdoutTail = "";
    const at = all.indexOf(STDOUT_FENCE);
    if (at >= 0) {
      if (at > 0) this.current?.sink.stdout(all.slice(0, at));
      this.fenceSeen = true;
      this.maybeFinishOneShot();
      return;
    }
    // Keep a possible partial fence at the end for the next chunk.
    let keep = 0;
    for (let n = Math.min(STDOUT_FENCE.length - 1, all.length); n > 0; n -= 1) {
      if (STDOUT_FENCE.startsWith(all.slice(all.length - n))) {
        keep = n;
        break;
      }
    }
    if (all.length > keep) this.current?.sink.stdout(all.slice(0, all.length - keep));
    this.stdoutTail = all.slice(all.length - keep);
  }

  private maybeFinishOneShot(): void {
    const run = this.current;
    if (run?.oneShot && run.done && this.fenceSeen) this.finish({ code: run.done.code, abnormal: false, ...(run.done.errorCode ? { errorCode: run.done.errorCode } : {}) });
  }

  private post(message: DaemonToWorker): void {
    if (this.dead || !this.child.connected) return;
    try {
      this.child.send(message);
    } catch {
      // child is exiting
    }
  }

  private finish(result: WorkerRunResult): void {
    const run = this.current;
    if (!run) return;
    this.current = undefined;
    run.settle(result);
  }

  private onMessage(message: WorkerToDaemon): void {
    switch (message.type) {
      case "workerReady":
        if (message.proto !== WORKER_RPC_PROTO) this.failReady(new Error(`worker protocol mismatch: ${message.proto}`));
        else this.onceReady();
        return;
      case "runOutput":
        if (this.current && this.current.runId === message.runId) {
          (message.stream === "stdout" ? this.current.sink.stdout : this.current.sink.stderr)(message.chunk);
        }
        return;
      case "runDone":
        if (!this.current || this.current.runId !== message.runId) return;
        {
          const ec = message.error?.error_code;
          const errorCode = typeof ec === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(ec) ? ec : undefined;
          if (this.current.oneShot) {
            this.current.done = { code: message.code, ...(errorCode ? { errorCode } : {}) };
            this.maybeFinishOneShot();
          } else this.finish({ code: message.code, abnormal: false, ...(errorCode ? { errorCode } : {}) });
        }
        return;
      case "sdkCall":
        void this.sdkCall(message.callId, message.method, message.args);
        return;
      case "cdpSend":
        try {
          this.host.sendCDPMessage(this.clientId, message.payload);
        } catch (error) {
          this.post({ type: "cdpSendError", message: String((error as Error)?.message ?? error), error_code: String((error as { error_code?: string })?.error_code ?? "BTWIN_CDP_SEND_FAILED") });
        }
        return;
      case "selectSpace":
        this.host.useTaskSpace(this.clientId, message.spaceId);
        return;
      case "actionHint": {
        let hint: { text: string; at: number } | undefined;
        try {
          hint = this.host.actionHint?.(this.clientId);
        } catch {
          hint = undefined;
        }
        this.post({ type: "actionHintResult", callId: Number(message.callId), ...(hint ? { text: String(hint.text), at: hint.at } : {}) });
        return;
      }
      case "pageProbe": {
        const callId = Number(message.callId);
        const { targetId, probe, args } = message as { targetId?: unknown; probe?: unknown; args?: unknown };
        // Untrusted sender: a known probe name and a plain target id only (no code is ever taken from the script).
        if (typeof targetId !== "string" || !targetId || targetId.length > 200 || typeof probe !== "string" || !([...PAGE_PROBE_KINDS, ...READ_PROBE_KINDS] as readonly string[]).includes(probe) || !this.host.pageProbe) {
          this.post({ type: "pageProbeResult", callId, error: "bad probe" });
          return;
        }
        void this.host.pageProbe(this.clientId, targetId, probe, args).then(
          (value) => this.post({ type: "pageProbeResult", callId, value }),
          (error: unknown) => this.post({ type: "pageProbeResult", callId, error: String((error as Error)?.message ?? error).slice(0, 300) }),
        );
        return;
      }
      case "controlNote": {
        let text: string | undefined;
        try {
          text = this.host.controlNote?.(Number(message.spaceId));
        } catch {
          text = undefined;
        }
        this.post({ type: "controlNoteResult", callId: Number(message.callId), ...(text ? { text } : {}) });
        return;
      }
      case "channel": {
        const callId = Number(message.callId);
        const request = (message as { request?: unknown }).request as ChannelRequest | undefined;
        if (!this.host.channel || !request || typeof request !== "object" || (request.op !== "send" && request.op !== "receive")) {
          this.post({ type: "channelResult", callId, error: "the channel is not available" });
          return;
        }
        void this.host.channel(this.clientId, request).then(
          (value) => this.post({ type: "channelResult", callId, value }),
          (error: unknown) => this.post({ type: "channelResult", callId, error: String((error as Error)?.message ?? error).slice(0, 300) }),
        );
        return;
      }
      case "spaceOwners": {
        const callId = Number(message.callId);
        // Records of spaces made a moment ago may still wait for their caller's key (recordLater): they go in first,
        // so a name opened right after it was made, from another process of the same caller, is found.
        const spaces = agentSpacesOf(this.host);
        void spaces
          .settled()
          .then(() => this.agentKey())
          .then((key) => spaces.mine(key), () => [])
          .then((mine) => this.post({ type: "spaceOwnersResult", callId, mine }));
        return;
      }
    }
  }

  private async sdkCall(callId: number, method: SdkMethod, args: unknown[]): Promise<void> {
    try {
      // The script process is untrusted: it can `process.send` any message, so only the public
      // SDK methods reach the host (not `dispose`, `closeClient`, …), with checked arguments.
      if (typeof method !== "string" || !SDK_METHOD_SET.has(method)) {
        throw Object.assign(new Error(`unknown SDK method ${JSON.stringify(String(method))}`), { error_code: "BTWIN_OPERATION_FAILED" });
      }
      if (!Array.isArray(args)) throw Object.assign(new TypeError(`btwinRuntime.${method}: arguments must be an array`), { error_code: "BTWIN_OPERATION_FAILED" });
      validateSdkArgs(method, args);
      const target = this.host as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const fn = target[method];
      if (typeof fn !== "function") throw Object.assign(new Error(`host does not implement btwinRuntime.${method}`), { error_code: "BTWIN_OPERATION_FAILED" });
      const value = await fn.call(this.host, this.clientId, ...args);
      if (method === "createTaskSpace") {
        const made = value as { id?: unknown; name?: unknown; error?: unknown } | undefined;
        if (made && made.error === undefined && typeof made.id === "number") {
          // The answer does not wait for the caller's key (slow on Windows); the record follows (see recordLater).
          agentSpacesOf(this.host).recordLater(made.id, typeof made.name === "string" ? made.name : String(args[0] ?? ""), this.agentKey().catch(() => undefined));
        }
      }
      this.post({ type: "sdkResult", callId, value });
    } catch (error) {
      const e = error as { message?: unknown; error_code?: unknown };
      this.post({ type: "sdkReject", callId, message: String(e?.message ?? error), error_code: typeof e?.error_code === "string" ? e.error_code : "BTWIN_OPERATION_FAILED" });
    }
  }

  private onClose(code: number | null, signal: NodeJS.Signals | null): void {
    this.dead = true;
    this.failReady(new Error("script process exited before it was ready"));
    void this.host.closeClient(this.clientId).catch(() => {});
    const run = this.current;
    if (run) {
      const done = run.done;
      this.finish({
        code: done ? done.code : this.killReason ? 1 : (code ?? (signal ? 1 : 1)),
        abnormal: !done,
        ...(this.killReason ? { reason: this.killReason } : {}),
        ...(done?.errorCode ? { errorCode: done.errorCode } : {}),
      });
    }
    for (const listener of this.exitListeners.splice(0)) listener();
  }
}
