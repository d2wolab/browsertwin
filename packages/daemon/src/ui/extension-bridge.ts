/**
 * ExtensionBridge (I7) over CDP: loads the companion extension with
 * `Extensions.loadUnpacked` (D-EXT), attaches a daemon-internal session to its
 * service worker, adds the `__wwtEmit` binding for events and calls
 * `globalThis.wwt.*` with `Runtime.evaluate` for commands. The worker is the
 * extension's own target; pages cannot observe any of this.
 *
 * Measured on Chrome 157: the worker stays alive while attached
 * (>45 s idle), `chrome.windows` ids equal CDP `windowId`s, and
 * `chrome.tabs.create({windowId})` puts the tab in that window without focus.
 *
 * @module
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type {
  CdpEvent,
  CdpMux,
  ExtensionBridge,
  ExtensionTabEvent,
  ExtensionTabInfo,
  ExtensionTabState,
  InternalSession,
  NotificationClickEvent,
  SpaceId,
  ToolbarActionEvent,
  Unsubscribe,
} from "@wwt/protocol";

import type { AgentActionLog } from "./agent-actions.js";
import type { PageInput } from "./input-match.js";

/** Must match `@wwt/extension` (`EXTENSION_ID`, `EMIT_BINDING`). Kept local so the daemon does not import the extension package at runtime. */
export const COMPANION_EXTENSION_ID = "hpbppljcldbnbjknpkkpjilkhekdkcgi";
const BINDING = "__wwtEmit";

/** Input forwarded from a content script. */
export interface BridgePageInput {
  targetId: string;
  windowId: number;
  frameId: number;
  rec: PageInput;
}

/** Tab event with the extra fields the watcher uses. */
export interface BridgeTabEvent extends ExtensionTabEvent {
  transitionQualifiers?: string[];
  windowClosing?: boolean;
  url?: string;
}

/** Chrome tab group colours (`chrome.tabGroups.Color`). */
export type TabGroupColor = "grey" | "blue" | "red" | "yellow" | "green" | "pink" | "purple" | "cyan" | "orange";

/** Toolbar icon states (`@wwt/extension` scripts/make-icons.mjs). */
export type IconState = "agent" | "user" | "idle" | "attention";

/** State of the rich in-page layer of one tab (`ext/layer.js`). */
export interface LayerState {
  /** `agent`: glow + label + bar with take over/stop; `user`: bar with give back; `hidden`: removed. */
  mode?: "agent" | "user" | "hidden";
  /** 305: the take-over / give-back shortcut as the person reads it in the hand-off card; `""` = off. Absent = Ctrl+Shift+Y (⌘⇧Y). */
  key?: string;
  /** Ghost approval: a 2 px orange ring around the control being asked about (viewport px); null removes it. */
  confirmRing?: { x: number; y: number; width: number; height: number } | null;
  /** Task name in the bar. */
  title?: string;
  /** Label next to the agent's pointer (stateText / SDK action label). */
  label?: string;
  /** UI language. */
  lang?: string;
  /** Show the control bar. */
  bar?: boolean;
  /** Epoch ms until which the bar accepts clicks while the agent is in control. */
  armedUntil?: number;
  /** The agent handed over and waits for the person (bar icon shows the attention card). */
  attention?: boolean;
  /** White dot grid over the whole window while the agent is in control (default off). */
  grid?: boolean;
  /** Window edge while the agent is in control: `dots` (the layer's default), `cloud`, `none`. */
  edge?: "dots" | "cloud" | "none";
  /** Strength of the dot edge and the ripple, 1 … 3 (default 2). */
  edgeLevel?: 1 | 2 | 3;
  /** Cursor ripple (the layer's default: on; `false` = off). */
  ripple?: boolean;
  /** Dot edge drawn white over a faint shadow over pictures (the layer's default: on; `false` = off). */
  edgeAdapt?: boolean;
  /** Look of the clouds: `ab` (the layer's default) or `plain`. */
  cloudLook?: "ab" | "b" | "plain";
  /** What the agent does without the mouse: `nav` (navigating), `read` (reading the page), `""` none (src/ui/activity.ts). */
  activity?: "nav" | "read" | "";
  /** Where the agent's pointer last was on this tab (CSS px): the cursor is drawn there on a new page until it moves. */
  pointer?: { x: number; y: number };
  /**
   * The agent's pointer went here (an SDK mouse command; `n` counts reports so the same point twice still counts,
   * `press`: a button press). The layer glides its cursor there and highlights the element under it.
   */
  aim?: { x: number; y: number; n: number; press?: boolean };
  /**
   * The layer draws the agent's cursor (with the action label attached) from the page's trusted mousemove
   * positions; the daemon then skips its Overlay arrow on this tab (rich style; absent/false = Overlay arrow only).
   */
  cursor?: boolean;
  /** Epoch ms until which the layer shows the input-shield notice ("to use the page yourself, press Take over"). */
  shieldNotice?: number;
  /** Input shield: swallow the person's presses, clicks and keys until this epoch ms. */
  guard?: number;
  /** Order of guard messages (the layer keeps only the newest). */
  guardSeq?: number;
}

/** Where the layer's control (bar or chip) is, and where the viewport is on the screen (input shield). */
export interface LayerGeo {
  /** Control rect in viewport CSS px, or null when not shown. */
  bar: { l: number; t: number; r: number; b: number } | null;
  /** `window.screenX/screenY/outerWidth/outerHeight/innerWidth/innerHeight`. */
  sx: number;
  sy: number;
  ow: number;
  oh: number;
  iw: number;
  ih: number;
}

/** A layer reported its geometry (null: bar not shown / agent not in control). */
export interface LayerGeoEvent {
  targetId: string;
  geo: LayerGeo | null;
  at: number;
}

/**
 * The extension pushed a tab's layer again after a navigation (36-blue-frame): `ok` false where the new page cannot be
 * scripted (chrome://, PDF viewer, Web Store), so the daemon's Overlay frame is the status there.
 */
export interface LayerShownEvent {
  targetId: string;
  ok: boolean;
  at: number;
}

/** Button pressed on the layer's control bar. */
export interface LayerActionEvent {
  action: "takeOver" | "giveBack" | "stop";
  targetId: string;
  windowId: number;
  at: number;
}

/** Pointer seen over the (click-through) bar; the watcher decides if it is the user's. */
export interface LayerHoverEvent {
  targetId: string;
  x: number;
  y: number;
  /** Epoch ms in the page. */
  hoverAt: number;
}

/** CdpMux subset the bridge needs. */
export type BridgeMux = Pick<CdpMux, "browserCall" | "internalSession" | "onBrowserEvent">;

/** What {@link CdpExtensionBridge.ensureShortcut} found and did. */
export interface ShortcutCheck {
  ok: boolean;
  reinstalled: boolean;
  /** Chrome's own words for the key it has now ("" = none). */
  have: string;
  reason?: string;
}

/**
 * Whether Chrome's words for a shortcut ("⇧⌘U" on macOS, "Ctrl+Shift+U" elsewhere, "" = none) are the manifest key
 * `want` (`off` or "Ctrl+Shift+U"; on macOS Chrome reads Ctrl as ⌘).
 */
export function sameShortcut(have: string, want: string, platform: string = process.platform): boolean {
  if (want === "off") return have === "";
  if (!have) return false;
  const norm = (keys: string[]) => keys.map((k) => (k === "Command" || (platform === "darwin" && k === "Ctrl") ? "Cmd" : k)).sort().join("+");
  const sym: Record<string, string> = { "⌘": "Command", "⇧": "Shift", "⌥": "Alt", "⌃": "MacCtrl" };
  let parts: string[];
  if (have.includes("+")) parts = have.split("+").map((k) => k.trim());
  else {
    // macOS words: the modifiers as symbols first, then the key ("⇧⌘U", "⌥⇧F5")
    let i = 0;
    parts = [];
    while (i < have.length && sym[have[i]!]) parts.push(sym[have[i++]!]!);
    parts.push(have.slice(i));
  }
  const fromHave = parts;
  return norm(fromHave) === norm(want.split("+"));
}

/** Options. */
export interface CdpExtensionBridgeOptions {
  /** Absolute path of the unpacked extension (`@wwt/extension` `extensionDir()`). */
  extensionPath: string;
  /** Records the bridge's own tab actions so the watcher does not see them as the user's. */
  actions?: AgentActionLog;
  /** 305: drop the take-over / give-back shortcut (`via: "shortcut"`); the toolbar icon still toggles. */
  shortcutOff?: boolean;
  /** 305: the shortcut the extension's manifest asks for (`off` or a Chrome key); see {@link CdpExtensionBridge.ensureShortcut}. */
  shortcut?: string;
  /** How long to wait for the service worker after loading (default 5000 ms). */
  workerWaitMs?: number;
  /**
   * How long one extension call may take before the worker is checked (default 5000 ms). A worker that is gone (the
   * extension was turned off or removed) never answers: without this every later call, a screenshot or a snapshot
   * among them, waited for it forever.
   */
  callTimeoutMs?: number;
  /** How long the liveness check after a timed-out call waits (default 1500 ms). */
  pingTimeoutMs?: number;
  /** How often a gone extension is looked for (default 1000 ms). */
  recoveryPollMs?: number;
  /** How long one step of attaching to the worker may take (default 5000 ms). */
  attachTimeoutMs?: number;
}

/** Result of {@link CdpExtensionBridge.start}. */
export interface BridgeStartResult {
  ok: boolean;
  extensionId?: string;
  reason?: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** ExtensionBridge implementation. */
export class CdpExtensionBridge implements ExtensionBridge {
  private session?: InternalSession;
  private swTargetId?: string;
  private extensionId?: string;
  private readonly tabListeners = new Set<(e: BridgeTabEvent) => void>();
  private readonly toolbarListeners = new Set<(e: ToolbarActionEvent) => void>();
  private readonly inputListeners = new Set<(e: BridgePageInput) => void>();
  private readonly notificationListeners = new Set<(e: NotificationClickEvent) => void>();
  private readonly layerActionListeners = new Set<(e: LayerActionEvent) => void>();
  private readonly layerHoverListeners = new Set<(e: LayerHoverEvent) => void>();
  private readonly layerGeoListeners = new Set<(e: LayerGeoEvent) => void>();
  private readonly layerShownListeners = new Set<(e: LayerShownEvent) => void>();
  private offBrowser?: Unsubscribe;
  private offSession?: Unsubscribe;
  private attaching?: Promise<boolean>;
  private closed = false;
  /** Epoch ms since which the extension is known to be gone; undefined while it works. */
  private downAt?: number;
  private readonly availabilityListeners = new Set<(available: boolean) => void>();
  /** Diagnostics. */
  readonly errors: string[] = [];
  /** Whether the running service worker is the extension on disk (see {@link ensureFresh}); set by `start`. */
  freshness: ExtensionFreshness | undefined;
  /** 305: whether Chrome has the shortcut the option asks for (see {@link ensureShortcut}); set by `start`. */
  shortcutCheck: ShortcutCheck | undefined;

  constructor(
    private readonly mux: BridgeMux,
    private readonly options: CdpExtensionBridgeOptions,
  ) {}

  /** Loads the extension and attaches to its worker. Never throws; `ok:false` means "run without extension". */
  async start(): Promise<BridgeStartResult> {
    try {
      const r = await this.mux.browserCall("Extensions.loadUnpacked", { path: this.options.extensionPath });
      this.extensionId = r?.id ?? COMPANION_EXTENSION_ID;
    } catch (e) {
      return { ok: false, reason: `Extensions.loadUnpacked failed: ${(e as Error).message}` };
    }
    this.offBrowser = this.mux.onBrowserEvent((ev) => this.onBrowserEvent(ev));
    const ok = await this.attach();
    if (ok) this.freshness = await this.ensureFresh().catch((e) => ({ fresh: false, reloaded: false, reason: String((e as Error)?.message ?? e) }));
    if (ok && this.options.shortcut !== undefined) this.shortcutCheck = await this.ensureShortcut().catch((e) => ({ ok: false, reinstalled: false, have: "?", reason: String((e as Error)?.message ?? e) }));
    return ok ? { ok, extensionId: this.extensionId } : { ok, extensionId: this.extensionId, reason: "service worker not reachable" };
  }

  /**
   * Makes sure Chrome runs the service worker of the extension on disk. Chrome keeps an unpacked
   * extension's old worker (ScriptCache) when the extension is loaded again from a new place with the same version —
   * seen on Windows: a newer build ran an older build's sw.js, which never injected bar-css.js. The running worker's version
   * (`wwt.version`, its manifest) and its sw.js source (Debugger) are compared with the files on disk (the source too,
   * for a development build loaded again with the same version); when they differ the extension is taken out
   * (`Extensions.uninstall`) and loaded again from its folder (`Extensions.loadUnpacked`), attached again and checked
   * once more.
   */
  async ensureFresh(): Promise<ExtensionFreshness> {
    const dir = this.options.extensionPath;
    let manifestVersion: string | undefined;
    let diskSw: string | undefined;
    try {
      manifestVersion = (JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { version?: string }).version;
      diskSw = readFileSync(join(dir, "sw.js"), "utf8");
    } catch (e) {
      return { fresh: true, reloaded: false, reason: `extension files not readable: ${(e as Error).message}` };
    }
    // Only a worker that answered and differs is stale. A worker that does not answer yet (just started, busy) is not:
    // taking the extension out on a guess would cut a run's first calls (a first co-work run once failed while the
    // extension went out and back), so its version is asked a few times and an unknown one is left alone.
    const versionOf = async (): Promise<string | undefined> => {
      for (let i = 0; i < 4; i++) {
        const v = (await this.call("wwt.version").catch(() => undefined)) as unknown;
        if (typeof v === "string" && v) return v;
        await sleep(250);
      }
      return undefined;
    };
    const look = async (): Promise<string | undefined> => {
      const running = await versionOf();
      if (running === undefined) {
        this.note("extension worker did not say its version; not reloading it");
        return undefined;
      }
      if (manifestVersion && running !== manifestVersion) return `version ${running} running, ${manifestVersion} on disk`;
      const src = await this.runningSource("sw.js").catch(() => undefined);
      if (src !== undefined && diskSw !== undefined && src !== diskSw) return "sw.js running differs from sw.js on disk";
      return undefined;
    };
    const first = await look();
    if (!first) return { fresh: true, reloaded: false };
    this.note(`stale extension worker: ${first}; loading the extension again`);
    const failed = await this.reinstall();
    if (failed) return { fresh: false, reloaded: false, reason: `${first}; loading again failed: ${failed}` };
    const second = await look();
    if (second) {
      this.note(`extension worker still stale after a reload: ${second}`);
      return { fresh: false, reloaded: true, reason: second };
    }
    return { fresh: true, reloaded: true, reason: first };
  }

  /**
   * Takes the extension out and loads it again from its folder, then attaches to the new worker. chrome.runtime.reload()
   * leaves an extension loaded over CDP unloaded for good (seen on macOS), so this is how a fresh worker (and a fresh
   * install: Chrome then reads the manifest's shortcut again) is had. Returns why loading again failed, if it did.
   */
  private async reinstall(): Promise<string | undefined> {
    const old = this.session;
    try {
      await this.mux.browserCall("Extensions.uninstall", { id: this.extensionId });
    } catch (e) {
      this.note(`Extensions.uninstall: ${(e as Error).message}`);
    }
    const until = Date.now() + 3000;
    while (Date.now() < until && this.session === old && old) await sleep(100);
    if (this.session === old) this.dropSession();
    try {
      const r = await this.mux.browserCall("Extensions.loadUnpacked", { path: this.options.extensionPath });
      if (typeof r?.id === "string") this.extensionId = r.id;
    } catch (e) {
      this.note(`Extensions.loadUnpacked again: ${(e as Error).message}`);
      return (e as Error).message;
    }
    await this.attach(undefined, this.options.workerWaitMs ?? 5000);
    return undefined;
  }

  /** The take-over / give-back shortcut Chrome has now (`chrome.commands.getAll`, its own words: "⇧⌘Y", "Ctrl+Shift+Y"; "" = none). */
  async currentShortcut(): Promise<string | undefined> {
    const v = await this.call(`chrome.commands.getAll().then((a) => ((a.find((c) => c.name === ${JSON.stringify("wwt-toggle-control")}) || {}).shortcut || ""))`).catch(() => undefined);
    return typeof v === "string" ? v : undefined;
  }

  /**
   * 305: Chrome keeps a profile's shortcut when the extension is loaded again with another `suggested_key` (seen on
   * macOS: a profile that had ⇧⌘Y kept it with a copy that says Ctrl+Shift+U). With the shortcut option set, a profile
   * whose key differs gets the extension installed afresh once, so Chrome takes the manifest's key. Never throws.
   */
  async ensureShortcut(): Promise<ShortcutCheck | undefined> {
    const want = this.options.shortcut;
    if (want === undefined) return undefined;
    const have = await this.currentShortcut();
    if (have === undefined) return { ok: false, reinstalled: false, have: "?", reason: "the worker did not say its shortcut" };
    if (sameShortcut(have, want)) return { ok: true, reinstalled: false, have };
    this.note(`toggle shortcut is ${JSON.stringify(have)}, wanted ${want}; installing the extension afresh`);
    const failed = await this.reinstall();
    if (failed) return { ok: false, reinstalled: false, have, reason: failed };
    const now = (await this.currentShortcut()) ?? "?";
    // another extension may hold the key already: Chrome then leaves it unset (said in the daemon log)
    return sameShortcut(now, want) ? { ok: true, reinstalled: true, have: now } : { ok: false, reinstalled: true, have: now, reason: `Chrome gave ${JSON.stringify(now)}` };
  }

  /** Source of the running worker's script whose URL ends with `/<file>` (Debugger.getScriptSource), if found. */
  private async runningSource(file: string): Promise<string | undefined> {
    const s = this.session;
    if (!s) return undefined;
    const ids: string[] = [];
    const off = s.onEvent((ev) => {
      const p = ev.params as { scriptId?: string; url?: string } | undefined;
      if (ev.method === "Debugger.scriptParsed" && p?.scriptId && typeof p.url === "string" && p.url.endsWith(`/${file}`)) ids.push(p.scriptId);
    });
    try {
      await s.send("Debugger.enable");
      await sleep(50); // scriptParsed for the scripts already there arrive right after enable
      if (!ids.length) return undefined;
      const r = (await s.send("Debugger.getScriptSource", { scriptId: ids[0] })) as { scriptSource?: string };
      return r.scriptSource;
    } finally {
      off();
      await s.send("Debugger.disable").catch(() => {});
    }
  }

  /** Detaches (the extension stays loaded until Chrome exits). */
  async stop(): Promise<void> {
    this.closed = true;
    this.stopWatching();
    this.offBrowser?.();
    this.offSession?.();
    const s = this.session;
    this.session = undefined;
    await s?.detach().catch(() => {});
  }

  available(): boolean {
    return !this.closed && this.session !== undefined;
  }

  /** Epoch ms since which the extension has been gone (turned off, removed, not answering), or undefined. */
  get downSince(): number | undefined {
    return this.downAt;
  }

  /**
   * Called with `false` when the extension is found gone and with `true` when it works again (not for the first
   * start). Used to give a Space back when control only went away with the extension.
   */
  onAvailability(listener: (available: boolean) => void): Unsubscribe {
    this.availabilityListeners.add(listener);
    return () => this.availabilityListeners.delete(listener);
  }

  /** See {@link ExtensionBridge.tabState}. */
  async tabState(targetId: string): Promise<ExtensionTabState> {
    return (await this.call(`wwt.tabState(${JSON.stringify(targetId)})`)) as ExtensionTabState;
  }

  /** Sets (or replaces) the log the bridge records its own tab actions in. */
  setActionLog(actions: AgentActionLog): void {
    this.options.actions = actions;
  }

  /** Extension id after {@link start}. */
  id(): string | undefined {
    return this.extensionId;
  }

  async createTab(windowId: number, url: string, active: boolean): Promise<string> {
    const a = this.options.actions?.expect("create", undefined, windowId);
    const targetId = (await this.call(`wwt.createTab(${num(windowId)}, ${JSON.stringify(url)}, ${active ? "true" : "false"})`)) as string;
    if (a) a.targetId = targetId;
    if (active) this.options.actions?.expect("activate", targetId, windowId);
    return targetId;
  }

  async activateTab(targetId: string): Promise<void> {
    this.options.actions?.expect("activate", targetId);
    await this.call(`wwt.activateTab(${JSON.stringify(targetId)})`);
  }

  async moveTab(targetId: string, windowId: number, index: number): Promise<void> {
    this.options.actions?.expect("move", targetId, windowId);
    await this.call(`wwt.moveTab(${JSON.stringify(targetId)}, ${num(windowId)}, ${num(index)})`);
  }

  async queryTabs(windowId: number, knownTargets: readonly string[] = []): Promise<ExtensionTabInfo[]> {
    const tabs = (await this.call(`wwt.queryTabs(${num(windowId)}, ${JSON.stringify(knownTargets)})`)) as Array<ExtensionTabInfo & Record<string, unknown>>;
    return tabs.map((t) => ({ targetId: t.targetId, index: t.index, active: t.active, url: t.url, title: t.title }));
  }

  /** Chrome window of a tab (same id space as CDP `windowId`). */
  async windowOf(targetId: string): Promise<number> {
    return (await this.call(`wwt.windowOf(${JSON.stringify(targetId)})`)) as number;
  }

  onTabEvent(listener: (event: BridgeTabEvent) => void): Unsubscribe {
    this.tabListeners.add(listener);
    return () => this.tabListeners.delete(listener);
  }

  onToolbarAction(listener: (event: ToolbarActionEvent) => void): Unsubscribe {
    this.toolbarListeners.add(listener);
    return () => this.toolbarListeners.delete(listener);
  }

  /** Raw content-script input (internal; InputWatcher reads it). */
  onPageInput(listener: (event: BridgePageInput) => void): Unsubscribe {
    this.inputListeners.add(listener);
    return () => this.inputListeners.delete(listener);
  }

  /**
   * Last toolbar paint sent per window (`badge`/`icon`/`title`). The worker keeps it per window and applies it to
   * new and reloaded tabs itself, so an unchanged repaint is skipped: every tabsChanged/stateChanged used to send
   * all three, each a `tabs.query` plus four `chrome.action` calls per tab (macOS: ~1,400 a run, 0.4 s each,
   * in the same worker as createTab/queryTabs).
   */
  private readonly paintCache = new Map<string, string>();

  private unchanged(kind: string, windowId: number, value: string): boolean {
    const key = `${kind}:${windowId}`;
    if (this.paintCache.get(key) === value) return true;
    this.paintCache.set(key, value);
    if (this.paintCache.size > 1024) this.paintCache.delete(this.paintCache.keys().next().value!);
    return false;
  }

  private async paint(kind: string, windowId: number, value: string, expression: string): Promise<void> {
    if (this.unchanged(kind, windowId, value)) return;
    try {
      await this.call(expression);
    } catch (e) {
      this.paintCache.delete(`${kind}:${windowId}`); // not applied: send again next time
      throw e;
    }
  }

  async setBadge(windowId: number, text: string, color: string): Promise<void> {
    await this.paint("badge", windowId, `${text}\u0000${color}`, `wwt.setBadge(${num(windowId)}, ${JSON.stringify(text)}, ${JSON.stringify(color)})`);
  }

  /** Toolbar icon of a window's tabs (two cards, the one in control in front). */
  async setIconState(windowId: number, state: IconState): Promise<void> {
    await this.paint("icon", windowId, state, `wwt.setIconState(${num(windowId)}, ${JSON.stringify(state)})`);
  }

  async setTitle(windowId: number, title: string): Promise<void> {
    await this.paint("title", windowId, title, `wwt.setTitle(${num(windowId)}, ${JSON.stringify(title)})`);
  }

  /** Sets (merges) the rich layer state of a tab. Resolves `false` where pages cannot be scripted (chrome://, PDF viewer). */
  async layer(targetId: string, state: LayerState): Promise<boolean> {
    return !!(await this.call(`wwt.layer(${JSON.stringify(targetId)}, ${JSON.stringify(state)})`));
  }

  /** Hides/restores a tab's layer; resolves after a frame without it (before a screenshot). */
  async layerSuspend(targetId: string, on: boolean): Promise<boolean> {
    return !!(await this.call(`wwt.layerSuspend(${JSON.stringify(targetId)}, ${on ? "true" : "false"})`));
  }

  /** Control-bar buttons. */
  onLayerAction(listener: (event: LayerActionEvent) => void): Unsubscribe {
    this.layerActionListeners.add(listener);
    return () => this.layerActionListeners.delete(listener);
  }

  /** Pointer over the click-through bar. */
  /** Whether a tab's layer shows after a navigation (see {@link LayerShownEvent}). */
  onLayerShown(listener: (event: LayerShownEvent) => void): Unsubscribe {
    this.layerShownListeners.add(listener);
    return () => this.layerShownListeners.delete(listener);
  }

  /** Layer geometry reports (input shield). */
  onLayerGeo(listener: (event: LayerGeoEvent) => void): Unsubscribe {
    this.layerGeoListeners.add(listener);
    return () => this.layerGeoListeners.delete(listener);
  }

  onLayerHover(listener: (event: LayerHoverEvent) => void): Unsubscribe {
    this.layerHoverListeners.add(listener);
    return () => this.layerHoverListeners.delete(listener);
  }

  /** Status of a window for the toolbar panel. `undefined` clears it. */
  async setStatus(windowId: number, info: { mode: "agent" | "user"; title: string; label: string; lang: string; attention?: boolean } | undefined): Promise<void> {
    await this.call(`wwt.setStatus(${num(windowId)}, ${JSON.stringify(info ?? null)})`);
  }

  /** Toolbar icon opens the panel (true) or toggles control (false, default). */
  async setPanel(on: boolean): Promise<void> {
    await this.call(`wwt.setPanel(${on ? "true" : "false"})`);
  }

  /** OS notification for a Space (hand-off in standalone mode). Replaces the Space's previous one. */
  async notify(spaceId: SpaceId, title: string, message: string): Promise<void> {
    await this.call(`wwt.notify(${num(spaceId)}, ${JSON.stringify(title)}, ${JSON.stringify(message)})`);
  }

  onNotificationClick(listener: (event: NotificationClickEvent) => void): Unsubscribe {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  /** Removes a Space's notification (control came back). */
  async clearNotification(spaceId: SpaceId): Promise<void> {
    await this.call(`wwt.clearNotification(${num(spaceId)})`);
  }

  /** Open notification ids (tests, diagnostics). */
  async notifications(): Promise<string[]> {
    return (await this.call("wwt.notifications()")) as string[];
  }

  /** Diagnostics/tests: runs the worker's notification click handler. */
  async simulateNotificationClick(spaceId: SpaceId): Promise<void> {
    await this.call(`wwt.simulateNotificationClick(${num(spaceId)})`);
  }

  /**
   * Brings a window to the front (`chrome.windows.update({focused:true})`), optionally
   * activating a tab. Only for user requests (notification click), never for the agent (R4).
   */
  async showWindow(windowId: number, targetId?: string): Promise<void> {
    await this.call(`wwt.showWindow(${num(windowId)}${targetId ? ", " + JSON.stringify(targetId) : ""})`);
  }

  /** Diagnostics/tests: runs the worker's toolbar-icon handler for a window (CDP keys cannot reach extension shortcuts). */
  async simulateToolbar(windowId: number): Promise<void> {
    await this.call(`wwt.simulateToolbar(${num(windowId)})`);
  }

  /**
   * `WWT_TAB_GROUPS=1`: Puts these tabs of a window in one tab group (title, colour), reusing
   * `groupId` when it still exists. Resolves the group id, or null when none of the tabs is in that window.
   */
  async groupTabs(windowId: number, targetIds: readonly string[], title: string, color: TabGroupColor, groupId?: number): Promise<number | null> {
    return (await this.call(`wwt.groupTabs(${num(windowId)}, ${JSON.stringify(targetIds)}, ${JSON.stringify(title)}, ${JSON.stringify(color)}, ${groupId === undefined ? "undefined" : num(groupId)})`)) as number | null;
  }

  /** Takes these tabs out of their tab groups. Resolves how many were grouped. */
  async ungroupTabs(targetIds: readonly string[]): Promise<number> {
    return (await this.call(`wwt.ungroupTabs(${JSON.stringify(targetIds)})`)) as number;
  }

  /** Tab group of a tab (tests, display), or null. */
  async groupOf(targetId: string): Promise<{ groupId: number; title: string; color: string; collapsed: boolean } | null> {
    return (await this.call(`wwt.groupOf(${JSON.stringify(targetId)})`)) as { groupId: number; title: string; color: string; collapsed: boolean } | null;
  }

  /** Whether the toolbar icon is pinned (badge visible). */
  async isPinned(): Promise<boolean | undefined> {
    return (await this.call("wwt.isPinned()")) as boolean | undefined;
  }

  private readonly confirmWaiters = new Map<string, (answer: "approve" | "deny") => void>();

  /**
   * Shows the confirm window of a site rule (`ext/confirm.html`, a popup window of the extension, out of
   * reach of page scripts and agent CDP) and resolves with the user's answer; no answer within `timeoutMs` → `timeout`.
   */
  async confirm(req: { id: string; windowId?: number; site: string; action: string; target: string; reason: string }, timeoutMs: number): Promise<"approve" | "deny" | "timeout"> {
    const answer = new Promise<"approve" | "deny">((resolve) => this.confirmWaiters.set(req.id, resolve));
    try {
      await this.call(`wwt.confirmAction(${JSON.stringify({ ...req, timeoutMs })})`);
    } catch (error) {
      this.confirmWaiters.delete(req.id);
      throw error;
    }
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([answer, new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), timeoutMs)))]);
    if (timer) clearTimeout(timer);
    this.confirmWaiters.delete(req.id);
    if (result === "timeout") await this.call(`wwt.closeConfirm(${JSON.stringify(req.id)})`).catch((e) => this.note(e));
    return result;
  }

  /** Diagnostics (`WWT_CONTROL_DIAG`): called after every extension call with its name and duration. */
  onCallTimed: ((name: string, ms: number, ok: boolean) => void) | undefined;

  private async call(expression: string): Promise<unknown> {
    if (!this.onCallTimed) return this.callInner(expression);
    const start = Date.now();
    const name = expression.slice(0, Math.max(0, expression.indexOf("("))) || "call";
    try {
      const v = await this.callInner(expression);
      this.onCallTimed(name, Date.now() - start, true);
      return v;
    } catch (e) {
      this.onCallTimed(name, Date.now() - start, false);
      throw e;
    }
  }

  private async callInner(expression: string): Promise<unknown> {
    // Gone and not back: fail at once instead of waiting `workerWaitMs` for a worker that does not come.
    if (!this.session && !(await this.attach(undefined, this.downAt !== undefined ? 0 : undefined))) throw new Error("companion extension not available");
    return this.callOn(this.session!, expression);
  }

  /**
   * One call on `session`, bounded. The calls `doAttach` makes right after attaching go through here and never through
   * {@link attach}: if the worker restarts meanwhile, `attach()` would hand them the very attach they are part of and
   * wait for it for ever.
   */
  private async callOn(session: InternalSession, expression: string): Promise<unknown> {
    const limit = this.options.callTimeoutMs ?? 5000;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = Symbol("timeout");
    const answer = session.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    answer.catch(() => {}); // a late failure after the timeout is not an unhandled rejection
    const r = (await Promise.race([answer, new Promise<symbol>((resolve) => (timer = setTimeout(() => resolve(timedOut), limit)))])) as unknown;
    if (timer) clearTimeout(timer);
    if (r === timedOut) {
      // Slow, or gone? A ping tells: a worker that is gone is dropped (the next calls fail at once, `available()` is
      // false, listeners hear it); a slow one only fails this call.
      // Only the session this call used is judged: a newer one that attached meanwhile is not dropped for an old call.
      if (!(await this.ping(session)) && this.session === session) this.markDown("the extension did not answer");
      throw new Error(`companion extension did not answer within ${limit} ms`);
    }
    const reply = r as { exceptionDetails?: { exception?: { description?: string }; text?: string }; result?: { value?: unknown } };
    return this.finishCall(reply);
  }

  /** Whether the worker answers a trivial call in time. */
  private async ping(session: InternalSession): Promise<boolean> {
    const limit = this.options.pingTimeoutMs ?? 1500;
    let timer: NodeJS.Timeout | undefined;
    try {
      const sent = session.send("Runtime.evaluate", { expression: "1", returnByValue: true });
      sent.catch(() => {});
      const r = await Promise.race([sent, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), limit)))]);
      return r !== undefined;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private markDown(reason: string): void {
    if (this.closed || this.downAt !== undefined) return;
    this.note(`extension down: ${reason}`);
    this.downAt = Date.now();
    this.dropSession();
    for (const l of this.availabilityListeners) safe(() => l(false));
    this.watchForReturn();
  }

  private recovery?: NodeJS.Timeout;
  /** The session an attach is in the middle of, and how to end that attach when Chrome detaches it. */
  private pendingSessionId?: string;
  private abortAttach?: () => void;

  /**
   * While the extension is gone, looks for its worker once a second, so it is found (and the listeners hear it) when it
   * comes back even if nothing calls it meanwhile, and also when the same worker target is simply attached again.
   */
  private watchForReturn(): void {
    if (this.recovery || this.closed) return;
    this.recovery = setInterval(() => {
      if (this.closed || this.downAt === undefined) {
        this.stopWatching();
        return;
      }
      void this.attach(undefined, 0);
    }, this.options.recoveryPollMs ?? 1000);
    this.recovery.unref();
  }

  private stopWatching(): void {
    if (this.recovery) clearInterval(this.recovery);
    this.recovery = undefined;
  }

  private finishCall(r: { exceptionDetails?: { exception?: { description?: string }; text?: string }; result?: { value?: unknown } }): unknown {
    if (r?.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description?.split("\n")[0] ?? d.text ?? "extension call failed");
    }
    return r?.result?.value;
  }

  private note(e: unknown): void {
    this.errors.push(String((e as Error)?.message ?? e));
    if (this.errors.length > 100) this.errors.shift();
  }

  private isOurWorker(info: { type?: string; url?: string } | undefined): boolean {
    return !!info && info.type === "service_worker" && typeof info.url === "string" && info.url.startsWith(`chrome-extension://${this.extensionId}/`);
  }

  private onBrowserEvent(ev: CdpEvent): void {
    if (this.closed) return;
    const p = ev.params as { targetInfo?: { targetId: string; type?: string; url?: string }; targetId?: string; sessionId?: string } | undefined;
    if (ev.method === "Target.targetCreated" && this.isOurWorker(p?.targetInfo)) {
      if (p!.targetInfo!.targetId !== this.swTargetId) void this.attach(p!.targetInfo!.targetId);
    } else if (ev.method === "Target.targetDestroyed" && p?.targetId && p.targetId === this.swTargetId) {
      this.dropSession();
    } else if (ev.method === "Target.detachedFromTarget" && this.session && p?.sessionId === this.session.sessionId) {
      this.dropSession();
      this.abortAttach?.(); // an attach still running its first calls on this session ends at once
    } else if (ev.method === "Target.detachedFromTarget" && p?.sessionId && p.sessionId === this.pendingSessionId) {
      this.abortAttach?.(); // the worker went away while we were still setting the session up: do not wait for it
    }
  }

  private dropSession(): void {
    const had = this.session !== undefined;
    this.offSession?.();
    this.offSession = undefined;
    this.session = undefined;
    this.swTargetId = undefined;
    if (had && !this.closed && this.downAt === undefined) {
      this.downAt = Date.now();
      for (const l of this.availabilityListeners) safe(() => l(false));
      this.watchForReturn();
    }
  }

  private attach(knownTarget?: string, waitMs?: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (!this.attaching) {
      this.attaching = this.doAttach(knownTarget, waitMs).finally(() => {
        this.attaching = undefined;
      });
    }
    return this.attaching;
  }

  private async doAttach(knownTarget?: string, waitMs?: number): Promise<boolean> {
    try {
      let targetId = knownTarget;
      const deadline = Date.now() + (waitMs ?? this.options.workerWaitMs ?? 5000);
      // At least one look at the targets, even with no time to wait (the re-attach checks of a gone extension).
      for (let first = true; !targetId && (first || Date.now() < deadline); first = false) {
        const { targetInfos } = await this.mux.browserCall("Target.getTargets");
        targetId = (targetInfos as Array<{ targetId: string; type: string; url: string }>).find((t) => this.isOurWorker(t))?.targetId;
        if (!targetId && Date.now() < deadline) await sleep(100);
      }
      if (!targetId) return false;
      if (this.session && this.swTargetId === targetId) return true;
      this.dropSession();
      // A worker that is being restarted (right after the extension was loaded) can leave a call unanswered for good:
      // every step is bounded, a failed attempt is closed and tried again by the recovery poll.
      const limit = this.options.attachTimeoutMs ?? 5000;
      const bounded = <T>(p: Promise<T>, what: string): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`${what} did not answer within ${limit} ms`)), limit);
          p.then(
            (v) => (clearTimeout(t), resolve(v)),
            (e) => (clearTimeout(t), reject(e)),
          );
        });
      const s = await bounded(this.mux.internalSession(targetId), "attach to the extension worker");
      let off: Unsubscribe | undefined;
      const aborted = new Promise<never>((_, reject) => {
        this.abortAttach = () => reject(new Error("the extension worker went away while attaching"));
      });
      aborted.catch(() => {});
      this.pendingSessionId = s.sessionId;
      try {
        off = s.onEvent((ev) => {
          if (ev.method === "Runtime.bindingCalled") {
            const bp = ev.params as { name?: string; payload?: string };
            if (bp.name === BINDING && typeof bp.payload === "string") this.dispatchRaw(bp.payload);
          }
        });
        await Promise.race([bounded(s.send("Runtime.enable"), "Runtime.enable"), aborted]);
        await Promise.race([bounded(s.send("Runtime.addBinding", { name: BINDING }), "Runtime.addBinding"), aborted]);
      } catch (error) {
        off?.();
        this.pendingSessionId = undefined;
        this.abortAttach = undefined;
        await s.detach().catch(() => {});
        throw error;
      }
      this.offSession = off;
      this.session = s;
      this.swTargetId = targetId;
      const wasDown = this.downAt !== undefined;
      this.downAt = undefined;
      this.stopWatching();
      if (wasDown) for (const l of this.availabilityListeners) safe(() => l(true));
      this.paintCache.clear(); // a new worker has no per-window badge state
      try {
        const queued = (await Promise.race([this.callOn(s, "wwt.flush()"), aborted])) as unknown[];
        for (const m of queued ?? []) this.dispatch(m as Record<string, unknown>);
        // Tabs that existed before the extension (user windows) get the content script too.
        await Promise.race([this.callOn(s, "wwt.injectExisting()"), aborted]).catch((e) => this.note(e));
      } finally {
        this.pendingSessionId = undefined;
        this.abortAttach = undefined;
      }
      return true;
    } catch (e) {
      this.note(e);
      return false;
    }
  }

  private dispatchRaw(payload: string): void {
    try {
      this.dispatch(JSON.parse(payload));
    } catch (e) {
      this.note(e);
    }
  }

  /** Routes one worker message (public for tests). */
  dispatch(m: Record<string, unknown>): void {
    const at = typeof m.at === "number" ? m.at : Date.now();
    switch (m.ev) {
      case "input":
        for (const l of this.inputListeners) safe(() => l({ targetId: m.targetId as string, windowId: m.windowId as number, frameId: m.frameId as number, rec: m.rec as PageInput }));
        break;
      case "tab": {
        const e: BridgeTabEvent = {
          kind: m.kind as ExtensionTabEvent["kind"],
          targetId: m.targetId as string,
          windowId: m.windowId as number,
          at,
        };
        if (typeof m.transitionType === "string") e.transitionType = m.transitionType;
        if (Array.isArray(m.transitionQualifiers)) e.transitionQualifiers = m.transitionQualifiers as string[];
        if (typeof m.openerTargetId === "string") e.openerTargetId = m.openerTargetId;
        if (typeof m.windowClosing === "boolean") e.windowClosing = m.windowClosing;
        if (typeof m.url === "string") e.url = m.url;
        for (const l of this.tabListeners) safe(() => l(e));
        break;
      }
      case "toolbar": {
        if (m.via === "shortcut" && this.options.shortcutOff) break; // 305: the shortcut is off
        const action = m.action === "takeOver" || m.action === "giveBack" ? m.action : "toggle";
        const e: ToolbarActionEvent = { windowId: m.windowId as number, action, at };
        if (typeof m.targetId === "string") e.targetId = m.targetId;
        for (const l of this.toolbarListeners) safe(() => l(e));
        break;
      }
      case "layerAction": {
        const action = m.action as LayerActionEvent["action"];
        if (action !== "takeOver" && action !== "giveBack" && action !== "stop") break;
        const e: LayerActionEvent = { action, targetId: m.targetId as string, windowId: m.windowId as number, at };
        for (const l of this.layerActionListeners) safe(() => l(e));
        break;
      }
      case "layerHover": {
        const e: LayerHoverEvent = { targetId: m.targetId as string, x: Number(m.x), y: Number(m.y), hoverAt: Number(m.hoverAt) };
        for (const l of this.layerHoverListeners) safe(() => l(e));
        break;
      }
      case "layerShown": {
        if (typeof m.targetId !== "string") break;
        const e: LayerShownEvent = { targetId: m.targetId, ok: m.ok === true, at };
        for (const l of this.layerShownListeners) safe(() => l(e));
        break;
      }
      case "layerGeo": {
        const g = m.geo as Record<string, unknown> | null | undefined;
        const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
        let geo: LayerGeo | null = null;
        if (g && typeof g === "object") {
          const b = g.bar as Record<string, unknown> | null | undefined;
          const bar = b && typeof b === "object" ? { l: n(b.l), t: n(b.t), r: n(b.r), b: n(b.b) } : null;
          geo = { bar: bar && Object.values(bar).every(Number.isFinite) ? bar : null, sx: n(g.sx), sy: n(g.sy), ow: n(g.ow), oh: n(g.oh), iw: n(g.iw), ih: n(g.ih) };
          if (![geo.sx, geo.sy, geo.ow, geo.oh, geo.iw, geo.ih].every(Number.isFinite)) geo = null;
        }
        const e: LayerGeoEvent = { targetId: m.targetId as string, geo, at };
        for (const l of this.layerGeoListeners) safe(() => l(e));
        break;
      }
      case "confirm": {
        const w = this.confirmWaiters.get(String(m.id));
        if (w) w(m.answer === "approve" ? "approve" : "deny");
        break;
      }
      case "notification": {
        const e: NotificationClickEvent = { spaceId: m.spaceId as SpaceId, at };
        for (const l of this.notificationListeners) safe(() => l(e));
        break;
      }
      default:
        break;
    }
  }
}

function num(n: number): string {
  if (!Number.isFinite(n)) throw new TypeError(`not a number: ${n}`);
  return String(n);
}

function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    // listeners must not throw
  }
}

/** See {@link CdpExtensionBridge.ensureFresh}. */
export interface ExtensionFreshness {
  /** The running worker is the extension on disk (now). */
  fresh: boolean;
  /** It was not at first and the extension was reloaded. */
  reloaded: boolean;
  /** What differed, or why it could not be checked. */
  reason?: string;
}
