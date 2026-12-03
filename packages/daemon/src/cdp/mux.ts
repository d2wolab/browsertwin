/**
 * CdpMux (I4): one Chrome connection shared by many clients.
 *
 * - **id rewriting**: client ids → global ids; replies go back under the
 *   client's id to that client only. Replies are not parsed: only the leading
 *   `{"id":N` is rewritten (5 MB screenshots pass through untouched).
 * - **session ownership**: `Target.attachToTarget` sessions belong to the
 *   client that attached; child sessions (`Target.attachedToTarget` on an owned
 *   session) inherit the owner. Session events go to the owner only. Session
 *   routing reads only the trailing `"sessionId"` of an event.
 * - **interceptors** (`registerInterceptor`) for SDK clients, in registration
 *   order; tables are registered by sessions 6 and 8.
 * - **default deny list** for SDK clients (`CDP_DENIED_METHODS`, `Extensions.*`,
 *   cookie dumps, browser-level `Target.setAutoAttach`) → `-32601 '<m>' wasn't found`.
 * - **virtual `Target.setDiscoverTargets`** per client; the mux keeps discovery
 *   on and hands `Target.targetCreated/Destroyed/InfoChanged` to clients that
 *   turned it on.
 * - **input**: SDK `Input.*` go through the {@link InputDispatcher} (humanizer).
 * - **cleanup**: closing a client detaches its sessions and drops its replies.
 *
 * Space checks and ownership (agent/user) are interceptors of the host.
 *
 * @module
 */

import {
  CDP_COOKIE_DUMP_METHODS,
  CDP_DENIED_METHODS,
  CDP_DENIED_PREFIXES,
  CDP_ERROR,
  cdpMethodNotFoundMessage,
} from "@wwt/protocol";
import type {
  BrowserEventListener,
  CdpClientHandle,
  CdpClientKind,
  CdpClientOptions,
  CdpClientSink,
  CdpCommand,
  CdpErrorBody,
  CdpEvent,
  CdpInterceptor,
  CdpMux,
  ClientId,
  InterceptContext,
  InterceptDecision,
  InternalSession,
  SpaceId,
  Unsubscribe,
} from "@wwt/protocol";

import { HUMANIZED_METHODS } from "../input/humanizer.js";
import { InputTrace, inputTraceFromEnv } from "../input/trace.js";
import type { CdpReply, InputDispatcher, RawSend } from "../input/humanizer.js";

/** What the mux awaits around agent input (implemented by `ui/input-shield.ts`). */
export interface MuxInputGate {
  /** The shield's own session holding tab `tabTargetId` closed now (agent input is wrapped in it), or undefined. */
  closedBy(tabTargetId: string): string | undefined;
  /** Whether the tab is closed again right after the agent's input (read when it is written). */
  closeAfter(tabTargetId: string): boolean;
  /** Wheel windows: the page layer swallows the person's presses and keys (`on`) until shortly after (`!on`). */
  guard?(tabTargetId: string, on: boolean): Promise<void>;
  /** While a wheel's guard is still up: the agent's next input waits for it. */
  ready?(tabTargetId: string): Promise<void> | undefined;
}
import type { CdpTransport } from "./transport.js";

/** Transport-level error code sent when Chrome went away. */
export const MUX_DISCONNECTED_CODE = "BTWIN_TASK_HOST_DISCONNECTED";
/** Transport-level error code for an unusable command. */
export const MUX_SEND_FAILED_CODE = "BTWIN_CDP_SEND_FAILED";

/** Options of {@link CdpMuxImpl}. */
export interface CdpMuxOptions {
  /** Humanizer for SDK `Input.*`. Absent = input goes through unchanged (and unlogged). */
  input?: InputDispatcher;
  /** Apply the default deny list to SDK clients (default `true`). */
  denyList?: boolean;
  /**
   * Upper bound (ms) a measuring command ({@link MEASURE_METHODS}) waits for a carried wheel
   * remainder to be sent and acked first; 0 = do not wait (seen on Windows).
   * Default {@link WHEEL_FLUSH_WAIT_MS}, or `WWT_WHEEL_FLUSH_WAIT_MS`.
   */
  wheelFlushWaitMs?: number;
  /** File for the input trace (see `input/trace.ts`); default from `WWT_INPUT_TRACE`, unset = off. */
  inputTrace?: string;
}


/**
 * Default of {@link CdpMuxOptions.wheelFlushWaitMs}. The remainder waits for its tick gap
 * (`wheelGapMs`, up to 120 ms) and then its ack (~10–45 ms); 400 covers that with room and still
 * bounds a command stuck behind an input whose ack never comes (alert(): contract 4.4).
 */
export const WHEEL_FLUSH_WAIT_MS = 400;

/** Environment override of {@link WHEEL_FLUSH_WAIT_MS} (ms; `0` turns the wait off). */
export const WWT_WHEEL_FLUSH_WAIT_MS_ENV = "WWT_WHEEL_FLUSH_WAIT_MS";

/** Reads {@link WWT_WHEEL_FLUSH_WAIT_MS_ENV}; unset or invalid → {@link WHEEL_FLUSH_WAIT_MS}. */
export function wheelFlushWaitFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env[WWT_WHEEL_FLUSH_WAIT_MS_ENV];
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : WHEEL_FLUSH_WAIT_MS;
}

/**
 * Commands that read layout (the SDK's scroll-into-view / hit-test evaluations and box queries).
 * With a wheel remainder pending they run after it, so the page they measure is the page the
 * following click lands on. Without this, the remainder was sent 30–120 ms after the measurement
 * had started, passed its two-frame stability check, and moved the target under the coming
 * click (E2E ":has-text routes a trusted click into a same-origin iframe" on Windows, "idle").
 * `Page.*` (dialogs, file chooser) never waits.
 */
export const MEASURE_METHODS: ReadonlySet<string> = new Set([
  "Runtime.callFunctionOn",
  "Runtime.evaluate",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.scrollIntoViewIfNeeded",
]);

/** Counters for diagnostics and tests. */
export interface CdpMuxStats {
  /** Messages forwarded to Chrome. */
  sent: number;
  /** Replies routed to clients without parsing. */
  repliesRaw: number;
  /** Replies that had to be parsed (attach, internal calls). */
  repliesParsed: number;
  /** Events received. */
  events: number;
  /** Events fully parsed by the mux itself. */
  eventsParsed: number;
}

/** Target info as Chrome reports it. */
export interface TargetInfoLike {
  targetId: string;
  type: string;
  url?: string;
  title?: string;
  attached?: boolean;
  openerId?: string;
  browserContextId?: string;
  [key: string]: unknown;
}

interface ClientState {
  id: ClientId;
  kind: CdpClientKind;
  label?: string;
  sink: CdpClientSink;
  spaceId?: SpaceId;
  discover: boolean;
  closed: boolean;
  /** Domains the client used at browser level (gets that domain's browser-level events). */
  domains: Set<string>;
  tail: Promise<void>;
  depth: number;
}

interface Pending {
  client?: ClientState;
  origId: number;
  method: string;
  /** `params.targetId` of attach commands. */
  targetId?: string;
  /** Owner to record for attach commands issued by the daemon. */
  ownerId?: string;
  /** Internal call: gets the parsed reply. */
  resolve?: (reply: CdpReply) => void;
  /** Session the command was sent on (answered by the mux if that session detaches first). */
  sessionId?: string;
  /** Input trace line, written with the answer time when the reply comes. */
  trace?: { at: number; line: Record<string, unknown> };
}

/** Chrome's own answer for a command on an unknown session; also used for commands a detaching session drops. */
const SESSION_GONE = { code: -32001, message: "Session with given id not found." } as const;

const HEAD_ID = /^\{"id":(\d+)/;
const HEAD_METHOD = /^\{"method":"([^"]+)"/;
const TAIL_SESSION = /,"sessionId":"([^"]+)"\}$/;
const ATTACH_METHODS = new Set(["Target.attachToTarget", "Target.attachToBrowserTarget"]);
const DISCOVER_EVENTS = new Set(["Target.targetCreated", "Target.targetDestroyed", "Target.targetInfoChanged"]);
const DENIED = new Set(CDP_DENIED_METHODS);
const COOKIE_DUMPS = new Set(CDP_COOKIE_DUMP_METHODS);
const INTERNAL_PREFIX = "internal:";

function errorOf(reply: CdpReply, method: string): Error {
  const e = reply.error as CdpErrorBody;
  return Object.assign(new Error(e.message || `${method} failed`), { code: e.code, data: e.data, method });
}

/** Real multiplexer. */
/**
 * A wheel event is routed after a hit test, so the shielded tab stays open until Chrome answers it; forwarded wheel
 * input (no reply here) keeps it open this long (ms). Page input in these windows is not used for take-over.
 */
const LATE_INPUT_CLOSE_MS = 80;
/** After Chrome answered a late event, the tab stays open this much longer for the routing in another process (ms). */
const ROUTE_MARGIN_MS = Number(process.env.WWT_SHIELD_ROUTE_MS ?? "") >= 0 && process.env.WWT_SHIELD_ROUTE_MS !== undefined ? Number(process.env.WWT_SHIELD_ROUTE_MS) : 0;
const lateCloseMs = () => (Number(process.env.WWT_SHIELD_LATE_MS) >= 0 && process.env.WWT_SHIELD_LATE_MS !== undefined ? Number(process.env.WWT_SHIELD_LATE_MS) : LATE_INPUT_CLOSE_MS);

export class CdpMuxImpl implements CdpMux {
  /** Counters. */
  readonly stats: CdpMuxStats = { sent: 0, repliesRaw: 0, repliesParsed: 0, events: 0, eventsParsed: 0 };
  private readonly clients = new Map<ClientId, ClientState>();
  private readonly pending = new Map<number, Pending>();
  private readonly owners = new Map<string, string>();
  private readonly targetsOfSession = new Map<string, string>();
  /** Shielded tabs: agent events still open for a late close (see `throughShield`). */
  private readonly lateInFlight = new Map<string, number>();
  private readonly parents = new Map<string, string>();
  private readonly interceptors: { pattern: string; handler: CdpInterceptor }[] = [];
  private readonly browserListeners = new Set<BrowserEventListener>();
  private readonly internalListeners = new Map<string, Set<(e: CdpEvent) => void>>();
  private readonly disconnectListeners = new Set<(reason?: Error) => void>();
  private readonly known = new Map<string, TargetInfoLike>();
  private readonly input?: InputDispatcher;
  private readonly denyList: boolean;
  private readonly wheelFlushWaitMs: number;
  private readonly trace?: InputTrace;
  private readonly unsubscribe: Unsubscribe[] = [];
  private nextId = 1;
  private internalCount = 0;
  private discoverOn: Promise<void> | undefined;
  private disconnected = false;

  /** Raw send used by the humanizer (bypasses interceptors). */
  readonly rawSend: RawSend = (method, params, sessionId) => this.call(method, params, sessionId);

  /** Awaited around every agent `Input.*` to a tab (input shield, `ui/input-shield.ts`). */
  private inputGate: MuxInputGate | undefined;

  /** Sets (or clears) the gate awaited around agent `Input.*` commands. */
  setInputGate(gate: MuxInputGate | undefined): void {
    this.inputGate = gate;
  }

  /**
   * One agent input to a shielded tab: "accept input", the input, "ignore input" are written back to back in the same
   * turn, so Chrome takes only what lies between them in its queue — the agent's own event — and the person's input
   * stays dropped. Not shielded: the input alone.
   */
  private throughShield<T>(tab: string, send: () => T, wheelLike = false, mouse = false): T | Promise<Awaited<T>> {
    const gate = this.inputGate;
    // A mouse event over a cross-site frame is also routed after a hit test (in another process): on a tab with such a
    // frame, mouse events keep the tab open until Chrome answered too (no layer guard: it cannot tell the agent's
    // presses from a person's; page input in these windows is still not used for take-over).
    const late = wheelLike || (mouse && process.env.WWT_SHIELD_FRAME_LATE !== "0" && this.hasCrossSiteFrame(tab));
    // The page layer still swallows presses after the previous wheel: the agent's input waits until it stopped.
    const pending = wheelLike ? undefined : gate?.ready?.(tab); // a wheel run keeps going; everything else waits
    if (pending) return pending.then(() => this.throughShield(tab, send, wheelLike, mouse)) as Promise<Awaited<T>>;
    if (late && wheelLike && gate?.guard && process.env.WWT_SHIELD_GUARD !== "0" && gate.closedBy(tab)) {
      // A wheel keeps the tab open until Chrome answers: the page layer first swallows the person's presses and keys.
      return gate.guard(tab, true).then(() => this.throughShieldNow(tab, send, true)) as Promise<Awaited<T>>;
    }
    return this.throughShieldNow(tab, send, late);
  }

  private throughShieldNow<T>(tab: string, send: () => T, late: boolean): T {
    const gate = this.inputGate;
    const sid = gate?.closedBy(tab);
    if (!gate || !sid) return send();
    void this.callNow("Input.setIgnoreInputEvents", { ignore: false }, sid);
    const r = send();
    // Late events can overlap (the SDK sends the next before the previous is answered): the tab closes only when the
    // last one in flight is done, else a close would drop the next event while it is still being routed.
    if (late) this.lateInFlight.set(tab, (this.lateInFlight.get(tab) ?? 0) + 1);
    const close = () => {
      if (late) {
        const n = (this.lateInFlight.get(tab) ?? 1) - 1;
        if (n > 0) {
          this.lateInFlight.set(tab, n);
          return;
        }
        this.lateInFlight.delete(tab);
      } else if ((this.lateInFlight.get(tab) ?? 0) > 0) return; // a late event is still routed: its close closes the tab
      void this.callNow("Input.setIgnoreInputEvents", { ignore: gate.closeAfter(tab) }, sid);
      if (late) void gate.guard?.(tab, false);
    };
    // A wheel is routed to its frame after a hit test that Chrome does later; closing in the same turn would drop it,
    // so the tab closes when Chrome answered (a short window for wheel input only).
    // Chrome answers before a hit test in another process has routed the event: close a little after the answer.
    const after = () => void setTimeout(close, ROUTE_MARGIN_MS).unref?.();
    if (late && r && typeof (r as { then?: unknown }).then === "function") void (r as unknown as Promise<unknown>).then(after, after);
    else if (late) setTimeout(close, lateCloseMs()).unref?.(); // forwarded as is: no reply to wait for here
    else close();
    return r;
  }

  /** Whether a tab has a cross-site frame attached (its own session under the tab's). */
  private hasCrossSiteFrame(tab: string): boolean {
    for (const child of this.parents.keys()) {
      const t = this.targetsOfSession.get(child);
      if (t && this.known.get(t)?.type === "iframe" && this.tabTargetOf(child) === tab) return true;
    }
    return false;
  }

  /** Agent input Chrome routes after a later hit test (see {@link CdpMuxImpl.throughShield}). */
  private static lateInput(method: string, params: Record<string, unknown> | undefined): boolean {
    return method === "Input.synthesizeScrollGesture" || (method === "Input.dispatchMouseEvent" && params?.type === "mouseWheel");
  }

  /** Tab target of an agent `Input.*` command that the gate must open first, or undefined. */
  private gatedTab(method: string, sessionId: string | undefined): string | undefined {
    if (!this.inputGate || !sessionId || !method.startsWith("Input.") || method === "Input.setIgnoreInputEvents") return undefined;
    return this.tabTargetOf(sessionId);
  }

  /** See `CdpMux.agentInput` (protocol): daemon-made agent input through the humanizer. */
  agentInput(method: string, params: Record<string, unknown>, sessionId: string): Promise<CdpReply> {
    const targetId = this.targetsOfSession.get(sessionId);
    if (!this.input || !targetId || !HUMANIZED_METHODS.has(method)) return this.call(method, params, sessionId);
    const at = Date.now();
    return this.input.dispatch({ method, params, sessionId, targetId, tabTargetId: this.tabTargetOf(sessionId) }, this.rawSend).then((reply) => {
      this.trace?.write({ t: at, ...InputTrace.brief("daemon", method, params, sessionId), ms: Date.now() - at, ...(reply.error || reply.transportError ? { err: true } : {}) });
      return reply;
    });
  }

  constructor(
    private readonly transport: CdpTransport,
    options: CdpMuxOptions = {},
  ) {
    this.input = options.input;
    this.denyList = options.denyList ?? true;
    this.wheelFlushWaitMs = options.wheelFlushWaitMs ?? wheelFlushWaitFromEnv();
    this.trace = options.inputTrace !== undefined ? inputTraceFromEnv({ WWT_INPUT_TRACE: options.inputTrace }) : inputTraceFromEnv();
    this.unsubscribe.push(transport.onMessage((payload) => this.onChrome(payload)));
    if (transport.onClose) this.unsubscribe.push(transport.onClose((reason) => this.handleDisconnect(reason)));
  }

  /** Turns target discovery on for the connection (idempotent). Call once after connect. */
  start(): Promise<void> {
    this.discoverOn ??= this.call("Target.setDiscoverTargets", { discover: true }).then((r) => {
      if (r.error) {
        this.discoverOn = undefined;
        throw errorOf(r, "Target.setDiscoverTargets");
      }
    });
    return this.discoverOn;
  }

  /** `true` after Chrome's connection closed. */
  get isDisconnected(): boolean {
    return this.disconnected;
  }

  /** Called once when the Chrome connection closes. */
  onDisconnect(listener: (reason?: Error) => void): Unsubscribe {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  /** Last known info of a target (from discovery). */
  targetInfo(targetId: string): TargetInfoLike | undefined {
    return this.known.get(targetId);
  }

  /** All known targets (from discovery). */
  targets(): TargetInfoLike[] {
    return [...this.known.values()];
  }

  /** Open client ids. */
  clientIds(): ClientId[] {
    return [...this.clients.keys()];
  }

  /** Sessions owned by a client (diagnostics, tests). */
  sessionsOf(clientId: ClientId): string[] {
    return [...this.owners].filter(([, o]) => o === clientId).map(([s]) => s);
  }

  /** Number of replies the mux is still waiting for. */
  get pendingCount(): number {
    return this.pending.size;
  }

  // ------------------------------------------------------------------ CdpMux

  openClient(clientId: ClientId, sink: CdpClientSink, options: CdpClientOptions = {}): CdpClientHandle {
    if (this.clients.has(clientId)) throw new Error(`client already open: ${clientId}`);
    if (clientId.startsWith(INTERNAL_PREFIX)) throw new Error(`reserved client id: ${clientId}`);
    const state: ClientState = {
      id: clientId,
      kind: options.kind ?? "sdk",
      label: options.label,
      sink,
      discover: false,
      closed: false,
      domains: new Set(),
      tail: Promise.resolve(),
      depth: 0,
    };
    this.clients.set(clientId, state);
    return {
      clientId,
      send: (payloadJson) => this.fromClient(state, payloadJson),
      selectSpace: (spaceId) => {
        state.spaceId = spaceId;
      },
      close: () => this.closeClient(state),
    };
  }

  async internalSession(targetId: string): Promise<InternalSession> {
    const ownerId = `${INTERNAL_PREFIX}${++this.internalCount}`;
    const listeners = new Set<(e: CdpEvent) => void>();
    this.internalListeners.set(ownerId, listeners);
    const reply = await this.call("Target.attachToTarget", { targetId, flatten: true }, undefined, ownerId);
    if (reply.error) {
      this.internalListeners.delete(ownerId);
      throw errorOf(reply, "Target.attachToTarget");
    }
    const sessionId = String(reply.result?.sessionId);
    this.owners.set(sessionId, ownerId);
    this.targetsOfSession.set(sessionId, targetId);
    let detached = false;
    return {
      sessionId,
      targetId,
      send: (method, params) => this.browserCall(method, params, sessionId),
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      detach: async () => {
        if (detached) return;
        detached = true;
        await this.call("Target.detachFromTarget", { sessionId });
        this.dropSession(sessionId);
        this.internalListeners.delete(ownerId);
      },
    };
  }

  registerInterceptor(method: string, handler: CdpInterceptor): Unsubscribe {
    const entry = { pattern: method, handler };
    this.interceptors.push(entry);
    return () => {
      const i = this.interceptors.indexOf(entry);
      if (i >= 0) this.interceptors.splice(i, 1);
    };
  }

  onBrowserEvent(listener: BrowserEventListener): Unsubscribe {
    this.browserListeners.add(listener);
    return () => this.browserListeners.delete(listener);
  }

  sessionOwner(sessionId: string): ClientId | undefined {
    return this.owners.get(sessionId);
  }

  sessionTarget(sessionId: string): string | undefined {
    return this.targetsOfSession.get(sessionId);
  }

  /**
   * Top-level target of a session: walks child sessions (OOPIF, workers) up to
   * the session attached directly (normally the tab's page target).
   */
  tabTargetOf(sessionId: string): string | undefined {
    let sid = sessionId;
    for (let depth = 0; depth < 32; depth++) {
      const parent = this.parents.get(sid);
      if (!parent || !this.targetsOfSession.has(parent)) break;
      sid = parent;
    }
    return this.targetsOfSession.get(sid);
  }

  async browserCall(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    const reply = await this.call(method, params, sessionId);
    if (reply.error) throw errorOf(reply, method);
    return reply.result ?? {};
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => this.closeClient(c)));
    for (const u of this.unsubscribe) u();
    this.unsubscribe.length = 0;
  }

  // -------------------------------------------------------------- internals

  /** Sends a daemon command and resolves with the parsed reply (never rejects). */
  private call(method: string, params: Record<string, unknown> = {}, sessionId?: string, ownerId?: string): Promise<CdpReply> {
    const tab = this.gatedTab(method, sessionId);
    if (tab) return this.throughShield(tab, () => this.callNow(method, params, sessionId, ownerId), CdpMuxImpl.lateInput(method, params), method === "Input.dispatchMouseEvent") as Promise<CdpReply>;
    return this.callNow(method, params, sessionId, ownerId);
  }

  private callNow(method: string, params: Record<string, unknown>, sessionId?: string, ownerId?: string): Promise<CdpReply> {
    if (this.disconnected) return Promise.resolve({ error: { code: CDP_ERROR.SERVER_ERROR, message: "Browser connection closed" } });
    return new Promise((resolve) => {
      const id = this.nextId++;
      this.pending.set(id, {
        origId: id,
        method,
        resolve,
        ownerId,
        targetId: typeof params.targetId === "string" ? params.targetId : undefined,
        sessionId,
        ...(this.trace && sessionId && (method.startsWith("Input.") || method === "Runtime.evaluate")
          ? { trace: { at: Date.now(), line: InputTrace.brief("raw", method, params, sessionId) } }
          : {}),
      });
      this.write(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  private write(payload: string): void {
    this.stats.sent++;
    this.transport.send(payload);
  }

  private matches(pattern: string, method: string): boolean {
    if (pattern === "*") return true;
    return pattern.endsWith(".*") ? method.startsWith(pattern.slice(0, -1)) : pattern === method;
  }

  private fromClient(client: ClientState, payloadJson: string): void {
    if (client.closed) return;
    if (client.depth > 0) {
      client.depth++;
      client.tail = client.tail.then(() => this.process(client, payloadJson)).finally(() => {
        client.depth--;
      });
      return;
    }
    let r: void | Promise<void>;
    try {
      r = this.process(client, payloadJson);
    } catch (err) {
      client.sink.sendError(err instanceof Error ? err.message : String(err), MUX_SEND_FAILED_CODE);
      return;
    }
    if (r) {
      client.depth++;
      client.tail = r
        .catch((err) => client.sink.sendError(err instanceof Error ? err.message : String(err), MUX_SEND_FAILED_CODE))
        .finally(() => {
          client.depth--;
        });
    }
  }

  private process(client: ClientState, payloadJson: string): void | Promise<void> {
    if (client.closed) return;
    if (this.disconnected) {
      client.sink.sendError("Browser connection closed", MUX_DISCONNECTED_CODE);
      return;
    }
    let command: CdpCommand;
    try {
      command = JSON.parse(payloadJson) as CdpCommand;
    } catch {
      client.sink.sendError("Invalid CDP message JSON", MUX_SEND_FAILED_CODE);
      return;
    }
    if (!command || typeof command.id !== "number" || typeof command.method !== "string") {
      client.sink.sendError("CDP message needs a numeric id and a method", MUX_SEND_FAILED_CODE);
      return;
    }
    if (client.kind === "internal") return this.forward(client, command, payloadJson);

    if (this.denyList && this.denied(command)) {
      return this.reply(client, command, {
        error: { code: CDP_ERROR.METHOD_NOT_FOUND, message: cdpMethodNotFoundMessage(command.method) },
      });
    }
    const handlers = this.interceptors.filter((i) => this.matches(i.pattern, command.method));
    if (handlers.length) {
      return this.intercept(client, command, handlers).then((next) => {
        if (next) return this.afterIntercept(client, next, next === command ? payloadJson : undefined);
      });
    }
    return this.afterIntercept(client, command, payloadJson);
  }

  private denied(command: CdpCommand): boolean {
    const m = command.method;
    if (DENIED.has(m)) return true;
    for (const p of CDP_DENIED_PREFIXES) if (m.startsWith(p)) return true;
    if (COOKIE_DUMPS.has(m)) {
      if (m !== "Network.getCookies") return true;
      const urls = command.params?.urls;
      return !(Array.isArray(urls) && urls.length > 0);
    }
    if (m === "Target.setAutoAttach" && !command.sessionId) return true;
    return false;
  }

  private async intercept(
    client: ClientState,
    command: CdpCommand,
    handlers: { pattern: string; handler: CdpInterceptor }[],
  ): Promise<CdpCommand | undefined> {
    let current = command;
    for (const { handler } of handlers) {
      const ctx: InterceptContext = {
        clientId: client.id,
        clientKind: client.kind,
        spaceId: client.spaceId,
        command: current,
        targetId: current.sessionId ? this.targetsOfSession.get(current.sessionId) : undefined,
        forward: (method, params, sessionId) => this.browserCall(method, params ?? {}, sessionId),
        emitToClient: (event) => {
          if (!client.closed) client.sink.message(JSON.stringify(event));
        },
      };
      let decision: InterceptDecision | undefined;
      try {
        decision = await handler(ctx);
      } catch (err) {
        this.reply(client, current, {
          error: { code: CDP_ERROR.SERVER_ERROR, message: err instanceof Error ? err.message : String(err) },
        });
        return undefined;
      }
      if (client.closed) return undefined;
      if (!decision || decision.kind === "pass") continue;
      switch (decision.kind) {
        case "respond":
          this.reply(client, current, { result: decision.result });
          return undefined;
        case "error":
          this.reply(client, current, { error: { code: decision.code, message: decision.message } });
          return undefined;
        case "sendError":
          client.sink.sendError(decision.message, decision.error_code);
          return undefined;
        case "replace":
          current = {
            id: current.id,
            method: decision.method,
            ...(decision.params ? { params: decision.params } : {}),
            ...(decision.sessionId ?? current.sessionId ? { sessionId: decision.sessionId ?? current.sessionId } : {}),
          };
          return current;
      }
    }
    return current;
  }

  private afterIntercept(client: ClientState, command: CdpCommand, raw: string | undefined): void | Promise<void> {
    if (command.method === "Target.setDiscoverTargets") return this.virtualDiscover(client, command);
    const sessionId = command.sessionId;
    if (this.input && sessionId) {
      const targetId = this.targetsOfSession.get(sessionId);
      if (targetId) {
        if (HUMANIZED_METHODS.has(command.method)) {
          // Not awaited in the client queue: the humanizer serializes per target.
          const at = Date.now();
          void this.input
            .dispatch({ method: command.method, params: command.params ?? {}, sessionId, targetId, tabTargetId: this.tabTargetOf(sessionId) }, this.rawSend)
            .then((reply) => {
              this.trace?.write({ t: at, ...InputTrace.brief("sdk", command.method, command.params, sessionId), ms: Date.now() - at, ...(reply.error || reply.transportError ? { err: true } : {}) });
              this.reply(client, command, reply);
            });
          return;
        }
        if (this.input.hasPending(targetId)) {
          // Send the carried wheel remainder, but never make a non-input command
          // wait for the input queue: an input whose ack is blocked (e.g. a click
          // that opened alert()) would hold Page.handleJavaScriptDialog — the
          // very command that unblocks it (native contract 4.4).
          // A measuring command waits for it, bounded (see MEASURE_METHODS).
          const flushed = this.input.flush(targetId).catch(() => undefined);
          if (this.wheelFlushWaitMs > 0 && MEASURE_METHODS.has(command.method) && !this.input.wheelSlow?.(targetId)) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const cap = new Promise<void>((resolve) => (timer = setTimeout(resolve, this.wheelFlushWaitMs)));
            return Promise.race([flushed, cap]).then(() => {
              clearTimeout(timer);
              this.forward(client, command, raw);
            });
          }
        }
      }
    }
    const tab = this.gatedTab(command.method, sessionId);
    if (tab) {
      // Input the humanizer does not handle (or all input with WWT_INPUT=direct): through the shield like the rest.
      const done = this.throughShield(tab, () => this.forward(client, command, raw), CdpMuxImpl.lateInput(command.method, command.params as Record<string, unknown> | undefined), command.method === "Input.dispatchMouseEvent");
      return done instanceof Promise ? done.then(() => undefined) : undefined;
    }
    return this.forward(client, command, raw);
  }

  private async virtualDiscover(client: ClientState, command: CdpCommand): Promise<void> {
    const on = !!command.params?.discover;
    try {
      await this.start();
    } catch (err) {
      this.reply(client, command, {
        error: { code: CDP_ERROR.SERVER_ERROR, message: err instanceof Error ? err.message : String(err) },
      });
      return;
    }
    const wasOn = client.discover;
    client.discover = on;
    this.reply(client, command, { result: {} });
    if (on && !wasOn && !client.closed) {
      // Chrome replays existing targets when discovery is turned on; do the same.
      for (const info of this.known.values()) {
        client.sink.message(JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: info } }));
      }
    }
  }

  private forward(client: ClientState, command: CdpCommand, raw: string | undefined): void {
    if (client.closed) return;
    if (this.disconnected) {
      client.sink.sendError("Browser connection closed", MUX_DISCONNECTED_CODE);
      return;
    }
    const id = this.nextId++;
    const params = command.params;
    this.pending.set(id, {
      client,
      origId: command.id,
      method: command.method,
      targetId: ATTACH_METHODS.has(command.method) && typeof params?.targetId === "string" ? params.targetId : undefined,
      sessionId: command.sessionId,
      ...(this.trace && command.sessionId && client.kind === "sdk"
        ? { trace: { at: Date.now(), line: InputTrace.brief("sdk", command.method, params, command.sessionId) } }
        : {}),
    });
    if (!command.sessionId) {
      const dot = command.method.indexOf(".");
      if (dot > 0) client.domains.add(command.method.slice(0, dot));
    }
    let out: string | undefined;
    if (raw !== undefined) {
      const m = HEAD_ID.exec(raw);
      if (m) out = `{"id":${id}${raw.slice(m[0].length)}`;
    }
    this.write(out ?? JSON.stringify({ ...command, id }));
  }

  private reply(client: ClientState, command: CdpCommand, body: CdpReply): void {
    if (client.closed) return;
    if (body.transportError) {
      client.sink.sendError(body.transportError.message, body.transportError.error_code);
      return;
    }
    const msg: Record<string, unknown> = { id: command.id };
    if (body.error) msg.error = body.error;
    else msg.result = body.result ?? {};
    if (command.sessionId) msg.sessionId = command.sessionId;
    client.sink.message(JSON.stringify(msg));
  }

  // ---------------------------------------------------------- Chrome → mux

  private onChrome(payload: string): void {
    const head = HEAD_ID.exec(payload);
    if (head) return this.onReply(payload, Number(head[1]), head[0].length);
    const mm = HEAD_METHOD.exec(payload);
    if (mm) {
      const tail = TAIL_SESSION.exec(payload.length > 128 ? payload.slice(-128) : payload);
      if (tail) return this.onEvent(payload, mm[1], tail[1]);
      // Chrome puts "sessionId" last; anything else that mentions it is parsed once below.
      if (payload.indexOf('"sessionId"') < 0) return this.onEvent(payload, mm[1], undefined);
    }
    // Unexpected field order: parse once.
    let msg: any;
    try {
      msg = JSON.parse(payload);
    } catch {
      return;
    }
    if (typeof msg?.id === "number") return this.onReply(payload, msg.id, -1, msg);
    if (typeof msg?.method === "string") return this.onEvent(payload, msg.method, msg.sessionId, msg);
  }

  private onReply(payload: string, id: number, headLen: number, parsed?: any): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (p.trace) {
      const extra: Record<string, unknown> = payload.includes('"error":{') ? { err: true } : {};
      // The SDK's scroll-into-view / click-point answer (`{scroll:{…}}` or `{x,y}`): the distance left to the target.
      if (p.method === "Runtime.callFunctionOn" && payload.length < 4000) {
        try {
          const v = (parsed ?? JSON.parse(payload))?.result?.result?.value;
          if (v !== undefined) extra.value = JSON.stringify(v).slice(0, 300);
        } catch {
          /* diagnostics only */
        }
      }
      this.trace?.write({ t: p.trace.at, ...p.trace.line, ms: Date.now() - p.trace.at, ...extra });
    }
    if (p.resolve) {
      this.stats.repliesParsed++;
      const msg = parsed ?? JSON.parse(payload);
      if (ATTACH_METHODS.has(p.method) && msg.result?.sessionId && p.ownerId) {
        const sid = String(msg.result.sessionId);
        this.owners.set(sid, p.ownerId);
        if (p.targetId) this.targetsOfSession.set(sid, p.targetId);
      }
      p.resolve(msg.error ? { error: msg.error } : { result: msg.result ?? {} });
      return;
    }
    const client = p.client;
    if (ATTACH_METHODS.has(p.method) && client) {
      this.stats.repliesParsed++;
      const msg = parsed ?? JSON.parse(payload);
      const sid = msg.result?.sessionId;
      if (typeof sid === "string") {
        if (client.closed) {
          // Attached for a client that is gone: let go right away.
          void this.call("Target.detachFromTarget", { sessionId: sid });
          return;
        }
        this.owners.set(sid, client.id);
        if (p.targetId) this.targetsOfSession.set(sid, p.targetId);
      }
    } else {
      this.stats.repliesRaw++;
    }
    if (!client || client.closed) return;
    client.sink.message(headLen >= 0 ? `{"id":${p.origId}${payload.slice(headLen)}` : JSON.stringify({ ...parsed, id: p.origId }));
  }

  private onEvent(payload: string, method: string, sessionId: string | undefined, parsed?: any): void {
    this.stats.events++;
    let msg = parsed;
    const full = (): any => {
      if (!msg) {
        this.stats.eventsParsed++;
        msg = JSON.parse(payload);
      }
      return msg;
    };
    if (method.startsWith("Target.")) full();

    if (this.browserListeners.size) {
      const event: CdpEvent = msg
        ? { method, params: msg.params, ...(sessionId ? { sessionId } : {}) }
        : lazyEvent(method, sessionId, full);
      for (const l of [...this.browserListeners]) {
        try {
          l(event);
        } catch {
          /* listener bug must not break routing */
        }
      }
    }

    if (method === "Target.attachedToTarget") return this.onAttached(payload, full(), sessionId);
    if (method === "Target.detachedFromTarget") return this.onDetached(payload, full(), sessionId);

    if (sessionId) {
      const owner = this.owners.get(sessionId);
      if (!owner) return;
      if (owner.startsWith(INTERNAL_PREFIX)) {
        const ls = this.internalListeners.get(owner);
        if (ls?.size) {
          const m = full();
          const ev: CdpEvent = { method, params: m.params, sessionId };
          for (const l of [...ls]) l(ev);
        }
        return;
      }
      const c = this.clients.get(owner);
      if (c && !c.closed) c.sink.message(payload);
      return;
    }

    if (DISCOVER_EVENTS.has(method)) {
      const info = full().params?.targetInfo as TargetInfoLike | undefined;
      const targetId = method === "Target.targetDestroyed" ? String(full().params?.targetId) : info?.targetId;
      if (method === "Target.targetDestroyed") {
        if (targetId) {
          this.known.delete(targetId);
          this.input?.forget(targetId);
        }
      } else if (info?.targetId) {
        this.known.set(info.targetId, info);
      }
      for (const c of this.clients.values()) if (c.discover && !c.closed) c.sink.message(payload);
      return;
    }

    // Other browser-level events: to clients that used that domain at browser level.
    const dot = method.indexOf(".");
    const domain = dot > 0 ? method.slice(0, dot) : method;
    for (const c of this.clients.values()) if (!c.closed && c.domains.has(domain)) c.sink.message(payload);
  }

  private onAttached(payload: string, msg: any, parentSession: string | undefined): void {
    const child = String(msg.params?.sessionId ?? "");
    const targetId = String(msg.params?.targetInfo?.targetId ?? "");
    if (!child) return;
    if (targetId) this.targetsOfSession.set(child, targetId);
    let owner: string | undefined;
    if (parentSession) {
      owner = this.owners.get(parentSession);
      this.parents.set(child, parentSession);
    } else {
      owner = this.owners.get(child);
      if (!owner) {
        // The event can beat the attach reply: take the owner from the pending attach.
        for (const p of this.pending.values()) {
          if (ATTACH_METHODS.has(p.method) && p.targetId === targetId) {
            owner = p.ownerId ?? p.client?.id;
            break;
          }
        }
      }
    }
    if (!owner) return;
    this.owners.set(child, owner);
    this.deliverTo(owner, payload, msg, parentSession);
  }

  private onDetached(payload: string, msg: any, parentSession: string | undefined): void {
    const sid = String(msg.params?.sessionId ?? "");
    const owner = parentSession ? this.owners.get(parentSession) : this.owners.get(sid);
    if (owner) this.deliverTo(owner, payload, msg, parentSession);
    if (sid) this.dropSession(sid);
  }

  private deliverTo(owner: string, payload: string, msg: any, sessionId: string | undefined): void {
    if (owner.startsWith(INTERNAL_PREFIX)) {
      const ls = this.internalListeners.get(owner);
      if (ls?.size) {
        const ev: CdpEvent = { method: msg.method, params: msg.params, ...(sessionId ? { sessionId } : {}) };
        for (const l of [...ls]) l(ev);
      }
      return;
    }
    const c = this.clients.get(owner);
    if (c && !c.closed) c.sink.message(payload);
  }

  /**
   * Answers commands still pending on a session that went away: Chrome never replies to them
   * once the target detaches (seen with Chrome 157 when a tab closes right after a command,
   * e.g. focus emulation on a tab the agent closes), so waiters would hang forever.
   */
  private failPendingOn(sessionId: string): void {
    for (const [id, p] of this.pending) {
      if (p.sessionId !== sessionId) continue;
      this.pending.delete(id);
      if (p.resolve) p.resolve({ error: { ...SESSION_GONE } });
      else if (p.client && !p.client.closed) p.client.sink.message(JSON.stringify({ id: p.origId, error: { ...SESSION_GONE }, sessionId }));
    }
  }

  /** Forgets a session and its descendants. */
  private dropSession(sessionId: string): void {
    this.failPendingOn(sessionId);
    this.owners.delete(sessionId);
    this.targetsOfSession.delete(sessionId);
    this.parents.delete(sessionId);
    for (const [child, parent] of [...this.parents]) if (parent === sessionId) this.dropSession(child);
  }

  private async closeClient(client: ClientState): Promise<void> {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client.id);
    const owned = this.sessionsOf(client.id);
    const roots = owned.filter((s) => {
      const parent = this.parents.get(s);
      return !parent || this.owners.get(parent) !== client.id;
    });
    for (const s of owned) this.owners.delete(s);
    if (this.disconnected) {
      for (const s of owned) this.dropSession(s);
      return;
    }
    await Promise.all(
      roots.map(async (sessionId) => {
        await this.call("Target.detachFromTarget", { sessionId });
        this.dropSession(sessionId);
      }),
    );
    for (const s of owned) this.dropSession(s);
  }

  private handleDisconnect(reason?: Error): void {
    if (this.disconnected) return;
    this.disconnected = true;
    const notified = new Set<ClientState>();
    for (const p of this.pending.values()) {
      if (p.resolve) p.resolve({ error: { code: CDP_ERROR.SERVER_ERROR, message: "Browser connection closed" } });
      else if (p.client && !p.client.closed && !notified.has(p.client)) {
        notified.add(p.client);
        p.client.sink.sendError("Browser connection closed", MUX_DISCONNECTED_CODE);
      }
    }
    this.pending.clear();
    for (const l of [...this.disconnectListeners]) {
      try {
        l(reason);
      } catch {
        /* ignore */
      }
    }
  }
}

/** Event whose `params` are parsed on first access. */
function lazyEvent(method: string, sessionId: string | undefined, full: () => any): CdpEvent {
  const ev = { method } as CdpEvent;
  if (sessionId) ev.sessionId = sessionId;
  Object.defineProperty(ev, "params", { enumerable: true, configurable: true, get: () => full().params });
  return ev;
}
