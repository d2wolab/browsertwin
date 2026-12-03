/**
 * Engine side: what a bar (or an app that embeds the engine and draws its own) needs for three optional
 * features, and the answers it may give. Engine only: no window is assumed; every feature is off by default
 * ({@link BarFeatures}); off = `bar.poll` answers exactly as before.
 *
 * - **Ghost approval** (`confirm`): the trust guard's site-rule question ("click 'Pay' on a confirm site?") goes to
 *   the bar instead of the extension's confirm window while a bar app is there. The engine never approves by itself:
 *   only `bar.confirm` with the open question's id, between its `readyAt` and `expiresAt`. No answer by `expiresAt` =
 *   cancelled by the engine, with or without a bar. Without a bar app, or with the feature off, the extension's window
 *   asks as before. While it waits, the page layer draws a 2 px orange ring around that one control.
 * - **Popups line** (`popups`): layers that disappeared from the page between the reads before and after the agent's
 *   actions: the agent closed them. Read with the `layers` page probe, the same read as `page.layers()`, so
 *   the bar's count and the agent's list agree. The engine itself never closes any.
 *   The person can turn the line off per site (`bar.popupsOff`), kept in the data root.
 * - **Waiting** (`waiting`): another window of the space waits for the person (hand-off, sign-in, a question there).
 *
 * The values shown with a question (an amount, the last 4 card digits) are words the page shows near the control,
 * read in the daemon's isolated world. Field values are never read (a card number field is never looked at).
 * @module
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { CONFIRM_EXPIRE_MS, CONFIRM_READY_MS, SIGN_IN_URL, type BarConfirm, type BarFeatures, type BarPopups, type BarWaiting, type SpaceId } from "@wwt/protocol";
import type { ConfirmAnswer, ConfirmRequest, Confirmer } from "../guard/guard.js";

/** Popups closed on a site within this long are one line (ms). */
export const POPUPS_MERGE_MS = 10_000;
/** A popups line stays in `bar.poll` this long (ms). */
export const POPUPS_KEEP_MS = 30_000;

/** What the page shows near the control (isolated-world read; see {@link CONFIRM_FACTS_EXPR}). */
export interface ConfirmFacts {
  site?: string;
  rect?: { x: number; y: number; width: number; height: number };
  values?: BarConfirm["values"];
}

/**
 * Isolated-world read at a point: the control there (its box for the ring), the site's own name (`og:site_name`,
 * `application-name`), and from the visible text of the control's form or section: an amount ("₩" / "원" / "$" / "€") and the
 * last 4 card digits as the page writes them ("끝 1234", "****1234", "ending in 1234"). Only rendered text; never a field's
 * value. Read only.
 */
export const CONFIRM_FACTS_EXPR = (x: number, y: number): string => `(() => {
  const ws = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  let e = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
  const out = {};
  const meta = document.querySelector('meta[property="og:site_name"], meta[name="application-name"]');
  if (meta && ws(meta.getAttribute("content"))) out.site = ws(meta.getAttribute("content")).slice(0, 40);
  if (!e) return out;
  const ctl = e.closest('button, a, [role="button"], input[type="submit"], input[type="button"], [role="link"]') || e;
  const r = ctl.getBoundingClientRect();
  if (r.width > 0 && r.height > 0) out.rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  const box = ctl.closest("form, [role=dialog], dialog, section, article, main") || document.body;
  const text = ws(box ? box.innerText : "").slice(0, 4000);
  const values = [];
  const amount = text.match(/(?:₩|\\$|€|£|¥)\\s?\\d[\\d,]*(?:\\.\\d+)?|\\d[\\d,]*(?:\\.\\d+)?\\s?(?:원|KRW|USD|EUR)/);
  if (amount) values.push({ kind: "amount", text: amount[0].slice(0, 30) });
  const card = text.match(/(?:끝\\s?자리\\s?|끝\\s?|ending in\\s?|[*•·xX]{2,}[\\s-]?)(\\d{4})(?!\\d)/i);
  if (card) values.push({ kind: "card", text: card[1] });
  if (values.length) out.values = values;
  return out;
})()`;

/** Options of {@link BarAsks}. */
export interface BarAsksOptions {
  features: BarFeatures;
  /** A bar app polls now (`BarFeed.present`). */
  present(): boolean;
  /** The space of a tab, and its window. */
  tab(targetId: string): { spaceId: SpaceId; windowId?: number; url?: string } | undefined;
  /** Reads {@link CONFIRM_FACTS_EXPR} in the tab (bounded by the caller). */
  facts?(targetId: string, x: number, y: number): Promise<ConfirmFacts | undefined>;
  /** Draws (rect) or removes (undefined) the page layer's ring in a tab. */
  ring?(targetId: string, rect: ConfirmFacts["rect"] | undefined): Promise<void>;
  /** Where the per-site "popups line off" list is kept (data root). */
  offFile?: string;
  now?: () => number;
  log?(message: string): void;
}

interface Open {
  spaceId: SpaceId;
  targetId?: string;
  confirm: BarConfirm;
  resolve(a: ConfirmAnswer): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Error with a host API code (mapped by the service). */
export class BarAskError extends Error {
  constructor(
    message: string,
    readonly kind: "not-found" | "invalid" | "not-available",
  ) {
    super(message);
  }
}

const bounded = <T>(p: Promise<T>, ms: number): Promise<T | undefined> => {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => (t = setTimeout(() => r(undefined), ms)))]).finally(() => clearTimeout(t));
};

const hostOf = (url: string | undefined): string => {
  try {
    return url ? new URL(url).host : "";
  } catch {
    return "";
  }
};

/** See the module comment. */
export class BarAsks {
  private readonly open = new Map<SpaceId, Open>();
  private readonly popups = new Map<SpaceId, BarPopups>();
  private readonly lastLayers = new Map<string, Map<string, string>>();
  private readonly off = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private seq = 0;
  private readonly now: () => number;

  constructor(private readonly o: BarAsksOptions) {
    this.now = o.now ?? Date.now;
    if (o.offFile) {
      try {
        const j = JSON.parse(readFileSync(o.offFile, "utf8")) as { sites?: unknown };
        if (Array.isArray(j.sites)) for (const s of j.sites) if (typeof s === "string" && s.length <= 200) this.off.add(s);
      } catch {
        // no list yet
      }
    }
  }

  /** The features in force. */
  get features(): Readonly<BarFeatures> {
    return this.o.features;
  }

  /** Called whenever what `bar.poll` shows changed (the feed bumps). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // the listener's trouble is its own
      }
    }
  }

  /**
   * The guard's confirmer: asks on the bar when the feature is on and a bar app is there, else `fallback` (the
   * extension's window) as before. Without either: undefined (the guard then denies confirm sites, as before).
   */
  confirmer(fallback: Confirmer | undefined): Confirmer | undefined {
    if (!this.o.features.confirm) return fallback;
    return {
      ask: (request, timeoutMs) => {
        const tab = request.targetId ? this.o.tab(request.targetId) : undefined;
        if (!tab || !this.o.present() || this.open.has(tab.spaceId)) {
          return fallback ? fallback.ask(request, timeoutMs) : Promise.resolve<ConfirmAnswer>("deny");
        }
        return this.askOnBar(request, tab, timeoutMs);
      },
    };
  }

  private async askOnBar(request: ConfirmRequest, tab: { spaceId: SpaceId; windowId?: number; url?: string }, timeoutMs: number): Promise<ConfirmAnswer> {
    const facts = request.targetId && request.point && this.o.facts ? await bounded(this.o.facts(request.targetId, request.point.x, request.point.y), 300) : undefined;
    const askedAt = this.now();
    const action: BarConfirm["action"] = request.action === "click" ? "click" : /submit|^press (Enter|Space)$/i.test(request.action) ? "submit" : /select/i.test(request.action) ? "select" : "other";
    const role = request.targetRole === "button" || request.targetRole === "link" ? request.targetRole : request.targetRole === "textbox" || request.targetRole === "combobox" ? "field" : undefined;
    const confirm: BarConfirm = {
      id: `g${++this.seq}-${askedAt.toString(36)}`,
      action,
      target: { name: (request.targetName ?? request.target).slice(0, 80), ...(role ? { role } : {}) },
      site: facts?.site || request.site || hostOf(tab.url),
      ...(facts?.values?.length ? { values: facts.values.slice(0, 3) } : {}),
      irreversible: true,
      askedAt,
      readyAt: askedAt + CONFIRM_READY_MS,
      expiresAt: askedAt + Math.min(CONFIRM_EXPIRE_MS, Math.max(1000, timeoutMs)),
      ...(tab.windowId !== undefined ? { windowId: tab.windowId } : request.windowId !== undefined ? { windowId: request.windowId } : {}),
    };
    if (request.targetId && facts?.rect) void this.o.ring?.(request.targetId, facts.rect).catch(() => undefined);
    const answer = await new Promise<ConfirmAnswer>((resolve) => {
      const timer = setTimeout(() => this.finish(tab.spaceId, confirm.id, "timeout"), confirm.expiresAt - askedAt);
      (timer as { unref?: () => void }).unref?.();
      this.open.set(tab.spaceId, { spaceId: tab.spaceId, ...(request.targetId ? { targetId: request.targetId } : {}), confirm, resolve, timer });
      this.changed();
    });
    return answer;
  }

  private finish(spaceId: SpaceId, id: string, answer: ConfirmAnswer): boolean {
    const o = this.open.get(spaceId);
    if (!o || o.confirm.id !== id) return false;
    this.open.delete(spaceId);
    clearTimeout(o.timer);
    if (o.targetId) void this.o.ring?.(o.targetId, undefined).catch(() => undefined);
    o.resolve(answer);
    this.changed();
    return true;
  }

  /** The open question of a space (`bar.poll` `confirm`). */
  confirmOf(spaceId: SpaceId): BarConfirm | undefined {
    return this.o.features.confirm ? this.open.get(spaceId)?.confirm : undefined;
  }

  /**
   * `bar.confirm`: the person's answer. `approve` only for the open question's id and between its readyAt and
   * expiresAt; `cancel` for the open question at any time. Throws {@link BarAskError} otherwise.
   */
  answer(spaceId: SpaceId, id: string, answer: "approve" | "cancel"): "approve" | "cancel" {
    if (!this.o.features.confirm) throw new BarAskError("ghost approval is off in this engine", "not-available");
    const o = this.open.get(spaceId);
    if (!o || o.confirm.id !== id) throw new BarAskError("no open question with this id in this space", "not-found");
    const now = this.now();
    if (answer === "approve") {
      if (now < o.confirm.readyAt) throw new BarAskError("too early: the question can be approved from readyAt", "invalid");
      if (now >= o.confirm.expiresAt) {
        this.finish(spaceId, id, "timeout");
        throw new BarAskError("too late: the question expired and was cancelled", "invalid");
      }
      this.finish(spaceId, id, "approve");
      return "approve";
    }
    this.finish(spaceId, id, "deny");
    return "cancel";
  }

  /** Cancels the open question of a space (space closed, person took control). */
  cancel(spaceId: SpaceId): void {
    const o = this.open.get(spaceId);
    if (o) this.finish(spaceId, o.confirm.id, "deny");
  }

  /**
   * One read of what covers a tab (the `layers` page probe: the same read as `page.layers()`), taken with the
   * change report's `state` read before and after each action: layers that were there at the previous read and are
   * gone now were closed by the agent's action. Backdrops are not counted (they go with their dialog). Never closes
   * anything.
   */
  noteLayers(targetId: string, answer: unknown): void {
    if (!this.o.features.popups) return;
    const s = answer as { url?: unknown; layers?: Array<{ kind?: unknown; title?: unknown; tag?: unknown }> } | undefined;
    if (!s || typeof s.url !== "string" || !Array.isArray(s.layers)) return;
    const now = new Map<string, string>();
    for (const l of s.layers) {
      if (l.kind === "backdrop") continue;
      const title = String(l.title ?? "").trim();
      now.set(`${String(l.kind ?? "")}|${String(l.tag ?? "")}|${title}`, title);
    }
    const before = this.lastLayers.get(targetId);
    this.lastLayers.set(targetId, now);
    if (!before) return;
    const gone = [...before].filter(([k]) => !now.has(k));
    if (!gone.length) return;
    const tab = this.o.tab(targetId);
    const site = hostOf(s.url);
    if (!tab || !site || this.off.has(site)) return;
    const names = gone.map(([, t]) => t.slice(0, 24)).filter(Boolean);
    const t = this.now();
    const was = this.popups.get(tab.spaceId);
    const merge = was && was.site === site && t - was.at <= POPUPS_MERGE_MS;
    const next: BarPopups = { at: t, closed: (merge ? was.closed : 0) + gone.length, names: [...(merge ? was.names : []), ...names].slice(0, 3), site, off: false };
    this.popups.set(tab.spaceId, next);
    this.changed();
  }

  /** Whether the popups line needs the `layers` read after each `state` read (feature on). */
  wantsLayers(): boolean {
    return !!this.o.features.popups;
  }

  /** The popups line of a space (`bar.poll` `popups`), for {@link POPUPS_KEEP_MS}. */
  popupsOf(spaceId: SpaceId): BarPopups | undefined {
    if (!this.o.features.popups) return undefined;
    const p = this.popups.get(spaceId);
    if (!p) return undefined;
    if (this.now() - p.at > POPUPS_KEEP_MS || this.off.has(p.site)) {
      this.popups.delete(spaceId);
      return undefined;
    }
    return p;
  }

  /** `bar.popupsOff`: no popups line for this site (off) or again (on); kept in the data root. */
  popupsOff(site: string, off: boolean): { site: string; off: boolean } {
    if (!this.o.features.popups) throw new BarAskError("the popups line is off in this engine", "not-available");
    if (off) this.off.add(site);
    else this.off.delete(site);
    if (this.o.offFile) {
      try {
        mkdirSync(dirname(this.o.offFile), { recursive: true });
        writeFileSync(this.o.offFile, JSON.stringify({ sites: [...this.off].sort() }, null, 2));
      } catch (e) {
        this.o.log?.(`bar popups off: ${(e as Error).message}`);
      }
    }
    for (const [id, p] of this.popups) if (p.site === site && off) this.popups.delete(id);
    this.changed();
    return { site, off };
  }

  /** Sites with the popups line off. */
  offSites(): string[] {
    return [...this.off].sort();
  }

  /**
   * `bar.poll` `waiting`: when the space has more than one window and one of them waits for the person (its hand-off
   * tab, a sign-in, or the open question's tab). Off → undefined.
   */
  waitingOf(space: { id: SpaceId; ownership: string; activeTargetId?: string; handOff?: { message: string; url?: string } }, windows: Array<{ windowId: number; tabs: { targetId: string }[] }> | undefined): BarWaiting | undefined {
    if (!this.o.features.waiting || !windows || windows.length < 2) return undefined;
    const windowOf = (targetId: string | undefined) => (targetId ? windows.find((w) => w.tabs.some((t) => t.targetId === targetId))?.windowId : undefined);
    const q = this.open.get(space.id);
    if (q) {
      const w = windowOf(q.targetId) ?? q.confirm.windowId;
      if (w !== undefined) return { windowId: w, what: q.confirm.target.name.slice(0, 24), reason: "confirm" };
    }
    if (space.ownership === "agentDelegatedToUser" && space.handOff) {
      const w = windowOf(space.activeTargetId);
      if (w === undefined) return undefined;
      const signIn = !!space.handOff.url && SIGN_IN_URL.test(space.handOff.url);
      const what = (space.handOff.message || hostOf(space.handOff.url)).replace(/\s+/g, " ").trim().slice(0, 24);
      return { windowId: w, what, reason: signIn ? "signIn" : "handOff" };
    }
    return undefined;
  }

  /** Forgets a tab (closed). */
  forgetTab(targetId: string): void {
    this.lastLayers.delete(targetId);
  }

  /** Forgets a space (closed): its question is cancelled. */
  forgetSpace(spaceId: SpaceId): void {
    this.cancel(spaceId);
    this.popups.delete(spaceId);
  }
}

/** The features from the environment (`WWT_BAR_CONFIRM`, `WWT_BAR_POPUPS`, `WWT_BAR_WAITING` = 1); all off by default. */
export function barFeaturesFromEnv(env: Readonly<Record<string, string | undefined>>): BarFeatures {
  const on = (v: string | undefined) => v === "1" || v === "on" || v === "true";
  return { confirm: on(env.WWT_BAR_CONFIRM), popups: on(env.WWT_BAR_POPUPS), waiting: on(env.WWT_BAR_WAITING) };
}
