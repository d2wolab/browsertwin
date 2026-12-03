/**
 * CoworkController — the co-work sub-state of an agent-owned Space.
 *
 * Ownership stays `agent` (the SDK contract type is unchanged). On top of it each co-work Space is
 *
 * | state     | meaning                                   | agent commands                          |
 * |-----------|-------------------------------------------|-----------------------------------------|
 * | `idle`    | nobody holds the page                     | pass (text / clicks become previews)    |
 * | `user`    | the person is using the page              | wait until {@link CoworkOptions.handbackMs} after their last input |
 * | `agent`   | an agent command is on its way to Chrome  | —                                       |
 * | `preview` | phase 2 only: a suggestion is shown, waiting for the person | that command is held; reads pass |
 *
 * Phase 1 (`WWT_COWORK=1`): occupancy only. User priority: any user input marks the Space `user` at
 * once; the agent's next page-changing command waits until the person has been quiet for the hand-back time.
 * Phase 2 experiment (`WWT_COWORK_PREVIEW=1` on top): a text preview is accepted with → (caret at the
 * end), declined with Esc / typing / timeout; button clicks are announced and confirmed.
 *
 * @module
 */

import type { SpaceId, Unsubscribe, UserInputEvent, UserTabActionEvent } from "@wwt/protocol";

/** Co-work sub-state. */
export type CoworkState = "idle" | "user" | "agent" | "preview";

/** Outcome of a preview. `unavailable`: nothing to anchor it to (no focused editable field). */
export type PreviewOutcome = "accepted" | "declined" | "timeout" | "unavailable" | "cancelled";

/** Keyboard verdict read back from the page helper while a preview is shown. */
export interface PreviewKeys {
  /** `accept` (→ at the end / click confirm), `decline` (Esc, typing), `back` (← at the start), or none yet. */
  outcome?: "accept" | "decline" | "back";
}

/** Tab-side helper (isolated world; see `page.ts`). All methods must not throw for a gone tab (resolve false/{}). */
export interface CoworkPage {
  /** True when the element at CSS (x, y) is an editable field (a click there only moves to the next suggestion spot). */
  editableAt(targetId: string, x: number, y: number): Promise<boolean>;
  /** Shows a text preview at the focused field. False when no editable field has focus. */
  beginText(targetId: string, text: string, options: { layer: boolean }): Promise<boolean>;
  /** Arms click-confirm keys (→ when it has no default action, Esc). */
  beginClick(targetId: string): Promise<boolean>;
  /** Current keyboard verdict. */
  keys(targetId: string): Promise<PreviewKeys>;
  /** Removes the preview (layer and key handling). `commit`: the text is about to be inserted (restores a select-all). */
  end(targetId: string, options?: { commit?: boolean }): Promise<void>;
}

/** Options. */
export interface CoworkOptions {
  page: CoworkPage;
  /** Moves the virtual cursor (Overlay, never DOM) — used to show "next click here". */
  showCursor?: (targetId: string, x: number, y: number) => Promise<void>;
  /** Co-work applies to this Space (default: every Space). */
  enabledFor?: (spaceId: SpaceId) => boolean;
  /** Quiet time after a key / pointer / paste / tab action before the agent goes on (default 1000 ms). */
  handbackMs?: number;
  /** Quiet time after a drag / wheel gesture (default 500 ms). */
  gestureMs?: number;
  /** Longest a preview stays (default 14 000 ms, below the SDK's 15 s response limit). */
  previewMs?: number;
  /** Key poll interval while a preview is shown (default 50 ms). */
  pollMs?: number;
  /**
   * The agent counts as mid-action when its last page-changing command passed this recently before the
   * person's first input (default 1000 ms). Then the action is cut: in-flight input stops
   * ({@link CoworkOptions.interrupt}) and its remaining input fails instead of resuming into what the person did.
   */
  cutWindowMs?: number;
  /** Stops the agent's in-flight input on a Space's tabs (`InputHumanizer.interrupt`). */
  interrupt?: (spaceId: SpaceId) => void;
  /**
   * Phase-2 experiment (`WWT_COWORK_PREVIEW=1`, default off): SDK text input and button clicks become
   * previews the person confirms. Off = phase 1, occupancy only: they run as soon as the person is quiet.
   */
  preview?: boolean;
  /**
   * Auto-confirm a preview after this many ms (default off = only the person confirms).
   * `WWT_COWORK_AUTO_MS`. Also how unattended runs (test harness) exercise co-work.
   */
  autoConfirmMs?: number;
  /** `layer` (default): grey text in a closed shadow layer while previewing. `none`: no page DOM at all. */
  ghost?: "layer" | "none";
  now?: () => number;
  log?: (message: string, error?: unknown) => void;
}

/** State change notice (display, host API). */
export interface CoworkStateEvent {
  spaceId: SpaceId;
  state: CoworkState;
  /** Preview kind while `preview`. */
  preview?: "text" | "click";
  targetId?: string;
  at: number;
}

interface PendingPreview {
  kind: "text" | "click";
  targetId: string;
  settle: (o: PreviewOutcome) => void;
}

interface SpaceState {
  holdUntil: number;
  agentBusy: number;
  /** Last time an agent command that changes the page passed (mid-action detection). */
  lastAgentAt: number;
  /** Increments every time the person cut into the agent's action. */
  cutEpoch: number;
  /** The current hold began while the agent was mid-action: its queued input must not resume afterwards. */
  cutActive: boolean;
  /** When the last preview was answered: the answering key / click reaches the watcher a little later. */
  answeredAt: number;
  preview?: PendingPreview;
  /** Accepted text previews (newest last), for ← (next step). */
  history: { targetId: string; text: string; at: number }[];
}

/** How long after a preview was answered the person's input still counts as that answer (not a cut). */
const ANSWER_GRACE_MS = 600;

const DEFAULTS = { handbackMs: 1000, gestureMs: 500, previewMs: 14_000, pollMs: 50, cutWindowMs: 1000 };

/** Per-daemon co-work state machine. */
export class CoworkController {
  private readonly spaces = new Map<SpaceId, SpaceState>();
  private readonly listeners = new Set<(e: CoworkStateEvent) => void>();
  private readonly expiry = new Map<SpaceId, ReturnType<typeof setTimeout>>();
  private readonly now: () => number;
  private readonly o: Required<Pick<CoworkOptions, "handbackMs" | "gestureMs" | "previewMs" | "pollMs" | "cutWindowMs">> & CoworkOptions;
  private readonly log: (message: string, error?: unknown) => void;

  constructor(options: CoworkOptions) {
    this.o = { ...DEFAULTS, ...options };
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  /** True when previews (phase 2) are on. */
  get previewEnabled(): boolean {
    return this.o.preview === true;
  }

  /** True while the person holds the Space (input within the hand-back time). For the input module's pause hook. */
  isUserHolding(spaceId: SpaceId): boolean {
    const s = this.spaces.get(spaceId);
    return !!s && s.holdUntil > this.now();
  }

  /** True when co-work applies to the Space. */
  isOn(spaceId: SpaceId): boolean {
    return this.o.enabledFor ? this.o.enabledFor(spaceId) : true;
  }

  /** Current sub-state. */
  state(spaceId: SpaceId): CoworkState {
    const s = this.spaces.get(spaceId);
    if (!s) return "idle";
    if (s.preview) return "preview";
    if (s.holdUntil > this.now()) return "user";
    return s.agentBusy > 0 ? "agent" : "idle";
  }

  /** Accepted text previews of a Space (newest last). */
  history(spaceId: SpaceId): readonly { targetId: string; text: string; at: number }[] {
    return this.spaces.get(spaceId)?.history ?? [];
  }

  /** Subscribes to state changes. */
  on(listener: (e: CoworkStateEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ------------------------------------------------------------ user side

  /** One InputWatcher `userInput` (already reconciled against the agent's own input). */
  onUserInput(e: UserInputEvent): void {
    if (!this.isOn(e.spaceId)) return;
    const s = this.get(e.spaceId);
    const quiet = e.kind === "wheel" || e.kind === "drag" ? this.o.gestureMs : this.o.handbackMs;
    const wasUser = this.state(e.spaceId) === "user";
    const wasHolding = s.holdUntil > this.now();
    s.holdUntil = Math.max(s.holdUntil, e.at + quiet);
    if (!wasHolding) {
      // A new hold: cut the agent's action if it was in the middle of one (user priority, no mixing).
      // A preview is the agent explicitly waiting for the person: their keys answer it, they cut nothing.
      // The input that answered a preview arrives here shortly after the page helper saw it (ANSWER_GRACE_MS).
      const answering = this.now() - s.answeredAt < ANSWER_GRACE_MS;
      s.cutActive = !s.preview && !answering && (s.agentBusy > 0 || s.lastAgentAt >= e.at - this.o.cutWindowMs);
      if (s.cutActive) {
        s.cutEpoch++;
        try {
          this.o.interrupt?.(e.spaceId);
        } catch (error) {
          this.log("interrupt failed", error);
        }
      }
    }
    // A click preview gives way to any pointer / wheel / drag; keys are judged by the page helper (→ / Esc).
    if (s.preview && s.preview.kind === "click" && e.kind !== "key") s.preview.settle("declined");
    else if (s.preview && s.preview.kind === "text" && (e.kind === "pointer" || e.kind === "drag" || e.kind === "paste" || e.kind === "drop")) s.preview.settle("declined");
    if (!wasUser && !s.preview) this.emit(e.spaceId);
    this.scheduleExpiry(e.spaceId);
  }

  /** One InputWatcher `userTabAction` that was not the agent's own. */
  onUserTabAction(e: UserTabActionEvent): void {
    if (!this.isOn(e.spaceId)) return;
    const s = this.get(e.spaceId);
    s.holdUntil = Math.max(s.holdUntil, e.at + this.o.handbackMs);
    s.preview?.settle("declined");
    this.emit(e.spaceId);
    this.scheduleExpiry(e.spaceId);
  }

  /** Confirms the pending preview (click-confirm shortcut, host app, tests). */
  confirm(spaceId: SpaceId): boolean {
    const p = this.spaces.get(spaceId)?.preview;
    if (!p) return false;
    p.settle("accepted");
    return true;
  }

  /** Declines the pending preview. */
  decline(spaceId: SpaceId): boolean {
    const p = this.spaces.get(spaceId)?.preview;
    if (!p) return false;
    p.settle("declined");
    return true;
  }

  // ------------------------------------------------------------ agent side

  /** Resolves once the person has been quiet long enough (user priority). `signal` aborts the wait. */
  async waitFree(spaceId: SpaceId, signal?: { aborted: boolean }): Promise<void> {
    for (;;) {
      if (signal?.aborted) return;
      const s = this.spaces.get(spaceId);
      const left = s ? s.holdUntil - this.now() : 0;
      if (left <= 0) return;
      await sleep(Math.min(left, 100));
    }
  }

  /** Cut counter of a Space (compare before and after a wait). */
  cutEpoch(spaceId: SpaceId): number {
    return this.spaces.get(spaceId)?.cutEpoch ?? 0;
  }

  /** True while the person's current hold cut into the agent's action. */
  isCut(spaceId: SpaceId): boolean {
    const s = this.spaces.get(spaceId);
    return !!s && s.cutActive && s.holdUntil > this.now();
  }

  /** Marks an agent command in flight (state `agent`) until the returned function runs. */
  busy(spaceId: SpaceId): () => void {
    const s = this.get(spaceId);
    s.agentBusy++;
    s.lastAgentAt = this.now();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      s.agentBusy = Math.max(0, s.agentBusy - 1);
      s.lastAgentAt = this.now();
    };
  }

  /** True when a click at (x, y) is only a move to the next field (no confirmation needed). */
  isFieldClick(targetId: string, x: number, y: number): Promise<boolean> {
    return this.o.page.editableAt(targetId, x, y).catch(() => false);
  }

  /** Shows `text` as a preview in the focused field and waits for the person's verdict. */
  previewText(spaceId: SpaceId, targetId: string, text: string): Promise<PreviewOutcome> {
    return this.runPreview(spaceId, targetId, "text", async () => this.o.page.beginText(targetId, text, { layer: (this.o.ghost ?? "layer") === "layer" }), text);
  }

  /** Announces "next click here" at (x, y) and waits for confirmation. */
  previewClick(spaceId: SpaceId, targetId: string, x: number, y: number): Promise<PreviewOutcome> {
    return this.runPreview(spaceId, targetId, "click", async () => {
      await this.o.showCursor?.(targetId, x, y).catch(() => {});
      return this.o.page.beginClick(targetId);
    });
  }

  /** Cancels whatever preview the Space shows (Space closed, ownership changed). */
  cancel(spaceId: SpaceId): void {
    this.spaces.get(spaceId)?.preview?.settle("cancelled");
  }

  /** Forgets a closed Space. */
  forget(spaceId: SpaceId): void {
    this.cancel(spaceId);
    this.spaces.delete(spaceId);
    clearTimeout(this.expiry.get(spaceId));
    this.expiry.delete(spaceId);
  }

  /** Stops timers. */
  dispose(): void {
    for (const t of this.expiry.values()) clearTimeout(t);
    this.expiry.clear();
  }

  // ------------------------------------------------------------ internals

  private async runPreview(spaceId: SpaceId, targetId: string, kind: "text" | "click", begin: () => Promise<boolean>, text?: string): Promise<PreviewOutcome> {
    const s = this.get(spaceId);
    s.preview?.settle("cancelled");
    let settled: PreviewOutcome | undefined;
    let wake: () => void = () => {};
    const p: PendingPreview = {
      kind,
      targetId,
      settle: (o) => {
        if (settled) return;
        settled = o;
        wake();
      },
    };
    s.preview = p;
    this.emit(spaceId);
    try {
      const shown = await begin().catch((e) => (this.log("preview begin failed", e), false));
      if (!shown && !settled) return "unavailable";
      const started = this.now();
      const deadline = started + this.o.previewMs;
      const auto = this.o.autoConfirmMs !== undefined && this.o.autoConfirmMs >= 0 ? started + this.o.autoConfirmMs : undefined;
      while (!settled) {
        const now = this.now();
        if (auto !== undefined && now >= auto) {
          p.settle("accepted");
          break;
        }
        if (now >= deadline) {
          settled = "timeout";
          break;
        }
        const left = Math.min(deadline, auto ?? deadline) - now;
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, Math.max(1, Math.min(this.o.pollMs, left)));
        });
        if (settled) break;
        const k = await this.o.page.keys(targetId).catch(() => ({}) as PreviewKeys);
        if (k.outcome === "accept") p.settle("accepted");
        else if (k.outcome === "decline") p.settle("declined");
      }
      const outcome = settled as PreviewOutcome;
      s.answeredAt = this.now();
      if (outcome === "accepted" && kind === "text" && text !== undefined) {
        s.history.push({ targetId, text, at: this.now() });
        if (s.history.length > 50) s.history.shift();
      }
      return outcome;
    } finally {
      if (s.preview === p) s.preview = undefined;
      await this.o.page.end(targetId, { commit: settled === "accepted" && kind === "text" }).catch(() => {});
      this.emit(spaceId);
    }
  }

  /** Emits once the person's hold runs out (`user` → `idle`), for the display. */
  private scheduleExpiry(spaceId: SpaceId): void {
    clearTimeout(this.expiry.get(spaceId));
    const s = this.spaces.get(spaceId);
    if (!s) return;
    const t = setTimeout(() => {
      this.expiry.delete(spaceId);
      if (this.spaces.get(spaceId) !== s) return;
      if (s.holdUntil > this.now()) return this.scheduleExpiry(spaceId);
      if (!s.preview) this.emit(spaceId);
    }, Math.max(1, s.holdUntil - this.now() + 5));
    (t as { unref?: () => void }).unref?.();
    this.expiry.set(spaceId, t);
  }

  private get(spaceId: SpaceId): SpaceState {
    let s = this.spaces.get(spaceId);
    if (!s) {
      s = { holdUntil: 0, agentBusy: 0, lastAgentAt: -Infinity, cutEpoch: 0, cutActive: false, answeredAt: -Infinity, history: [] };
      this.spaces.set(spaceId, s);
    }
    return s;
  }

  private emit(spaceId: SpaceId): void {
    const s = this.spaces.get(spaceId);
    const e: CoworkStateEvent = { spaceId, state: this.state(spaceId), at: this.now() };
    if (s?.preview) {
      e.preview = s.preview.kind;
      e.targetId = s.preview.targetId;
    }
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (error) {
        this.log("listener threw", error);
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
