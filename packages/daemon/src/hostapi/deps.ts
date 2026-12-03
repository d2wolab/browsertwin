/**
 * What the host API needs from the rest of the daemon. Composition
 * fills this from SdkHost (6), the Chrome host (4), the UI (8) and the profile
 * store (9). Everything except `registry`, `control` and `browser` is optional;
 * a missing piece makes its methods answer `NOT_AVAILABLE`.
 *
 * Nothing here is specific to one app: no Space names, no app guards.
 *
 * @module
 */

import type {
  AgentInputRecord,
  CdpMux,
  ExtensionBridge,
  HostApiMethods,
  HostProfile,
  ProfileRetention,
  ProfileStore,
  SpaceControl,
  SpaceId,
  SpaceRegistry,
  Unsubscribe,
} from "@wwt/protocol";

/** One running Chrome as the host API sees it. */
export interface HostBrowser {
  /** Multiplexer of that Chrome. */
  mux: CdpMux;
  /** Companion extension, when loaded (needed for `tabs.activate`). */
  bridge?: ExtensionBridge;
  /** Chrome browser process id (macOS foreground fallback). */
  pid?: number;
}

/** First-run sign-in flow. */
export interface HostSetupService {
  /** Opens the user-owned setup Space and shows its window. */
  start(params: { profileId?: string; sites?: string[] }): Promise<{ spaceId: SpaceId }>;
  /** Fires when sign-in is judged complete. */
  onCompleted(listener: (event: { profileId: string; account?: string }) => void): Unsubscribe;
}

/** What `profiles.*` / `setup.start` need from the profiles module's ProfilesService. */
export interface HostProfilesService {
  list(): Promise<{ profiles: HostProfile[]; retention: ProfileRetention }>;
  setRetention(mode: ProfileRetention): Promise<{ retention: ProfileRetention }>;
  remove(id: string, backup?: boolean): Promise<{ removed: string; backupPath?: string }>;
  /** `profiles.setRole` (optional). */
  setRole?(id: string, role: string): Promise<{ id: string; role?: string }>;
  /** `profiles.create` (optional). */
  createNamed?(role: string): Promise<{ id: string; role: string }>;
  startSetup(params: { profileId?: string; sites?: readonly string[] }): Promise<{ spaceId: SpaceId; profileId?: string }>;
}

/** What `login.*` needs (packages/daemon/src/profiles/login-helper.ts). */
export interface HostLoginHelper {
  sites(): Promise<HostApiMethods["login.sites"]["result"]>;
  open(params: { profileId?: string; sites: readonly string[] }): Promise<{ profileId: string; spaceId: SpaceId; opened: { key: string; url: string }[] }>;
  mark(params: { profileId?: string; keys: readonly string[]; done: boolean }): Promise<HostApiMethods["login.mark"]["result"]>;
  forget(params: { profileId?: string; keys: readonly string[] }): Promise<HostApiMethods["login.forget"]["result"]>;
  done(params: { profileId?: string; marked: readonly string[] }): Promise<{ profileId: string; marks: Record<string, string> }>;
}

/** Brings a Chrome process to the OS foreground after `Target.activateTarget` (macOS fallback). */
export type ForegroundHelper = (browser: { profileId: string; pid?: number }) => Promise<void>;

/** Dependencies of {@link HostApiService}. */
export interface HostApiDeps {
  /** Engine options (off by default): ghost approval, popups line, waiting window; `bar.confirm` / `bar.popupsOff`. */
  asks?: import("./bar-asks.js").BarAsks;
  /** 305: `false` = the product's own display is off (`bar.poll` says `display: false`). Default on. */
  display?: boolean;
  /** Message channel: the bar's input and the messages it shows. */
  channel?: import("../channel/hub.js").ChannelHub;
  /** I5 Space registry (SdkHost `host.store`). */
  registry: SpaceRegistry;
  /** App that ran the script that opened a Space (`HostSpace.caller`), when known. */
  callerOf?(spaceId: SpaceId): string | undefined;
  /** "Share my tabs" (usertabs): the tab is the person's, not the agent's. Bars count only windows with an agent tab. */
  isUserTab?(spaceId: SpaceId, targetId: string): boolean;
  /** I5 ownership operations (SdkHost `host.ownership`). */
  control: SpaceControl;
  /** Running Chrome of a profile, or `undefined` (never launches one). */
  browser(profileId: string): HostBrowser | undefined;
  /**
   * the profiles module's ProfilesService (`packages/daemon/src/profiles`). When given, `profiles.*` and
   * `setup.start` call it (errors carrying a numeric `code` keep that host API code);
   * `profiles`/`profileRunning`/`closeProfileBrowser`/`setup.start` below are then unused.
   */
  profilesService?: HostProfilesService;
  /** Sign-in helper (`login.*`). */
  login?: HostLoginHelper;
  /** Site rules and action log (`rules.*`, `actions.recent`). */
  trust?: HostTrust;
  /** I9 profile store for `profiles.*` (used when `profilesService` is absent). */
  profiles?: Pick<ProfileStore, "list" | "retention" | "setRetention" | "remove" | "signinState" | "setRole">;
  /** Whether Chrome of a profile is running (`profiles.list[].running`). */
  profileRunning?(profileId: string): boolean;
  /** Closes Chrome of a profile before `profiles.remove`. */
  closeProfileBrowser?(profileId: string): Promise<void>;
  /** First-run flow for `setup.start` / `setup.completed`. */
  setup?: HostSetupService;
  /**
   * Called for every input relayed from an app (T1d). Composition forwards it to
   * the UI module's `watcher.noteViewerInput(record)` (drops the duplicate the content
   * script sees) and the host's `ownership.noteUserActivity(spaceId)` (T4a quiet clock).
   */
  onViewerInput?(spaceId: SpaceId, record: AgentInputRecord): void;
  /**
   * Called right after `window.show` sent `Target.activateTarget`. Default: macOS
   * activates the Chrome process by pid; other platforms do nothing.
   */
  foreground?: ForegroundHelper;
  /** Daemon version (diagnostics). */
  version?: string;
  /** Clock (tests). */
  now?(): number;
  /** Diagnostics sink. Never receives frame data. */
  log?(line: string): void;
}

/** Screencaster tuning (defaults follow I11 `SCREENCAST_DEFAULTS`). */
export interface ScreencastOptions {
  /** Live screencasts at once; more streams fall back to screenshot polling (default 6). */
  maxConcurrent?: number;
  /** Hard cap of streams of any kind (default 32). */
  maxStreams?: number;
  /** Polling interval of fallback streams, ms (default 2000). */
  pollIntervalMs?: number;
  /**
   * Streams asking for fewer fps than this (thumbnails) use screenshot polling at their own
   * rate instead of a live screencast (default 2). Measured on Chrome 157/Windows: five live
   * 1-fps thumbnails next to one main stream lowered every window's rAF rate ~60→~31,
   * the main stream alone did not (measured). 0 = always live when a slot is free.
   */
  pollBelowFps?: number;
  /** Window-state check interval for streamed Spaces, ms (default 2000; 0 = off). */
  windowPollMs?: number;
  /** Frames kept for background tabs (memory only, default 64 targets). */
  lastFrameCache?: number;
  /** A live stream with no frame after this many ms gets one screenshot (static pages repaint never; default 500, 0 = off). */
  firstFrameMs?: number;
  /** Frames sent to the app but not yet acked before Chrome is held back (default 2). */
  maxInFlight?: number;
}

/** What `rules.*` and `actions.recent` need (`guard/service.ts`). */
export interface HostTrust {
  state(): import("@wwt/protocol").HostRulesState;
  set(rules: import("@wwt/protocol").HostRules): Promise<{ applied: boolean; loosens: string[]; error?: string }>;
  recent(limit?: number): import("@wwt/protocol").HostActionEntry[];
  /** Each new action-log entry (floating bar activity list). */
  onEntry?(listener: (entry: import("@wwt/protocol").HostActionEntry) => void): () => void;
}
