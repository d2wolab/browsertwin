/**
 * Real daemon composition: ChromeHost + CdpMux + humanizer (4), SdkHost /
 * Space / ownership (6), snapshot engine (7), IPC + runner (5), UI (8), profiles (9), host API (16).
 *
 * Chrome is launched lazily, on the first call that needs a browser (`createTaskSpace`,
 * `listTaskSpaces` …), so the IPC server is ready within the CLI's start timeout.
 *
 * @module
 */

import { blockedEnabled, blockedFastEnabled } from "../sdk-host/blocked.js";
import { coverRelayEnabled } from "../sdk-host/cover-relay.js";
import { appendFileSync } from "node:fs";

import { currentPlatform, dataRoot, joinFor, logsDir, uiText } from "@wwt/protocol";
import type { PlatformInfo, Unsubscribe } from "@wwt/protocol";
import { FileProfileStore } from "@wwt/profile";
import { createSnapshotEngine } from "@wwt/snapshot";

import { ChromeHostImpl, createVersionNotices, watchNoPages } from "../chrome/index.js";
import { SdkHost, stallModeFromEnv } from "../sdk-host/index.js";
import { traceMark } from "../sdk-host/trace.js";
import { HostApiService, hostApiCommands } from "../hostapi/index.js";
import { BarAsks, CONFIRM_FACTS_EXPR, type ConfirmFacts } from "../hostapi/bar-asks.js";
import { LAYERS_PROBE } from "../sdk-host/page-probes.js";
import { LoginHelper, ProfilesService, createProfileCommands, loginCommands, loginMarksFile } from "../profiles/index.js";
import { createRecoveryKit } from "../recovery/index.js";
import type { RecoveryKit } from "../recovery/index.js";
import type { SetupHost } from "../profiles/index.js";
import type { BrowserHandle, StallRecord } from "../sdk-host/index.js";
import { RingAgentInputLog } from "../input/index.js";
import { keyboardPointerFromEnv } from "../sdk-host/keyboard-pointer.js";
import type { KeyboardPointerMode } from "../sdk-host/keyboard-pointer.js";
import { extensionFolder, shortcutLabel } from "../ui/extension-copy.js";
import { attachExtensionReturn, controlDiagFromEnv, createUi, filterRegistry, FocusGuard, focusGuardEnabled, frontmostPid, InputShield, inputShieldEnabled, OsCursorSource, restoreMinimizedEnabled, WindowRestore } from "../ui/index.js";
import { attachCowork, coworkOptionsFromEnv } from "../cowork/index.js";
import type { CoworkController } from "../cowork/index.js";
import { UserTabs, attachTabGroups, createUserTabBoundary } from "../usertabs/index.js";
import type { TabGroupsHandle } from "../usertabs/index.js";
import type { ExtensionReturn, UiModules } from "../ui/index.js";
import { UiRouter } from "./ui-router.js";
import { installTrustGuard, TrustService, trustCommands, normalizeSiteKey, isSiteMode, cleanWords, ruleFor, RULE_BLOCKED } from "../guard/index.js";
import type { Confirmer, SiteRules, TrustGuard } from "../guard/index.js";
import { TaskLogWriter } from "../tasklog/writer.js";
import type { ChromeInstance } from "@wwt/protocol";
import { startRunnerDaemon } from "../runner/daemon.js";
import type { RunnerDaemon } from "../runner/daemon.js";
import type { DaemonConfig } from "./config.js";
import { PRODUCT_VERSION } from "../version.js";

/** Version reported by `welcome` / `getBrowserVersion`: the root package.json version, via ../version.ts. */
export const DAEMON_VERSION = PRODUCT_VERSION;

/** Options of {@link composeDaemon}. */
export interface ComposeOptions {
  config: DaemonConfig;
  platform?: PlatformInfo;
  /** Called after everything is closed (the process should exit). */
  onExit?(): void;
  log?(line: string): void;
}

/** A composed, running daemon. */
export interface ComposedDaemon {
  readonly chrome: ChromeHostImpl;
  readonly host: SdkHost;
  readonly runner: RunnerDaemon;
  /** UI per profile Chrome (`ui.get(profileId)` → overlay, watcher, bridge). */
  readonly ui: UiRouter;
  /** Host API. */
  readonly hostapi: HostApiService;
  /** Profiles. */
  readonly profiles: ProfilesService;
  /** Co-work controllers by profile (`WWT_COWORK=1` only). */
  readonly cowork: ReadonlyMap<string, CoworkController>;
  /** Input shield of a profile's Chrome. Diagnostics and tests. */
  inputShield(profileId: string): InputShield | undefined;
  /** Stops IPC, the SDK host and every Chrome. Idempotent. */
  close(): Promise<void>;
}

/** Builds and starts the daemon. */
export async function composeDaemon(options: ComposeOptions): Promise<ComposedDaemon> {
  const { config } = options;
  const platform = options.platform ?? currentPlatform();
  const log = options.log ?? (() => {});

  // I4 agent-input log shared by the humanizer, the ownership controller and the InputWatcher.
  const inputLog = new RingAgentInputLog();
  // The humanizer's per-piece gate needs the host, which needs the ChromeHost: bind late.
  let host: SdkHost | undefined;
  // An unverified Chrome version goes to the daemon log, and once per version to the
  // stderr of the next CLI run that ends (a CLI-started daemon has no stderr of its own).
  const versionNotices = createVersionNotices(log);
  const chrome = new ChromeHostImpl({
    onVersionWarning: versionNotices.onVersionWarning,
    inputLog,
    humanizer: {
      shouldContinue: (targetId) => host?.ownership.isAgentInControl(targetId) ?? true,
      // Co-work (WWT_COWORK=1 only): the agent's input pieces wait while the person uses the page.
      ...(config.cowork ? { shouldPause: (targetId: string) => coworkHolding(targetId) } : {}),
    },
  });

  // I9 profile store. The configured profile (`--profile`, default "default") is the default one.
  const profileStore = new FileProfileStore({ platform });
  await profileStore.create(config.profileId);
  const running = new Set<string>();
  let hostapi: HostApiService | undefined;

  // The engine logs (level, message, data): keep warnings/errors (e.g. the one-time APC → DOM-walk switch), drop per-capture debug lines.
  // Agent format by default (escaped page strings, state and visibility markers). `WWT_SNAPSHOT_FORMAT=compat` gives the SDK's
  // verbatim text (golden comparisons only); `WWT_SNAPSHOT_HIDDEN=exclude|off` leaves visually hidden content out
  // or skips the check (default: marked `[hidden: …]`).
  const hiddenEnv = process.env.WWT_SNAPSHOT_HIDDEN;
  // `WWT_SNAPSHOT_MAX_CHARS` (characters, 0 = no cap; default 80000): the user's ceiling for one snapshot's text.
  const maxEnv = process.env.WWT_SNAPSHOT_MAX_CHARS;
  const snapMax = maxEnv !== undefined && /^\d{1,9}$/.test(maxEnv) ? Number(maxEnv) : undefined;
  // `WWT_SNAPSHOT_LOC_BUDGET` (locators × links, 0 = no bound): see `locatorBudget` of the snapshot engine.
  const locEnv = process.env.WWT_SNAPSHOT_LOC_BUDGET;
  const locBudget = locEnv !== undefined && /^\d{1,9}$/.test(locEnv) ? Number(locEnv) : undefined;
  const snapshotEngine = createSnapshotEngine({
    ...(locBudget !== undefined ? { locatorBudget: locBudget } : {}),
    log: (level, m) => level !== "debug" && log(`snapshot: ${m}`),
    ...(process.env.WWT_SNAPSHOT_FORMAT === "compat" ? { format: "compat" as const } : {}),
    ...(hiddenEnv === "exclude" || hiddenEnv === "off" ? { hidden: hiddenEnv } : {}),
    ...(snapMax !== undefined ? { maxChars: snapMax } : {}),
    // 305: `WWT_INFER_NAMES=0` drops `[inferred: close]` on icon-only controls; `WWT_SNAPSHOT_FOLD=0` cuts an
    // over-long snapshot at its end instead of folding long lists first.
    ...(process.env.WWT_INFER_NAMES === "0" ? { inferNames: false } : {}),
    ...(process.env.WWT_SNAPSHOT_FOLD === "0" ? { fold: false } : {}),
  });
  const idleWatchers = new Map<string, Unsubscribe>();

  // UI, one per profile Chrome, behind one I7 facade for the host.
  const ui = new UiRouter(
    (targetId) => host?.store.spaceOfTarget(targetId)?.profileId,
    (spaceId) => host?.store.get(spaceId)?.profileId,
  );
  const uiStarting = new Map<string, Promise<UiModules>>();
  const recentPageInputs = new Map<string, unknown>();
  const coworkByProfile = new Map<string, CoworkController>();
  // User tabs in agent windows (WWT_USER_TABS=1 only).
  const extensionReturns = new Map<string, ExtensionReturn>();
  const userTabs = config.userTabs ? new UserTabs({ get: (id) => host?.store.get(id) }) : undefined;
  function coworkHolding(targetId: string): boolean {
    const s = host?.store.spaceOfTarget(targetId);
    if (!s || s.ownership !== "agent") return false;
    return coworkByProfile.get(s.profileId)?.isUserHolding(s.id) ?? false;
  }
  // Tab group titles use the menu bar's name order (Space label → profile role → Space name).
  const tabGroupsByProfile = new Map<string, TabGroupsHandle>();
  const roles = new Map<string, string>();
  const refreshRoles = async (): Promise<void> => {
    try {
      const list = await profileStore.list();
      roles.clear();
      for (const r of list) if (r.role) roles.set(r.id, r.role);
    } catch (e) {
      log(`profile roles: ${(e as Error).message}`);
    }
  };
  await refreshRoles();
  const tabGroupName = (s: { id: number; profileId: string }): string | undefined => hostapi?.labelOf(s.id) || roles.get(s.profileId) || undefined;
  // The user's site rules, enforced on every agent command (guard/), and the action log.
  const trustGuards = new Map<string, TrustGuard>();
  const confirmers = new Map<string, Confirmer>();
  const actionsWriter = new TaskLogWriter({ dir: logsDir(platform), fileName: "actions.jsonl", maxBytes: 2 * 1024 * 1024, keep: 5, onError: (e) => log(`action log: ${e.message}`) });
  const trust = new TrustService({
    rulesFile: joinFor(platform, dataRoot(platform), "rules.json"),
    sink: actionsWriter,
    confirmer: () => [...confirmers.values()][0],
    warn: (m, e) => log(`trust: ${m}${e ? ` (${(e as Error)?.message ?? e})` : ""}`),
  });
  const layerReads = new Map<string, Promise<unknown>>();
  // Ghost approval, popups line, waiting window for bars (engine options, all off by default).
  const barAsks = new BarAsks({
    features: config.barFeatures ?? {},
    present: () => hostapi?.bar.present() ?? false,
    tab: (targetId) => {
      const t = host?.store.tab(targetId);
      return t ? { spaceId: t.spaceId, windowId: t.windowId, url: t.url } : undefined;
    },
    facts: async (targetId, x, y) => (await host?.sessions.evaluateIsolated(targetId, CONFIRM_FACTS_EXPR(x, y))) as ConfirmFacts | undefined,
    ring: async (targetId, rect) => {
      const t = host?.store.tab(targetId);
      const profileId = t ? host?.store.record(t.spaceId)?.profileId : undefined;
      const bridge = profileId ? ui.get(profileId)?.bridge : undefined;
      if (bridge) await bridge.layer(targetId, { confirmRing: rect ?? null });
    },
    offFile: joinFor(platform, dataRoot(platform), "bar-popups-off.json"),
    log,
  });
  const traced = new Set<string>();
  const focusGuards = new Map<string, { pid: number; guard: FocusGuard }>();
  const restorers = new Map<string, { pid: number; restorer: WindowRestore; off: () => void }>();
  /** `WWT_SHOW_WINDOW=1` (menu bar: "Show the window when work starts"): Space windows come to the front; default off. */
  const showWindowOnStart = () => process.env.WWT_SHOW_WINDOW === "1";
  // Input shield: the person's input does not reach agent-controlled tabs; never with co-work.
  const shields = new Map<string, { pid: number; shield: InputShield; off: () => void }>();
  // WWT_CONTROL_DIAG=<file>: JSON lines for every take-over decision and the input behind it (default off).
  const controlDiag = controlDiagFromEnv(process.env);

  // the take-over / give-back shortcut off or on another key = a copy of the extension under
  // this data root whose manifest says so; the product's own display can be off as a whole.
  const extensionPath = config.extensionPath ? extensionFolder(config.extensionPath, config.toggleShortcut, joinFor(platform, dataRoot(platform), "extension-shortcut"), log) : undefined;
  const shortcutKey = config.toggleShortcut === undefined ? undefined : (shortcutLabel(config.toggleShortcut, platform.platform) ?? null);
  const display = config.display !== false;
  if (!display) log("the product's own display is off (WWT_DISPLAY=0): no page bar, hand-off card or notification; bar.poll says display: false");
  if (config.toggleShortcut) log(`take-over / give-back shortcut: ${config.toggleShortcut}`);

  const startUi = async (profileId: string, mux: ChromeInstance["mux"]): Promise<UiModules> => {
    const existing = ui.get(profileId);
    if (existing) return existing;
    let p = uiStarting.get(profileId);
    if (!p) {
      p = (async () => {
        // Env UI options from compose config → createUi / attach (defaults: rich, grid on).
        const modules = await createUi({
          mux,
          agentLog: inputLog,
          extensionPath,
          toolbarPanel: config.toolbarPanel,
          ...(config.toggleShortcut === "off" ? { shortcutOff: true } : {}),
          ...(config.toggleShortcut !== undefined && extensionPath !== config.extensionPath ? { shortcut: config.toggleShortcut } : {}),
        });
        if (modules.extensionError) log(`ui ${profileId}: running without the extension (${modules.extensionError})`);
        const sc = modules.bridge?.shortcutCheck;
        if (sc) log(`ui ${profileId}: toggle shortcut ${sc.ok ? "is" : "is NOT"} ${config.toggleShortcut} (Chrome: ${JSON.stringify(sc.have)}${sc.reinstalled ? ", extension installed afresh" : ""}${sc.reason ? `; ${sc.reason}` : ""})`);
        // the extension's worker must be the one on disk (an old cached one drew the in-page bar without its look)
        const fresh = modules.bridge?.freshness;
        if (fresh?.reloaded) log(`ui ${profileId}: extension worker was stale (${fresh.reason}); reloaded${fresh.fresh ? "" : " and STILL STALE"}`);
        else if (fresh && !fresh.fresh) log(`ui ${profileId}: extension worker freshness unknown (${fresh.reason})`);
        const h = host!;
        // The trust guard runs before every other interceptor of this Chrome (registered before the host's).
        trustGuards.get(profileId)?.dispose();
        const bridge = modules.bridge;
        // With ghost approval on, the bar asks while a bar app is there; otherwise the extension's window, as before.
        const confirmer: Confirmer | undefined = barAsks.confirmer(bridge ? { ask: (r, t) => bridge.confirm(r, t) } : undefined);
        if (confirmer) confirmers.set(profileId, confirmer);
        else confirmers.delete(profileId);
        trustGuards.set(
          profileId,
          installTrustGuard(mux, {
            rules: () => trust.rules(),
            onRulesChange: (l) => trust.onChange(l),
            tab: (targetId) => h.store.tab(targetId),
            userInControl: (spaceId) => {
              const s = h.store.record(spaceId);
              return !!s && !!h.ownership.blockedReason(s);
            },
            log: trust.log,
            notify: (text) => trust.notice(text),
            ...(confirmer ? { confirmer } : {}),
            // Diagnostics/tests only: a shorter confirm window (never below 1 s; no answer = deny either way).
            ...(Number(process.env.WWT_CONFIRM_TIMEOUT_MS) >= 1000 ? { confirmTimeoutMs: Number(process.env.WWT_CONFIRM_TIMEOUT_MS) } : {}),
            warn: (m, e) => log(`guard ${profileId}: ${m}${e ? ` (${(e as Error)?.message ?? e})` : ""}`),
          }),
        );
        // Co-work prototype (WWT_COWORK=1 only; nothing is wired otherwise).
        const cowork = config.cowork
          ? attachCowork({
              mux,
              watcher: modules.watcher,
              registry: h.store,
              showCursor: (t, x, y) => modules.overlay.moveCursor(t, x, y),
              isAgentTabAction: (s, t, k) => h.ownership.isAgentTabAction(s, t, k),
              enabledFor: (s) => h.store.get(s)?.profileId === profileId,
              ...(userTabs ? { ignoreUserInput: userTabs.ignoreUserInput, ignoreTabAction: userTabs.wrapTabAction(undefined, (t) => h.ownership.wasCreatedByAgent(t), (s) => h.ownership.agentTabActionInFlight(s)) } : {}),
              interruptTab: (t) => chrome.entry(profileId)?.humanizer.interrupt(t),
              options: coworkOptionsFromEnv(process.env),
              log: (m) => log(m),
            })
          : undefined;
        if (cowork) coworkByProfile.set(profileId, cowork.controller);
        modules.attach({
          registry: cowork ? cowork.wrapRegistry(h.store, config.uiLang) : h.store,
          control: cowork ? cowork.wrap(h.ownership) : h.ownership,
          spaceFilter: (s) => s.profileId === profileId,
          isAgentTabAction: userTabs
            ? userTabs.wrapTabAction(
                (s, t, k) => h.ownership.isAgentTabAction(s, t, k),
                (t) => h.ownership.wasCreatedByAgent(t),
                (s) => h.ownership.agentTabActionInFlight(s),
              )
            : (s, t, k) => h.ownership.isAgentTabAction(s, t, k),
          ...(userTabs ? { ignoreUserInput: userTabs.ignoreUserInput, isUserTab: (s: number, t: string) => userTabs.isUserTab(s, t) } : {}),
          // standalone hand-off notification only when no app listens; window bring-up in one place (16)
          hasHostSubscriber: () => hostapi?.hasSubscriber() ?? false,
          ...(display ? {} : { display: false }),
          ...(shortcutKey !== undefined ? { shortcutKey } : {}),
          showWindow: async (s) => void (await hostapi?.windows.show(s.id, undefined, "window-button")),
          uiStyle: config.uiStyle,
          lang: config.uiLang,
          grid: config.uiGrid,
          edge: config.uiEdge,
          edgeLevel: config.uiEdgeLevel,
          ripple: config.uiRipple,
          edgeAdapt: config.uiEdgeAdapt,
          ...(config.uiCloudLook ? { cloudLook: config.uiCloudLook } : {}),
          // the app's floating bar replaces the page's own bar while it is up
          barWindow: () => hostapi?.bar.present() ?? false,
          barSpot: (id) => hostapi?.bar.spotOf(id),
        });
        // Control that went to the person only because the extension went away comes back with it.
        extensionReturns.get(profileId)?.dispose();
        if (modules.bridge) {
          extensionReturns.set(
            profileId,
            attachExtensionReturn({
              registry: filterRegistry(h.store, (s) => s.profileId === profileId),
              control: h.ownership,
              bridge: modules.bridge,
              lastUserInputAt: (id) => modules.attachment?.lastUserInputAt(id),
              log: (m) => log(m),
            }),
          );
        } else extensionReturns.delete(profileId);
        // A tab that became the person's loses the product's layers; the agent's tabs keep theirs.
        if (userTabs) userTabs.onChange((spaceId) => modules.attachment?.refresh(spaceId));
        if (controlDiag) {
          modules.watcher.setDiag((e) => controlDiag.write({ ...e, profileId }));
          // Slow extension calls (Windows: createTab / queryTabs 1.5–3 s) — names and durations only.
          if (modules.bridge) modules.bridge.onCallTimed = (name, ms, ok) => void (ms >= 300 && controlDiag.write({ ev: "bridge.slow", profileId, name, ms, ok }, { frontApp: false }));
        }
        // Diagnostics: remember the raw page event behind each report (logged with the agent records near it).
        const handle = modules.watcher.handlePageInput.bind(modules.watcher);
        modules.watcher.handlePageInput = (targetId, rec, source) => {
          // Input shield: a person's input that slipped in while the tab was open for the agent's own event is not a
          // take-over.
          const shield = shields.get(profileId)?.shield;
          if (shield && typeof rec.at === "number" && shield.openedAt(targetId, rec.at)) return;
          if (rec.type !== "wheel") {
            recentPageInputs.set(`${targetId}:${rec.at}`, rec);
            if (recentPageInputs.size > 100) recentPageInputs.delete(recentPageInputs.keys().next().value as string);
          }
          handle(targetId, rec, source);
        };
        if (userTabs) {
          // SDK commands on a user tab fail like another Space's tab (registered before the host's interceptors)
          mux.registerInterceptor("*", createUserTabBoundary(userTabs, h.store));
          // popups of a user tab are user tabs; closed tabs drop out
          mux.onBrowserEvent((ev) => {
            if (ev.method !== "Target.targetCreated") return;
            const info = (ev.params as { targetInfo?: { targetId: string; type: string; openerId?: string } }).targetInfo;
            if (info?.type === "page") userTabs.noteOpened(info.targetId, info.openerId);
          });
          h.store.events.on("tabsChanged", (e) => userTabs.prune(e.spaceId));
          h.store.events.on("closed", (e) => userTabs.prune(e.spaceId));
        }
        if (config.tabGroups && modules.bridge) {
          tabGroupsByProfile.get(profileId)?.dispose(); // a previous Chrome of this profile
          tabGroupsByProfile.set(
            profileId,
            attachTabGroups({
              registry: h.store,
              bridge: modules.bridge,
              ...(userTabs ? { userTabs } : {}),
              spaceFilter: (s) => s.profileId === profileId,
              lang: config.uiLang,
              nameOf: tabGroupName,
              log,
            }),
          );
        }
        ui.add(profileId, modules);
        return modules;
      })().finally(() => uiStarting.delete(profileId));
      uiStarting.set(profileId, p);
    }
    return p;
  };

  const ensure = async (profileId: string): Promise<BrowserHandle> => {
    // The app in front before Chrome starts gets the foreground back after the launch (quiet start).
    const fresh = !chrome.get(profileId);
    const frontBefore = fresh && focusGuardEnabled() && !showWindowOnStart() ? await frontmostPid() : 0;
    // The extension is loaded by the UI module's bridge (createUi), not by ChromeHost.launch (one of the two only).
    const instance = await chrome.launch({ id: profileId, userDataDir: await profileStore.userDataDir(profileId) }, { browser: config.browser });
    running.add(profileId);
    traceMark("ensure.chrome", { profile: profileId });
    // A minimized Space window comes back (without the foreground) before the agent works in it.
    // Registered before the UI's screenshot interceptor (which answers screenshots itself).
    if (restoreMinimizedEnabled() && restorers.get(profileId)?.pid !== instance.pid) {
      restorers.get(profileId)?.off();
      const restorer = new WindowRestore({ mux: instance.mux as never, beforeRestore: () => focusGuards.get(profileId)?.guard.expect(), log });
      const offs = [instance.mux.registerInterceptor("Page.captureScreenshot", (ctx) => restorer.intercept(ctx)), instance.mux.registerInterceptor("Input.*", (ctx) => restorer.intercept(ctx))];
      restorers.set(profileId, { pid: instance.pid, restorer, off: () => offs.forEach((o) => o()) });
    }
    const modules = await startUi(profileId, instance.mux);
    traceMark("ensure.ui", { profile: profileId });
    // macOS: Chrome activates itself for page dialogs and window.open; give the foreground back.
    if (focusGuardEnabled() && focusGuards.get(profileId)?.pid !== instance.pid) {
      focusGuards.get(profileId)?.guard.dispose();
      const guard = new FocusGuard({
        chromePid: instance.pid,
        onBrowserEvent: (l) => instance.mux.onBrowserEvent(l),
        log,
        ...(controlDiag ? { onFront: (e) => controlDiag.write({ ev: "front", profileId, ...e }) } : {}),
      });
      focusGuards.set(profileId, { pid: instance.pid, guard });
      if (frontBefore) guard.expect(frontBefore);
      modules.watcher.setFocusStolen((at) => guard.isStolen(at));
      controlDiag?.setFront(() => guard.frontInfo());
    }
    if (!config.cowork && inputShieldEnabled() && shields.get(profileId)?.pid !== instance.pid) {
      const prev = shields.get(profileId);
      prev?.off();
      prev?.shield.dispose();
      const h = host!;
      const bridge = modules.bridge;
      const registry = {
        list: () => h.store.list().filter((s) => s.profileId === profileId),
        get: (id: number) => h.store.get(id),
        spaceOfTarget: (t: string) => {
          const s = h.store.spaceOfTarget(t);
          return s?.profileId === profileId ? s : undefined;
        },
        events: h.store.events,
      };
      const shield = new InputShield({
        registry,
        session: (t) => instance.mux.internalSession(t),
        ...(userTabs ? { isUserTab: (s: number, t: string) => userTabs.isUserTab(s, t) } : {}),
        // without the product's display the shield still guards the page but shows no notice in it
        ...(bridge ? { layer: (t: string, st: Parameters<typeof bridge.layer>[1]) => (!display && "shieldNotice" in st ? Promise.resolve(true) : bridge.layer(t, st)), onLayerGeo: (l: Parameters<typeof bridge.onLayerGeo>[0]) => bridge.onLayerGeo(l) } : {}),
        ...(bridge && config.uiStyle === "rich" && OsCursorSource.supported() ? { cursor: new OsCursorSource({ log }) } : {}),
        chromePid: instance.pid,
        log,
      });
      instance.mux.setInputGate?.(shield.gate);
      const offUserTabs = userTabs?.onChange(() => shield.refresh());
      shields.set(profileId, {
        pid: instance.pid,
        shield,
        off: () => {
          offUserTabs?.();
          instance.mux.setInputGate?.(undefined);
        },
      });
    }
    // Diagnostics: WWT_CDP_TRACE=<file> appends "<epoch ms> <client> <method[:type]> [deltaY]" for every SDK command.
    const traceFile = process.env.WWT_CDP_TRACE;
    if (traceFile && !traced.has(profileId)) {
      traced.add(profileId);
      instance.mux.registerInterceptor("*", (ctx) => {
        const prm = (ctx.command.params ?? {}) as Record<string, unknown>;
        const line = `${Date.now()} ${ctx.clientId} ${ctx.command.method}${prm.type ? ":" + String(prm.type) : ""}${typeof prm.deltaY === "number" ? " " + Math.round(prm.deltaY) : ""}
`;
        try {
          appendFileSync(traceFile, line);
        } catch {
          /* diagnostics only */
        }
        return { kind: "pass" };
      });
    }
    const entry = chrome.entry(profileId);
    if (entry && config.chromeIdleMs > 0 && !idleWatchers.has(profileId)) {
      // The user closed the last window → close that Chrome (next call relaunches).
      idleWatchers.set(
        profileId,
        watchNoPages(entry.mux, {
          graceMs: config.chromeIdleMs,
          onIdle: () => {
            log(`chrome ${profileId}: no page left for ${config.chromeIdleMs} ms, closing`);
            // Drop the host's binding now (no Space can be left): a call that arrives while Chrome is closing
            // must go through ensure() → chrome.launch(), which waits for the close, not the dying mux.
            host?.detachBrowser(profileId);
            void chrome.close(profileId).catch((e) => log(`chrome close failed: ${(e as Error).message}`));
          },
        }),
      );
    }
    // CDP audit + restore of Spaces from a crashed Chrome / daemon (not awaited: it calls back into the host).
    kit?.onBrowserLaunched(profileId, instance.mux);
    return { mux: instance.mux, bridge: modules.bridge };
  };

  // stall watcher: default observe (records only); WWT_STALL_HANDOFF=on for actual T6; off disables.
  let onStall: ((r: StallRecord) => void) | undefined;
  const stallMode = stallModeFromEnv(process.env.WWT_STALL_HANDOFF);
  // Move only by default, in both input modes: a click to focus gives the field a pointerdown that the SDK's fill
  // contract does not have (e2e "a semantically equivalent formatted value is not typed twice" counts them, and a
  // page may open a picker on it). WWT_KEYBOARD_POINTER=click turns the click on.
  const keyboardPointerMode: KeyboardPointerMode = keyboardPointerFromEnv(process.env) ?? (process.env.WWT_INPUT === "direct" ? "off" : "move");
  host = new SdkHost({
    // Page probes (action reports) run script code outside the trust guard: only on `allow` sites.
    // Popups line: after each change-report read, the same `layers` read as page.layers(), in order per tab.
    onPageState: (targetId) => {
      if (!barAsks.wantsLayers()) return;
      const prev = layerReads.get(targetId) ?? Promise.resolve();
      const next = prev
        .then(() => host?.sessions.evaluateIsolated(targetId, LAYERS_PROBE))
        .then((v) => barAsks.noteLayers(targetId, v))
        .catch(() => undefined);
      layerReads.set(targetId, next);
      void next.finally(() => {
        if (layerReads.get(targetId) === next) layerReads.delete(targetId);
      });
    },
    pageProbeRefusal: (targetId) => {
      const tab = host?.store.tab(targetId);
      const r = ruleFor(trust.rules(), tab?.url);
      return r.mode === "block" ? `${RULE_BLOCKED} site ${r.site ?? "?"} is blocked (page probe)` : undefined;
    },
    // SDK methods that act inside the daemon (not through the guarded CDP path).
    openRefusal: (url) => {
      const r = ruleFor(trust.rules(), url);
      if (r.mode !== "block") return undefined;
      trust.log.record({ ...(r.site ? { site: r.site } : {}), action: "open", result: "blocked", rule: "block" });
      return `${RULE_BLOCKED} site ${r.site ?? "?"} is blocked`;
    },
    readRefusal: (targetId) => {
      const r = ruleFor(trust.rules(), host?.store.tab(targetId)?.url);
      return r.mode === "block" ? `${RULE_BLOCKED} site ${r.site ?? "?"} is blocked` : undefined;
    },
    profiles: {
      list: async () =>
        (await profileStore.list()).map((r) => ({ id: r.id, name: r.name, isDefault: r.id === config.profileId })),
    },
    browsers: { ensure },
    snapshotEngine,
    inputLog,
    overlay: ui,
    inputWatcher: ui,
    // Snapshot engine uses mux.browserCall (outside CDP interceptors); hide the rich layer explicitly.
    hideForCapture: (targetId) => ui.hideForCapture(targetId),
    uiWiring: "external",
    lang: config.uiLang,
    productVersion: DAEMON_VERSION,
    windowSize: config.windowSize,
    // SDK element probes in an isolated world. On by default; `WWT_ISOLATE_PROBES=0` turns it off.
    isolateElementProbes: process.env.WWT_ISOLATE_PROBES !== "0",
    // The agent's pointer goes to the field before fill / press / selectOption / setInputFiles:
    // move only (WWT_KEYBOARD_POINTER=click also clicks a text field); WWT_INPUT=direct → off.
    keyboardPointer: () => keyboardPointerMode,
    // Clearer "covered" errors; WWT_OBSTRUCTION_HINTS=0 keeps the SDK's own texts.
    obstructionHints: process.env.WWT_OBSTRUCTION_HINTS !== "0",
    // Smart settle: WWT_SMART_SETTLE=0 → off (fixed waits); WWT_TRACKING_HOSTS=off drops the built-in tracking
    // list; WWT_TRACKING_HOSTS_EXTRA="a.com,b.net" adds hosts that are never waited for.
    settle: settleOption(process.env),
    blocked: blockedEnabled(process.env),
    blockedFast: blockedFastEnabled(process.env),
    // 305: a click on the target's own label or same-name twin counts, a hover menu is moved off once; WWT_COVER_RELAY=0 → SDK rules.
    coverRelay: coverRelayEnabled(process.env),
    ...(userTabs ? { hiddenTab: userTabs.hiddenTab } : {}),
    controlNote: (spaceId) => {
      for (const r of extensionReturns.values()) {
        const note = r.noteOf(spaceId);
        if (note) return note;
      }
      return undefined;
    },
    stallMode,
    onStall: (r) => onStall?.(r),
    log: (m, e) => log(`sdk-host: ${m}${e ? ` ${(e as Error)?.message ?? String(e)}` : ""}`),
  });
  const sdkHost = host;

  // Recovery + task log. WWT_SPACE_IDLE_HOURS: idle agent-Space clean-up (default 24, 0 = off).
  const idleHours = Number(process.env.WWT_SPACE_IDLE_HOURS ?? "24");
  const kit: RecoveryKit = createRecoveryKit({
    host: sdkHost,
    platform,
    version: DAEMON_VERSION,
    log: (m) => log(`recovery: ${m}`),
    idleCleanup: Number.isFinite(idleHours) && idleHours > 0,
    ...(Number.isFinite(idleHours) && idleHours > 0 ? { reaper: { idleMs: idleHours * 3_600_000 } } : {}),
    manager: { exitPending: () => chrome.exitPending() },
  });
  kit.start();
  onStall = (r) => {
    const payload = { spaceId: r.spaceId, kind: r.kind, method: r.method, ms: r.ms, reason: r.reason };
    if (r.action === "suppressed") kit.taskLog.event("stall.suppressed", { ...payload, suppressed: r.suppressed ?? "cooldown" });
    else if (r.action === "handoff") kit.taskLog.event("stall.handoff", payload);
    else kit.taskLog.event("stall.would_handoff", payload);
  };
  // "Show the window when work starts" (WWT_SHOW_WINDOW=1): a new Space's window comes to the front.
  // Off (default): it stays behind the app in use (windows are created in the background; the FocusGuard gives the
  // foreground back if Chrome takes it).
  sdkHost.store.events.on("created", (space) => {
    if (!showWindowOnStart()) return;
    const id = (space as { id?: number }).id;
    if (typeof id === "number") setTimeout(() => void hostApi.windows.show(id).catch(() => undefined), 300);
  });
  // Restores run when the profile's Chrome launches; nothing else would launch it (no Space is left), so launch it here.
  const relaunchForRestore = (profileId: string, why: string): void => {
    if (kit.canIdleShutdown()) return; // nothing pending
    log(`recovery: launching Chrome ${profileId} to restore Spaces (${why})`);
    void sdkHost.attachBrowser(profileId).catch((e) => log(`recovery relaunch failed: ${(e as Error).message}`));
  };
  setTimeout(() => relaunchForRestore(config.profileId, "previous run"), 500).unref();

  if (controlDiag) {
    log(`control diagnostics: ${controlDiag.file}`);
    sdkHost.store.events.on("control", (e) => {
      if (e.from === e.to) return;
      const s = sdkHost.store.get(e.spaceId);
      controlDiag.write({ ev: "control", spaceId: e.spaceId, from: e.from, to: e.to, source: e.source, by: e.by, reason: e.reason, at: e.at, stall: e.stall, tabs: s?.targetIds.length, active: s?.activeTargetId });
    });
  }
  sdkHost.store.events.on("control", (e) =>
    log(`control space ${e.spaceId}: ${e.from} -> ${e.to} (${e.reason ?? "-"}, source ${e.source ?? "-"}, by ${e.by ?? "-"}, waiters ${e.waiters ?? "-"})`),
  );

  ui.on("userInput", (e) => {
    if (e.kind === "wheel") return log(`ui userInput space ${e.spaceId} tab ${e.targetId}: wheel via ${e.source}`);
    const near = inputLog.query(e.targetId, e.at - 3000).slice(-8).map((r) => `${r.type}${r.key ? "(" + r.key + ")" : ""}@${r.sentAt - e.at}/${r.ackAt === undefined ? "-" : r.ackAt - e.at}${r.synthesized ? "s" : ""}`);
    log(`ui userInput space ${e.spaceId} tab ${e.targetId}: ${e.kind} via ${e.source} page=${JSON.stringify(recentPageInputs.get(`${e.targetId}:${e.at}`))} agent(sent/ack ms rel)=[${near.join(" ")}]`);
  });
  if (controlDiag) {
    ui.on("userTabAction", (e) => {
      const grace = sdkHost.ownership.tabActionGrace(e.spaceId, e.targetId);
      controlDiag.write({ ev: "tab.action", spaceId: e.spaceId, kind: e.kind, targetId: e.targetId, at: e.at, lagMs: Date.now() - e.at, graceLeftMs: grace, ownership: sdkHost.store.get(e.spaceId)?.ownership });
    });
  }
  ui.on("userTabAction", (e) => log(`ui userTabAction space ${e.spaceId} tab ${e.targetId}: ${JSON.stringify(e)}`));

  chrome.onExit((info) => {
    focusGuards.get(info.profileId)?.guard.dispose();
    focusGuards.delete(info.profileId);
    restorers.get(info.profileId)?.off();
    restorers.delete(info.profileId);
    shields.get(info.profileId)?.off();
    shields.get(info.profileId)?.shield.dispose();
    shields.delete(info.profileId);
    trustGuards.get(info.profileId)?.dispose();
    trustGuards.delete(info.profileId);
    confirmers.delete(info.profileId);
    kit.onChromeExit(info); // before detachBrowser, so the journal keeps the Spaces for restore
    idleWatchers.get(info.profileId)?.();
    idleWatchers.delete(info.profileId);
    log(`chrome ${info.profileId} exited (code ${info.code}, signal ${info.signal}, expected ${info.expected})`);
    running.delete(info.profileId);
    sdkHost.detachBrowser(info.profileId);
    if (!info.expected) setTimeout(() => relaunchForRestore(info.profileId, "Chrome exited"), 1500).unref();
    extensionReturns.get(info.profileId)?.dispose();
    extensionReturns.delete(info.profileId);
    void ui.remove(info.profileId)?.dispose().catch((e) => log(`ui dispose: ${(e as Error).message}`));
  });

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      for (const off of idleWatchers.values()) off();
      idleWatchers.clear();
      await runner.close().catch((e) => log(`runner close: ${(e as Error).message}`));
      await kit.close().catch((e) => log(`recovery close: ${(e as Error).message}`));
      await sdkHost.dispose().catch((e) => log(`host dispose: ${(e as Error).message}`));
      for (const g of trustGuards.values()) g.dispose();
      trustGuards.clear();
      await trust.log.close().catch(() => undefined);
      profiles.dispose();
      for (const g of tabGroupsByProfile.values()) g.dispose();
      for (const r of extensionReturns.values()) r.dispose();
      tabGroupsByProfile.clear();
      await hostApi.dispose().catch((e) => log(`hostapi dispose: ${(e as Error).message}`));
      for (const g of focusGuards.values()) g.guard.dispose();
      focusGuards.clear();
      for (const g of shields.values()) {
        g.off();
        g.shield.dispose();
      }
      shields.clear();
      for (const id of [...running]) await ui.remove(id)?.dispose().catch(() => {});
      await chrome.close().catch((e) => log(`chrome close: ${(e as Error).message}`));
      await snapshotEngine.close().catch(() => {});
    })();
    return closing;
  };

  // First-run flow: its SetupHost is implemented here over SdkHost / ChromeHost / host API.
  const setupSpaces = new Map<string, number>();
  const loginSpaces = new Map<string, number>();
  /** A window the daemon did not make for a task = a user window → user-owned Space (no CDP input is sent). */
  const openUserWindow = async (profileId: string, url: string, name: string): Promise<number> => {
    await sdkHost.attachBrowser(profileId);
    const mux = chrome.get(profileId)!.mux;
    const { targetId } = (await mux.browserCall("Target.createTarget", { url, newWindow: true })) as { targetId: string };
    for (let i = 0; i < 250; i++) {
      await sdkHost.settle();
      const space = sdkHost.store.spaceOfTarget(targetId);
      if (space) {
        const rec = sdkHost.store.record(space.id);
        if (rec) rec.name = name;
        return space.id;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("the window was not tracked");
  };
  const setupHost: SetupHost = {
    async openSettingsSpace(profileId, url) {
      const known = setupSpaces.get(profileId);
      if (known !== undefined && sdkHost.store.get(known)) {
        return known;
      }
      const id = await openUserWindow(profileId, url, uiText(config.uiLang, "login.setupWindow"));
      setupSpaces.set(profileId, id);
      return id;
    },
    async openTab(spaceId, url) {
      const space = sdkHost.store.get(spaceId);
      if (!space) throw new Error(`no space ${spaceId}`);
      const bridge = ui.get(space.profileId)?.bridge;
      if (bridge?.available()) await bridge.createTab(space.windowId, url, true);
      else await chrome.get(space.profileId)?.mux.browserCall("Target.createTarget", { url, newWindow: true });
    },
    showWindow: async (spaceId) => void (await hostApi.windows.show(spaceId)),
    hasAgentSpaces: (profileId) => sdkHost.store.records().some((s) => s.profileId === profileId && s.createdBy === "agent"),
    isRunning: (profileId) => running.has(profileId),
    closeProfile: (profileId) => chrome.close(profileId),
    notifyCompleted: (payload) => hostApi.notifySetupCompleted(payload),
  };
  const profiles = new ProfilesService({ store: profileStore, host: setupHost });
  // Sign-in helper: sign-in pages as tabs of one user-owned window per profile (Manual).
  const login = new LoginHelper(
    {
      profileIds: async () => (await profileStore.list()).map((r) => r.id),
      defaultProfileId: () => profileStore.defaultId(),
      async openLoginSpace(profileId, urls) {
        const known = loginSpaces.get(profileId);
        if (known !== undefined && sdkHost.store.get(known)) {
          for (const u of urls) await setupHost.openTab(known, u);
          return known;
        }
        const id = await openUserWindow(profileId, urls[0]!, uiText(config.uiLang, "login.title"));
        loginSpaces.set(profileId, id);
        for (const u of urls.slice(1)) await setupHost.openTab(id, u);
        return id;
      },
      showWindow: (spaceId) => setupHost.showWindow(spaceId),
    },
    loginMarksFile(platform),
  );

  const hostApi = new HostApiService({
    asks: barAsks,
    ...(display ? {} : { display: false }),
    registry: sdkHost.store,
    callerOf: (spaceId) => sdkHost.callerOf(spaceId),
    ...(userTabs ? { isUserTab: (s: number, t: string) => userTabs.isUserTab(s, t) } : {}),
    control: sdkHost.ownership,
    browser: (profileId) => {
      const c = chrome.get(profileId);
      return c ? { mux: c.mux, bridge: ui.get(profileId)?.bridge, pid: c.pid } : undefined;
    },
    profilesService: profiles,
    login,
    trust: {
      state: () => trust.state(),
      set: async (r) => {
        const sites: SiteRules["sites"] = {};
        for (const [k, m] of Object.entries(r.sites)) {
          const key = normalizeSiteKey(k);
          if (!key || !isSiteMode(m)) return { applied: false, loosens: [], error: `bad rule ${k}: ${m}` };
          sites[key] = m;
        }
        if (!isSiteMode(r.default)) return { applied: false, loosens: [], error: `bad default ${r.default}` };
        const res = await trust.change({ v: 1, default: r.default, sites, confirmWords: cleanWords(r.confirmWords), maskNumbers: r.maskNumbers !== false, strictSubrequests: r.strictSubrequests === true }, "menu bar app");
        return { applied: res.applied, loosens: res.loosens, ...(res.error ? { error: res.error } : {}) };
      },
      recent: (limit) => trust.recent(limit),
      onEntry: (l) => trust.log.onEntry(l),
    },
    channel: sdkHost.channelHub,
    onViewerInput: (spaceId, record) => {
      for (const id of running) ui.get(id)?.watcher.noteViewerInput(record);
      sdkHost.ownership.noteUserActivity(spaceId);
    },
    version: DAEMON_VERSION,
  });
  hostapi = hostApi;
  // A question ends when the person takes control or the space closes (never approved by that).
  sdkHost.store.events.on("control", (e) => {
    if (e.to !== "agent") barAsks.cancel(e.spaceId);
  });
  sdkHost.store.events.on("closed", (e) => barAsks.forgetSpace(e.spaceId));
  // A label (one Space) or a role (any Space) changed: re-title the tab groups.
  hostApi.onNamesChanged((spaceId) => {
    if (spaceId !== undefined) for (const g of tabGroupsByProfile.values()) g.refresh(spaceId);
    else void refreshRoles().then(() => tabGroupsByProfile.forEach((g) => g.refresh()));
  });
  // The floating bar app came or went: every page's layer shows or hides its own bar accordingly.
  hostApi.bar.onPresence(() => {
    for (const sp of sdkHost.store.list()) ui.get(sp.profileId)?.attachment?.refresh(sp.id);
  });
  // A floating bar moving no longer repaints the layer: the edge haze stays as it is behind the bar
  // (cheaper, and no other window shows through behind the bar). bar.place is still accepted.
  const profileCommands = createProfileCommands(profiles, profileStore);

  const runner: RunnerDaemon = await startRunnerDaemon({
    host: sdkHost,
    serverName: config.serverName,
    version: DAEMON_VERSION,
    platform,
    onShutdown: () => void close().finally(() => options.onExit?.()),
    hostApi: hostApi,
    // The daemon's snapshot delta option reaches every script as its environment.
    ...(config.snapshotDelta ? { workerEnv: { WWT_SNAPSHOT_DELTA: "1" } } : {}),
    runner: {
      commands: { ...profileCommands.commands, ...hostApiCommands(hostApi), ...trustCommands(trust), ...loginCommands(login, async () => (await profileStore.list()).map((r) => ({ id: r.id, isDefault: r.isDefault, ...(r.role ? { role: r.role } : {}) }))) },
      importHandler: profileCommands.importHandler,
      spaceCount: () => sdkHost.store.records().length,
      takeNotices: () => [...versionNotices.take(), ...trust.takeNotices()],
      chromeInfo: () =>
        [...running]
          .map((id) => chrome.get(id))
          .filter((i): i is NonNullable<typeof i> => !!i)
          .map((i) => ({ profileId: i.profileId, pid: i.pid, version: i.version })),
    },
    log,
  });

  return { chrome, host: sdkHost, runner, ui, hostapi: hostApi, profiles, cowork: coworkByProfile, inputShield: (id) => shields.get(id)?.shield, close };
}

/** The host's `settle` option from the environment. */
export function settleOption(env: NodeJS.ProcessEnv): false | { extraHosts: string[]; trackingOff: boolean } {
  if (env.WWT_SMART_SETTLE === "0" || env.WWT_SMART_SETTLE === "off") return false;
  const extraHosts = String(env.WWT_TRACKING_HOSTS_EXTRA ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => /^[a-z0-9.-]{1,120}$/.test(h))
    .slice(0, 200);
  return { extraHosts, trackingOff: env.WWT_TRACKING_HOSTS === "off" || env.WWT_TRACKING_HOSTS === "0" };
}
