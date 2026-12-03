/**
 * FocusGuard (macOS): gives the OS foreground back when the Space Chrome takes it by itself.
 *
 * On macOS Chrome activates its own app (NSApp activate) when a page opens a JS dialog
 * (`alert/confirm/prompt`) and when a click opens a tab or popup with `window.open`
 * (measured on Chrome 158, macOS 26: each of the four steals the foreground ~100–500 ms
 * after the event). The user, working in another app, keeps typing — and the keys land in
 * the agent's page, where the InputWatcher rightly reads them as the user's and takes over
 * (`BTWIN_TASK_SPACE_USER_IN_CONTROL`
 * cascades). Agent work must never change the OS focus.
 *
 * The guard watches the frontmost app (one long-lived JXA process polling
 * `NSWorkspace.frontmostApplication` every 50 ms) and, when the Space Chrome becomes
 * frontmost within {@link FocusGuardOptions.windowMs} after such a page event, activates
 * the app that was frontmost before (`NSRunningApplication.activateWithOptions`, no Apple
 * Events, no permission prompt). Keys the page sees while the foreground was stolen are
 * reported by {@link FocusGuard.isStolen} so the InputWatcher does not take over for them.
 * A user who switches to the Space Chrome on their own (no page event just before) is left alone.
 *
 * `WWT_FOCUS_GUARD=off` disables it. Other platforms: not created.
 *
 * @module
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";

import type { CdpEvent, Unsubscribe } from "@wwt/protocol";

/** Source of "frontmost app changed" notices. */
export interface FrontmostSource {
  /** Calls `listener(pid, at)` on every change (first call: the current app). */
  start(listener: (pid: number, at: number) => void): void;
  stop(): void;
}

/** Options. */
export interface FocusGuardOptions {
  /** Browser process id of the Space Chrome. */
  chromePid: number;
  /** Browser-level CDP events of that Chrome (`CdpMux.onBrowserEvent`). */
  onBrowserEvent(listener: (e: CdpEvent) => void): Unsubscribe;
  /** Frontmost-app notices (default: JXA poller). */
  frontmost?: FrontmostSource;
  /** Activates an app by pid (default: JXA `activateWithOptions`). */
  activate?(pid: number): Promise<void>;
  /** How long after a page event a Chrome activation counts as self-activation (default 1500 ms). */
  windowMs?: number;
  /** Slack around the stolen interval for {@link FocusGuard.isStolen} (default 150 ms). */
  slackMs?: number;
  /**
   * Longest a stolen interval counts while Chrome stays frontmost (default {@link FOCUS_GUARD_MAX_STEAL_MS}). The
   * give-back can fail (macOS cooperative activation ignores it, or the app that was front is gone): Chrome then stays
   * frontmost and, without a cap, the interval stayed open until another app came to the front — every key in the
   * meantime, also a person's who is now really in the Space Chrome, was dropped as stray and never took over
   * (a flaky control-cycle test). A person typing into the app they were in reaches it again
   * within this time or notices.
   */
  maxStealMs?: number;
  now?: () => number;
  log?: (message: string) => void;
  /** Diagnostics: every frontmost change (`WWT_CONTROL_DIAG`). */
  onFront?: (e: { pid: number; at: number; chrome: boolean; verdict: "steal" | "unexplained" | "other" | "first" | "same"; lastPageEventAgoMs: number | null }) => void;
}

/** One stolen-foreground interval (epoch ms; `end` unset while it lasts). */
interface Steal {
  start: number;
  end?: number;
}

/** An activation up to this long before the page event is still caused by it. */
const EARLY_MS = 300;

/** Default window after a page event. */
export const FOCUS_GUARD_WINDOW_MS = 1500;

/** Default {@link FocusGuardOptions.maxStealMs}. */
export const FOCUS_GUARD_MAX_STEAL_MS = 1500;

/**
 * Page events after which Chrome on macOS may activate itself: a JS dialog, and any new tab or window (a popup, and
 * now also the agent's own new Space windows and tabs; a person who opens a tab in Chrome already
 * has it in front, so nothing changes for them).
 */
export function isFocusStealingEvent(e: CdpEvent): boolean {
  if (e.method === "Page.javascriptDialogOpening") return true;
  if (e.method === "Target.targetCreated") {
    const info = e.params?.targetInfo as { type?: string } | undefined;
    return info?.type === "page";
  }
  return false;
}

/** See the module comment. */
export class FocusGuard {
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly slackMs: number;
  private readonly maxStealMs: number;
  private readonly frontmost: FrontmostSource;
  private readonly activate: (pid: number) => Promise<void>;
  private readonly off: Unsubscribe;
  private lastEventAt = -Infinity;
  private lastOther: number | undefined;
  private unexplained: { at: number; prev: number } | undefined;
  private front: number | undefined;
  private readonly steals: Steal[] = [];
  /** Counters (tests, diagnostics). */
  readonly stats = { events: 0, steals: 0, restored: 0, ignoredActivations: 0 };

  constructor(private readonly opts: FocusGuardOptions) {
    this.now = opts.now ?? Date.now;
    this.windowMs = opts.windowMs ?? FOCUS_GUARD_WINDOW_MS;
    this.slackMs = opts.slackMs ?? 150;
    this.maxStealMs = opts.maxStealMs ?? FOCUS_GUARD_MAX_STEAL_MS;
    this.frontmost = opts.frontmost ?? new JxaFrontmost();
    this.activate = opts.activate ?? jxaActivate;
    this.off = opts.onBrowserEvent((e) => {
      if (!isFocusStealingEvent(e)) return;
      this.stats.events++;
      const now = this.now();
      this.lastEventAt = now;
      // Chrome can activate before its CDP event reaches us: an unexplained activation just before counts too.
      const u = this.unexplained;
      this.unexplained = undefined;
      if (u && this.front === this.opts.chromePid && now - u.at <= EARLY_MS) this.steal(u.at, u.prev, now);
    });
    this.frontmost.start((pid, at) => this.onFront(pid, at));
  }

  /**
   * Something the daemon does is about to (or just did) make Chrome come to the front by itself — its launch, a
   * minimized window being restored: the next activation within the window is given back. `prev` is the app that was
   * in front before (needed after a launch, when the guard has not seen another app yet). If Chrome is already in
   * front, it is given back now.
   */
  expect(prev?: number): void {
    const now = this.now();
    this.lastEventAt = now;
    if (prev && prev > 0 && prev !== this.opts.chromePid) this.lastOther = prev;
    if (this.front === this.opts.chromePid && this.lastOther !== undefined) this.steal(now, this.lastOther, now);
  }

  /** Whether a page input seen at `at` fell into a stolen-foreground interval. */
  isStolen(at: number): boolean {
    return this.steals.some((s) => at >= s.start - this.slackMs && at <= Math.min(s.end ?? this.now(), s.start + this.maxStealMs) + this.slackMs);
  }

  /** Foreground as last polled (diagnostics). */
  frontInfo(): { pid?: number; chromePid: number; chromeFront: boolean; lastPageEventAgoMs: number | null; steals: number; ignoredActivations: number } {
    const ago = Number.isFinite(this.lastEventAt) ? this.now() - this.lastEventAt : null;
    return { pid: this.front, chromePid: this.opts.chromePid, chromeFront: this.front === this.opts.chromePid, lastPageEventAgoMs: ago, steals: this.stats.steals, ignoredActivations: this.stats.ignoredActivations };
  }

  dispose(): void {
    this.off();
    this.frontmost.stop();
  }

  private onFront(pid: number, at: number): void {
    const before = this.stats.steals;
    const ignored = this.stats.ignoredActivations;
    const was = this.front;
    this.onFrontInner(pid, at);
    if (!this.opts.onFront) return;
    const chrome = pid === this.opts.chromePid;
    const verdict = !chrome ? "other" : was === undefined ? "first" : was === pid ? "same" : this.stats.steals > before ? "steal" : this.stats.ignoredActivations > ignored ? "unexplained" : "other";
    try {
      this.opts.onFront({ pid, at, chrome, verdict, lastPageEventAgoMs: Number.isFinite(this.lastEventAt) ? at - this.lastEventAt : null });
    } catch {
      /* diagnostics only */
    }
  }

  private onFrontInner(pid: number, at: number): void {
    const was = this.front;
    this.front = pid;
    const open = this.steals.at(-1);
    if (pid !== this.opts.chromePid) {
      if (open && open.end === undefined) open.end = at;
      if (pid > 0) this.lastOther = pid;
      return;
    }
    if (was === undefined || was === pid) return; // first notice, or no change
    const prev = this.lastOther;
    if (prev === undefined) return;
    if (at - this.lastEventAt > this.windowMs) {
      this.stats.ignoredActivations++;
      this.unexplained = { at, prev };
      return;
    }
    this.steal(at, prev, this.lastEventAt);
  }

  private steal(at: number, prev: number, eventAt: number): void {
    this.stats.steals++;
    this.steals.push({ start: at });
    if (this.steals.length > 20) this.steals.shift();
    this.opts.log?.(`focus-guard: Chrome ${this.opts.chromePid} took the foreground ${at - eventAt} ms after a page dialog, a new window or tab, a launch or a restore; giving it back to ${prev}`);
    void this.activate(prev).then(
      () => void this.stats.restored++,
      (e: Error) => this.opts.log?.(`focus-guard: restore failed: ${e.message}`),
    );
  }
}

// Exits when the daemon goes away (re-parented), so a killed daemon leaves no poller behind.
const POLL_SCRIPT = `ObjC.import('AppKit'); ObjC.import('unistd');
var ws = $.NSWorkspace.sharedWorkspace; var prev = -1; var parent = $.getppid();
while ($.getppid() === parent) {
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  var a = ws.frontmostApplication; var p = a ? a.processIdentifier : 0;
  if (p !== prev) { prev = p; console.log(String(p)); }
}`;

/** Frontmost-app poller: one `osascript -l JavaScript` process (its `console.log` goes to stderr). */
export class JxaFrontmost implements FrontmostSource {
  private child: ChildProcess | undefined;
  private stopped = false;

  start(listener: (pid: number, at: number) => void): void {
    if (this.child || this.stopped) return;
    const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", POLL_SCRIPT], { stdio: ["ignore", "ignore", "pipe"] });
    this.child = child;
    let buf = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const pid = Number(line);
        if (Number.isInteger(pid)) listener(pid, Date.now());
      }
    });
    child.on("error", () => {});
    child.unref();
  }

  stop(): void {
    this.stopped = true;
    this.child?.kill();
    this.child = undefined;
  }
}

/** Activates an app by pid without Apple Events (works from a background process). */
export function jxaActivate(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(pid) || pid <= 0) return resolve();
    const script = `ObjC.import('AppKit'); var a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); if (a) a.activateWithOptions(0);`;
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { timeout: 3000 }, (err) => (err ? reject(err) : resolve()));
  });
}

/** The frontmost app's pid right now (macOS, one JXA call; 0 when unknown or elsewhere). */
export function frontmostPid(platform: NodeJS.Platform = process.platform): Promise<number> {
  if (platform !== "darwin") return Promise.resolve(0);
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", "ObjC.import('AppKit'); var a = $.NSWorkspace.sharedWorkspace.frontmostApplication; a ? a.processIdentifier : 0"], { timeout: 3000 }, (err, out) => {
      const n = Number(String(out ?? "").trim());
      resolve(err || !Number.isFinite(n) ? 0 : n);
    });
  });
}

/** `WWT_FOCUS_GUARD`: on by default on macOS; `off` disables. */
export function focusGuardEnabled(env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" && env.WWT_FOCUS_GUARD !== "off";
}
