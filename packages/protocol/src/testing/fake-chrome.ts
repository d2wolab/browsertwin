/**
 * FakeChrome — an in-memory browser that speaks raw CDP JSON, with recording
 * and scripted replay. Enough of `Target.*`, `Browser.*`, `Page.*`, `Runtime.*`
 * for the mux, the SDK host and the contract tests; anything else answers
 * `-32601 '<method>' wasn't found` like Chrome.
 *
 * Not a product implementation: no rendering, no real navigation.
 *
 * @module
 */

import { cdpMethodNotFoundMessage, CDP_ERROR } from "../cdp-mux.js";
import type { CdpCommand, CdpEvent, CdpResponse } from "../cdp-mux.js";
import type { Unsubscribe } from "../space.js";

/** One page target of the fake. */
export interface FakeTarget {
  /** Target id. */
  targetId: string;
  /** Always `page` here. */
  type: "page";
  /** URL. */
  url: string;
  /** Title. */
  title: string;
  /** Window. */
  windowId: number;
  /** Opener. */
  openerId?: string;
  /** Loader id (changes on navigation). */
  loaderId: string;
}

/** One exchange kept by the recorder. */
export interface FakeExchange {
  /** Command as received (Chrome-side id). */
  command: CdpCommand;
  /** Response sent. */
  response: CdpResponse;
  /** Events emitted while handling. */
  events: CdpEvent[];
}

/** Scripted reply used in replay mode (matched by method, then by params if given). */
export interface FakeScriptEntry {
  /** Method to match. */
  method: string;
  /** If present, params must deep-equal. */
  params?: Record<string, unknown>;
  /** Result to send. */
  result?: Record<string, unknown>;
  /** Error to send instead. */
  error?: { code: number; message: string };
  /** Events to emit after the response. */
  events?: CdpEvent[];
  /** Consume once (default) or keep. */
  repeat?: boolean;
}

/** Handler override: return `undefined` to fall back to the built-in model. */
export type FakeHandler = (
  params: Record<string, unknown>,
  ctx: { sessionId?: string; targetId?: string; emit: (event: CdpEvent) => void },
) => Record<string, unknown> | { error: { code: number; message: string } } | undefined | "hold";

/** Options. */
export interface FakeChromeOptions {
  /** Version reported by `Browser.getVersion`. */
  version?: string;
  /** Replay script consulted before the built-in model. */
  script?: FakeScriptEntry[];
  /** Deliver asynchronously (default true, like a pipe). */
  async?: boolean;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * In-memory Chrome. Feed it raw JSON with {@link FakeChrome.send}; listen with
 * {@link FakeChrome.onMessage}. Every received command is in {@link FakeChrome.log}.
 */
export class FakeChrome {
  /** Version string. */
  readonly version: string;
  /** Every command received, in order. */
  readonly log: CdpCommand[] = [];
  /** Exchanges (recording). */
  readonly recording: FakeExchange[] = [];
  /** Targets by id. */
  readonly targets = new Map<string, FakeTarget>();
  /** sessionId → targetId. */
  readonly sessions = new Map<string, string>();
  /** Window ids in creation order; last = "last active". */
  readonly windows: number[] = [];
  /** Active tab per window. */
  readonly activeTab = new Map<number, string>();
  /** Sessions with `Runtime.enable` actually sent. */
  readonly runtimeEnabled = new Set<string>();
  /** JS dialogs open per target. */
  readonly openDialogs = new Map<string, { type: string; message: string }>();

  private readonly listeners = new Set<(payload: string) => void>();
  private readonly overrides = new Map<string, FakeHandler>();
  private readonly script: FakeScriptEntry[];
  private readonly asyncDelivery: boolean;
  private discover = false;
  private nextTarget = 1;
  private nextSession = 1;
  private nextWindow = 1;
  private nextLoader = 1;
  private closed = false;

  constructor(options: FakeChromeOptions = {}) {
    this.version = options.version ?? "157.0.8103.79";
    this.script = [...(options.script ?? [])];
    this.asyncDelivery = options.async ?? true;
  }

  /** Subscribes to outgoing raw JSON. */
  onMessage(listener: (payload: string) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Overrides one method. */
  handle(method: string, handler: FakeHandler): Unsubscribe {
    this.overrides.set(method, handler);
    return () => this.overrides.delete(method);
  }

  /** Simulates Chrome exiting: later sends are ignored. */
  crash(): void {
    this.closed = true;
  }

  /** Emits an event as if Chrome sent it. */
  emit(event: CdpEvent): void {
    this.deliver(JSON.stringify(event));
  }

  /**
   * Delivers a raw CDP response (or event) as if Chrome sent it.
   * Tests use this to release a command whose handler returned `"hold"`.
   */
  reply(message: CdpResponse | CdpEvent): void {
    this.deliver(JSON.stringify(message));
  }

  /** Test helper: opens a tab in a window directly (what the extension or the user would do). */
  openTab(windowId: number, url = "about:blank", options: { openerId?: string; active?: boolean } = {}): FakeTarget {
    const target = this.createTargetRecord(url, windowId, options.openerId);
    if (options.active ?? true) this.activeTab.set(windowId, target.targetId);
    return target;
  }

  /** Test helper: opens a new window with one tab (a user window). */
  openWindow(url = "about:blank"): FakeTarget {
    const windowId = this.nextWindow++;
    this.windows.push(windowId);
    return this.openTab(windowId, url);
  }

  /** Test helper: navigates a tab and emits `Target.targetInfoChanged`. */
  navigate(targetId: string, url: string): void {
    const t = this.targets.get(targetId);
    if (!t) return;
    t.url = url;
    t.title = url;
    t.loaderId = `L${this.nextLoader++}`;
    if (this.discover) this.emit({ method: "Target.targetInfoChanged", params: { targetInfo: this.info(t) } });
  }

  /** Test helper: closes a tab. */
  closeTab(targetId: string): void {
    const t = this.targets.get(targetId);
    if (!t) return;
    this.targets.delete(targetId);
    for (const [sid, tid] of this.sessions) {
      if (tid === targetId) {
        this.sessions.delete(sid);
        this.emit({ method: "Target.detachedFromTarget", params: { sessionId: sid, targetId } });
      }
    }
    if (this.activeTab.get(t.windowId) === targetId) {
      const next = [...this.targets.values()].filter((x) => x.windowId === t.windowId).pop();
      if (next) this.activeTab.set(t.windowId, next.targetId);
      else this.activeTab.delete(t.windowId);
    }
    if (this.discover) this.emit({ method: "Target.targetDestroyed", params: { targetId } });
  }

  /** Tabs of a window in order. */
  tabsOf(windowId: number): FakeTarget[] {
    return [...this.targets.values()].filter((t) => t.windowId === windowId);
  }

  /** Receives one raw CDP command (as written to the pipe). */
  send(payload: string): void {
    if (this.closed) return;
    const command = JSON.parse(payload) as CdpCommand;
    this.log.push(command);
    const events: CdpEvent[] = [];
    const emit = (e: CdpEvent) => events.push(e);
    let response: CdpResponse | "hold";
    try {
      response = this.dispatch(command, emit);
    } catch (error) {
      response = { id: command.id, error: { code: CDP_ERROR.SERVER_ERROR, message: String((error as Error).message) } };
    }
    if (response === "hold") return;
    if (command.sessionId && response.sessionId === undefined) response.sessionId = command.sessionId;
    this.recording.push({ command, response, events });
    this.deliver(JSON.stringify(response));
    for (const e of events) this.deliver(JSON.stringify(e));
  }

  private deliver(payload: string): void {
    const run = () => {
      for (const l of this.listeners) l(payload);
    };
    if (this.asyncDelivery) setImmediate(run);
    else run();
  }

  private info(t: FakeTarget) {
    return {
      targetId: t.targetId,
      type: t.type,
      title: t.title,
      url: t.url,
      attached: [...this.sessions.values()].includes(t.targetId),
      openerId: t.openerId,
      canAccessOpener: false,
      browserContextId: "FAKE-CONTEXT",
    };
  }

  private createTargetRecord(url: string, windowId: number, openerId?: string): FakeTarget {
    const targetId = `T${String(this.nextTarget++).padStart(4, "0")}`;
    const t: FakeTarget = { targetId, type: "page", url, title: url === "about:blank" ? "" : url, windowId, openerId, loaderId: `L${this.nextLoader++}` };
    this.targets.set(targetId, t);
    if (this.discover) this.emit({ method: "Target.targetCreated", params: { targetInfo: this.info(t) } });
    return t;
  }

  private dispatch(command: CdpCommand, emit: (e: CdpEvent) => void): CdpResponse | "hold" {
    const { id, method } = command;
    const params = command.params ?? {};
    const sessionId = command.sessionId;
    const targetId = sessionId ? this.sessions.get(sessionId) : undefined;
    if (sessionId && !targetId) {
      return { id, error: { code: CDP_ERROR.SERVER_ERROR, message: `Session with given id not found.` } };
    }
    const scripted = this.script.findIndex((s) => s.method === method && (s.params === undefined || deepEqual(s.params, params)));
    if (scripted >= 0) {
      const entry = this.script[scripted];
      if (!entry.repeat) this.script.splice(scripted, 1);
      for (const e of entry.events ?? []) emit(e);
      return entry.error ? { id, error: entry.error } : { id, result: entry.result ?? {} };
    }
    const override = this.overrides.get(method);
    if (override) {
      const r = override(params, { sessionId, targetId, emit });
      if (r === "hold") return "hold";
      if (r && "error" in r && r.error && typeof r.error === "object") return { id, error: r.error as { code: number; message: string } };
      if (r) return { id, result: r as Record<string, unknown> };
    }
    const ok = (result: Record<string, unknown> = {}): CdpResponse => ({ id, result });
    const fail = (code: number, message: string): CdpResponse => ({ id, error: { code, message } });

    switch (method) {
      case "Browser.getVersion":
        return ok({ protocolVersion: "1.3", product: `Chrome/${this.version}`, revision: "@fake", userAgent: `Mozilla/5.0 Chrome/${this.version}`, jsVersion: "13.0" });
      case "Browser.getWindowForTarget": {
        const t = this.targets.get(String(params.targetId ?? targetId));
        if (!t) return fail(CDP_ERROR.SERVER_ERROR, "No target with given id found");
        return ok({ windowId: t.windowId, bounds: { left: 40, top: 40, width: 1200, height: 800, windowState: "normal" } });
      }
      case "Browser.setWindowBounds":
        return ok();
      case "Target.setDiscoverTargets":
        this.discover = !!params.discover;
        if (this.discover) for (const t of this.targets.values()) emit({ method: "Target.targetCreated", params: { targetInfo: this.info(t) } });
        return ok();
      case "Target.getTargets":
        return ok({ targetInfos: [...this.targets.values()].map((t) => this.info(t)) });
      case "Target.getTargetInfo": {
        const t = this.targets.get(String(params.targetId ?? targetId));
        if (!t) return fail(CDP_ERROR.SERVER_ERROR, "No target with given id found");
        return ok({ targetInfo: this.info(t) });
      }
      case "Target.createTarget": {
        let windowId: number;
        if (params.newWindow || this.windows.length === 0) {
          windowId = this.nextWindow++;
          this.windows.push(windowId);
        } else {
          windowId = this.windows[this.windows.length - 1];
        }
        const t = this.createTargetRecord(String(params.url ?? "about:blank"), windowId);
        if (!params.background || !this.activeTab.has(windowId)) this.activeTab.set(windowId, t.targetId);
        return ok({ targetId: t.targetId });
      }
      case "Target.closeTarget": {
        const tid = String(params.targetId);
        if (!this.targets.has(tid)) return fail(CDP_ERROR.SERVER_ERROR, "No target with given id found");
        this.closeTab(tid);
        return ok({ success: true });
      }
      case "Target.activateTarget": {
        const t = this.targets.get(String(params.targetId));
        if (!t) return fail(CDP_ERROR.SERVER_ERROR, "No target with given id found");
        this.activeTab.set(t.windowId, t.targetId);
        return ok();
      }
      case "Target.attachToTarget": {
        const t = this.targets.get(String(params.targetId));
        if (!t) return fail(CDP_ERROR.SERVER_ERROR, "No target with given id found");
        const sid = `S${String(this.nextSession++).padStart(4, "0")}`;
        this.sessions.set(sid, t.targetId);
        emit({ method: "Target.attachedToTarget", params: { sessionId: sid, targetInfo: this.info(t), waitingForDebugger: false } });
        return ok({ sessionId: sid });
      }
      case "Target.detachFromTarget": {
        const sid = String(params.sessionId ?? sessionId);
        const tid = this.sessions.get(sid);
        if (!tid) return fail(CDP_ERROR.SERVER_ERROR, "No session with given id");
        this.sessions.delete(sid);
        this.runtimeEnabled.delete(sid);
        emit({ method: "Target.detachedFromTarget", params: { sessionId: sid, targetId: tid } });
        return ok();
      }
      case "Target.setAutoAttach":
        return ok();
    }

    if (!targetId) return fail(CDP_ERROR.METHOD_NOT_FOUND, cdpMethodNotFoundMessage(method));
    const target = this.targets.get(targetId)!;
    switch (method) {
      case "Page.enable": {
        return ok();
      }
      case "Network.enable":
      case "Network.disable":
      case "Page.disable":
      case "Page.setLifecycleEventsEnabled":
      case "Emulation.setFocusEmulationEnabled":
      case "Page.addScriptToEvaluateOnNewDocument":
      case "Network.setBlockedURLs":
      case "Network.setBypassServiceWorker":
      case "Page.setDownloadBehavior":
      case "Overlay.highlightQuad":
      case "Overlay.hideHighlight":
      case "DOM.enable":
      case "Overlay.enable":
      case "Runtime.runIfWaitingForDebugger":
        return ok();
      case "Runtime.enable":
        this.runtimeEnabled.add(sessionId!);
        emit({ method: "Runtime.executionContextCreated", params: { context: { id: 1, origin: "", name: "", uniqueId: "1", auxData: { isDefault: true, frameId: targetId } } }, sessionId });
        return ok();
      case "Runtime.disable":
        this.runtimeEnabled.delete(sessionId!);
        return ok();
      case "Runtime.evaluate":
        return ok({ result: { type: "undefined" } });
      case "Page.navigate": {
        this.navigate(targetId, String(params.url));
        return ok({ frameId: targetId, loaderId: target.loaderId });
      }
      case "Page.getFrameTree":
        return ok({ frameTree: { frame: { id: targetId, loaderId: target.loaderId, url: target.url, securityOrigin: "", mimeType: "text/html" } } });
      case "Page.bringToFront":
        this.activeTab.set(target.windowId, targetId);
        return ok();
      case "Page.captureScreenshot":
        return ok({ data: "" });
      case "Network.getCookies":
      case "Storage.getCookies":
      case "Network.getAllCookies":
        return ok({ cookies: [] });
      case "Input.dispatchMouseEvent":
      case "Input.dispatchKeyEvent":
      case "Input.insertText":
        return ok();
    }
    return fail(CDP_ERROR.METHOD_NOT_FOUND, cdpMethodNotFoundMessage(method));
  }
}
