/**
 * FakeMux — a simple reference {@link CdpMux} over a {@link FakeChrome} (or any
 * raw-JSON transport): id rewriting, session ownership (incl. child sessions),
 * per-client event routing, virtual `Target.setDiscoverTargets`, interceptors
 * and client cleanup. No humanizer, no Space checks: those belong
 * to the SDK host (fake or real) via interceptors.
 *
 * Also exports {@link FakeAgentInputLog}.
 *
 * @module
 */

import type {
  AgentInputLog,
  AgentInputRecord,
  BrowserEventListener,
  CdpClientHandle,
  CdpClientKind,
  CdpClientOptions,
  CdpClientSink,
  CdpCommand,
  CdpEvent,
  CdpInterceptor,
  CdpMux,
  CdpResponse,
  InterceptDecision,
  InternalSession,
} from "../cdp-mux.js";
import type { ClientId } from "../sdk-host.js";
import type { SpaceId, Unsubscribe } from "../space.js";

/** Raw transport the mux drives (FakeChrome satisfies it). */
export interface RawCdpTransport {
  /** Writes one JSON command. */
  send(payload: string): void;
  /** Receives every JSON message. */
  onMessage(listener: (payload: string) => void): Unsubscribe;
}

interface ClientState {
  id: ClientId;
  kind: CdpClientKind;
  sink: CdpClientSink;
  spaceId?: SpaceId;
  discover: boolean;
  closed: boolean;
}

interface Pending {
  client?: ClientState;
  origId: number;
  resolve?: (r: CdpResponse) => void;
  method: string;
}

const TARGET_EVENTS = new Set(["Target.targetCreated", "Target.targetDestroyed", "Target.targetInfoChanged"]);

/** Reference multiplexer used by fakes and contract tests. */
export class FakeMux implements CdpMux {
  private readonly clients = new Map<ClientId, ClientState>();
  private readonly pending = new Map<number, Pending>();
  private readonly owners = new Map<string, ClientId>();
  private readonly sessionTargets = new Map<string, string>();
  private readonly interceptors: { pattern: string; handler: CdpInterceptor }[] = [];
  private readonly browserListeners = new Set<BrowserEventListener>();
  private readonly internalListeners = new Map<string, Set<(e: CdpEvent) => void>>();
  private nextId = 1;
  private internalCount = 0;
  private discoverOn = false;
  private readonly detach: Unsubscribe;

  constructor(private readonly transport: RawCdpTransport) {
    this.detach = transport.onMessage((payload) => this.onChrome(payload));
  }

  openClient(clientId: ClientId, sink: CdpClientSink, options: CdpClientOptions = {}): CdpClientHandle {
    if (this.clients.has(clientId)) throw new Error(`client already open: ${clientId}`);
    const state: ClientState = { id: clientId, kind: options.kind ?? "sdk", sink, discover: false, closed: false };
    this.clients.set(clientId, state);
    return {
      clientId,
      send: (payloadJson) => void this.fromClient(state, payloadJson),
      selectSpace: (spaceId) => {
        state.spaceId = spaceId;
      },
      close: () => this.closeClient(state),
    };
  }

  async internalSession(targetId: string): Promise<InternalSession> {
    const clientId = `internal-${++this.internalCount}`;
    const result = await this.browserCall("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = String(result.sessionId);
    this.owners.set(sessionId, clientId);
    this.sessionTargets.set(sessionId, targetId);
    const listeners = new Set<(e: CdpEvent) => void>();
    this.internalListeners.set(sessionId, listeners);
    return {
      sessionId,
      targetId,
      send: (method, params) => this.browserCall(method, params, sessionId),
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      detach: async () => {
        this.internalListeners.delete(sessionId);
        await this.browserCall("Target.detachFromTarget", { sessionId }).catch(() => {});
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
    return this.sessionTargets.get(sessionId);
  }

  browserCall(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, {
        origId: id,
        method,
        resolve: (r) => {
          if (r.error) reject(Object.assign(new Error(r.error.message), { code: r.error.code }));
          else resolve(r.result ?? {});
        },
      });
      if (method === "Target.setDiscoverTargets" && params.discover) this.discoverOn = true;
      this.transport.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async dispose(): Promise<void> {
    for (const c of [...this.clients.values()]) await this.closeClient(c);
    this.detach();
  }

  private matches(pattern: string, method: string): boolean {
    if (pattern === "*") return true;
    return pattern.endsWith(".*") ? method.startsWith(pattern.slice(0, -1)) : pattern === method;
  }

  private async fromClient(client: ClientState, payloadJson: string): Promise<void> {
    if (client.closed) return;
    let command: CdpCommand;
    try {
      command = JSON.parse(payloadJson) as CdpCommand;
    } catch {
      client.sink.sendError("Invalid CDP message JSON", "BTWIN_CDP_SEND_FAILED");
      return;
    }
    const reply = (body: Omit<CdpResponse, "id">) =>
      client.sink.message(JSON.stringify({ id: command.id, ...body, ...(command.sessionId ? { sessionId: command.sessionId } : {}) }));

    if (client.kind === "sdk") {
      for (const { pattern, handler } of [...this.interceptors]) {
        if (!this.matches(pattern, command.method)) continue;
        const decision: InterceptDecision | undefined = await handler({
          clientId: client.id,
          clientKind: client.kind,
          spaceId: client.spaceId,
          command,
          targetId: command.sessionId ? this.sessionTargets.get(command.sessionId) : undefined,
          forward: (method, params, sessionId) => this.browserCall(method, params, sessionId),
          emitToClient: (event) => client.sink.message(JSON.stringify(event)),
        });
        if (!decision || decision.kind === "pass") continue;
        if (decision.kind === "respond") return reply({ result: decision.result });
        if (decision.kind === "error") return reply({ error: { code: decision.code, message: decision.message } });
        if (decision.kind === "sendError") return client.sink.sendError(decision.message, decision.error_code);
        command = { ...command, method: decision.method, params: decision.params, sessionId: decision.sessionId ?? command.sessionId };
        break;
      }
      if (command.method === "Target.setDiscoverTargets") {
        client.discover = !!command.params?.discover;
        if (!this.discoverOn) await this.browserCall("Target.setDiscoverTargets", { discover: true }).catch(() => {});
        return reply({ result: {} });
      }
    }
    const id = this.nextId++;
    this.pending.set(id, { client, origId: command.id, method: command.method });
    this.transport.send(JSON.stringify({ ...command, id }));
  }

  private onChrome(payload: string): void {
    const message = JSON.parse(payload) as CdpResponse & CdpEvent;
    if (typeof message.id === "number") {
      const p = this.pending.get(message.id);
      if (!p) return;
      this.pending.delete(message.id);
      if (p.method === "Target.attachToTarget" && message.result?.sessionId && p.client) {
        this.owners.set(String(message.result.sessionId), p.client.id);
      }
      if (p.resolve) return p.resolve(message);
      if (!p.client || p.client.closed) return;
      p.client.sink.message(JSON.stringify({ ...message, id: p.origId }));
      return;
    }
    const event = message as CdpEvent;
    for (const l of this.browserListeners) l(event);
    if (event.method === "Target.attachedToTarget") {
      const child = String(event.params?.sessionId);
      const targetId = String((event.params?.targetInfo as { targetId?: string })?.targetId ?? "");
      this.sessionTargets.set(child, targetId);
      const parentOwner = event.sessionId ? this.owners.get(event.sessionId) : undefined;
      if (parentOwner) this.owners.set(child, parentOwner);
    }
    if (event.method === "Target.detachedFromTarget") {
      const sid = String(event.params?.sessionId);
      const owner = this.owners.get(sid);
      this.owners.delete(sid);
      this.sessionTargets.delete(sid);
      this.internalListeners.delete(sid);
      const c = owner ? this.clients.get(owner) : undefined;
      if (c && !c.closed) c.sink.message(payload);
      return;
    }
    if (event.sessionId) {
      const internal = this.internalListeners.get(event.sessionId);
      if (internal) for (const l of internal) l(event);
      const owner = this.owners.get(event.sessionId);
      const c = owner ? this.clients.get(owner) : undefined;
      if (c && !c.closed) c.sink.message(payload);
      return;
    }
    if (TARGET_EVENTS.has(event.method)) {
      for (const c of this.clients.values()) if (c.discover && !c.closed) c.sink.message(payload);
      return;
    }
    if (event.method === "Target.attachedToTarget") {
      const owner = this.owners.get(String(event.params?.sessionId));
      const c = owner ? this.clients.get(owner) : undefined;
      if (c && !c.closed) c.sink.message(payload);
    }
  }

  private async closeClient(client: ClientState): Promise<void> {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client.id);
    for (const [id, p] of this.pending) if (p.client === client) this.pending.delete(id);
    const owned = [...this.owners].filter(([, owner]) => owner === client.id).map(([sid]) => sid);
    for (const sessionId of owned) {
      this.owners.delete(sessionId);
      await this.browserCall("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }
}

/** Array-backed {@link AgentInputLog}, capped at `capacity` records. */
export class FakeAgentInputLog implements AgentInputLog {
  /** All records, oldest first. */
  readonly records: AgentInputRecord[] = [];

  constructor(private readonly capacity = 10000) {}

  append(record: AgentInputRecord): AgentInputRecord {
    this.records.push(record);
    if (this.records.length > this.capacity) this.records.shift();
    return record;
  }

  ack(record: AgentInputRecord, ackAt: number): void {
    record.ackAt = ackAt;
  }

  query(targetId: string, sinceMs: number): AgentInputRecord[] {
    return this.records.filter((r) => r.targetId === targetId && r.sentAt >= sinceMs);
  }
}
