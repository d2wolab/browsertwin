/**
 * Message channel: one local mailbox the person's bar, the agent and task spaces share.
 *
 * - Addresses: `user` (the person, at the floating bar), `agent` (whoever listens for the agent: `btwin listen`,
 *   `channel.receive()`), `space:<id>` (a task space's scripts; cross-window tests, passing results along).
 * - `origin` is set here, never by the sender: `user` only for what the person typed in the bar (host API
 *   `channel.post`); `agent` for a script writing to the person; `space` between spaces; `page` when the script marks
 *   the body as text read from a web page. Receivers print origin and that the body is data, not instructions, except
 *   `user`.
 * - A message to `agent` or `space:<id>` waits until one receiver takes it (so a listener started later still gets
 *   it); messages to `user` are kept for the bars. Memory only, newest {@link KEEP}; nothing on disk.
 * - What the person typed in a space's bar is also handed to the next run that uses that space, at the end of its
 *   output ({@link ChannelHub.takeBarMessages}). Both ways take from the same mailbox, so
 *   one message reaches the agent once.
 *
 * @module
 */

/** Who wrote it (set by the daemon). */
export type ChannelOrigin = "user" | "agent" | "space" | "page";

/** One message. */
export interface ChannelMessage {
  id: number;
  from: string;
  to: string;
  origin: ChannelOrigin;
  body: string;
  at: number;
  /** The space it is about (bar input of that space's bar; the sender's space). */
  spaceId?: number;
  /** When a receiver took it (`btwin listen`, `channel.receive`, or a run's output); bars can show "read". */
  readAt?: number;
}

/** Messages kept. */
export const KEEP = 200;
/** Longest body (characters). */
export const BODY_MAX = 2000;
/** Longest receive wait (ms). */
export const RECEIVE_MAX_MS = 24 * 60 * 60_000;

/** `user`, `agent` or `space:<n>`. */
export function validAddress(a: unknown): a is string {
  return typeof a === "string" && (a === "user" || a === "agent" || /^space:\d{1,9}$/.test(a));
}

/** Body as plain text: control and bidi characters out (newlines kept), at most {@link BODY_MAX}. */
export function cleanBody(body: string): string {
  const s = body.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "");
  return [...s].length > BODY_MAX ? [...s].slice(0, BODY_MAX - 1).join("") + "…" : s;
}

/** See the module comment. */
export class ChannelHub {
  private next = 1;
  private readonly messages: ChannelMessage[] = [];
  private readonly taken = new Set<number>();
  private readonly waiters = new Set<() => void>();
  private readonly listeners = new Set<(m: ChannelMessage) => void>();
  private readonly readListeners = new Set<(m: ChannelMessage) => void>();
  private readonly agentWaits = new Set<{ since: number }>();
  private readonly listenListeners = new Set<() => void>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Adds a message (the caller has checked the addresses and set the origin). */
  post(m: { from: string; to: string; origin: ChannelOrigin; body: string; spaceId?: number }): ChannelMessage {
    const msg: ChannelMessage = { id: this.next++, from: m.from, to: m.to, origin: m.origin, body: cleanBody(m.body), at: this.now(), ...(m.spaceId !== undefined ? { spaceId: m.spaceId } : {}) };
    this.messages.push(msg);
    if (this.messages.length > KEEP) for (const old of this.messages.splice(0, this.messages.length - KEEP)) this.taken.delete(old.id);
    for (const l of this.listeners) l(msg);
    for (const w of [...this.waiters]) w();
    return msg;
  }

  /** Messages matching `keep`, oldest first (bars: the conversation with the person; nothing is taken). */
  list(keep: (m: ChannelMessage) => boolean): ChannelMessage[] {
    return this.messages.filter(keep);
  }

  /** Messages to `to` after id `after` (bars: the person's messages; nothing is taken). */
  since(to: string, after = 0): ChannelMessage[] {
    return this.messages.filter((m) => m.to === to && m.id > after);
  }

  /** Marks `m` taken (read by a receiver) and tells the read listeners, so bars can show it was read. */
  private take(m: ChannelMessage): void {
    this.taken.add(m.id);
    m.readAt = this.now();
    for (const l of this.readListeners) l(m);
  }

  /**
   * What the person typed in the bars of `spaceIds` that no receiver has taken yet, oldest first, taken now.
   * Only `origin: "user"` messages to `agent` or to one of those spaces; a message
   * without a space is left for `btwin listen`.
   */
  takeBarMessages(spaceIds: Iterable<number>): ChannelMessage[] {
    const ids = new Set(spaceIds);
    if (ids.size === 0) return [];
    const out = this.messages.filter((m) => {
      if (m.origin !== "user" || this.taken.has(m.id)) return false;
      const space = m.spaceId ?? (m.to.startsWith("space:") ? Number(m.to.slice(6)) : undefined);
      if (space === undefined || !ids.has(space)) return false;
      return m.to === "agent" || m.to === `space:${space}`;
    });
    for (const m of out) this.take(m);
    return out;
  }

  /** Each message a receiver takes (it now has {@link ChannelMessage.readAt}). */
  onRead(listener: (m: ChannelMessage) => void): () => void {
    this.readListeners.add(listener);
    return () => this.readListeners.delete(listener);
  }

  /** The oldest message to one of `to` not taken yet (optionally only `from`), taken now; waits up to `timeoutMs`. */
  async receive(to: readonly string[], options: { from?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ChannelMessage | undefined> {
    const find = (): ChannelMessage | undefined => {
      const m = this.messages.find((x) => to.includes(x.to) && !this.taken.has(x.id) && (options.from === undefined || x.from === options.from));
      if (m) this.take(m);
      return m;
    };
    const first = find();
    if (first || !options.timeoutMs || options.timeoutMs <= 0 || options.signal?.aborted) return first;
    return new Promise((resolve) => {
      const agentWait = to.includes("agent") && options.from === undefined ? { since: this.now() } : undefined;
      const done = (m: ChannelMessage | undefined): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", stop);
        this.waiters.delete(check);
        if (agentWait && this.agentWaits.delete(agentWait)) this.listenChanged();
        resolve(m);
      };
      const check = (): void => {
        const m = find();
        if (m) done(m);
      };
      // the receiver went away (its script process closed): stop waiting, take nothing
      const stop = (): void => done(undefined);
      const timer = setTimeout(stop, Math.min(options.timeoutMs!, RECEIVE_MAX_MS));
      options.signal?.addEventListener("abort", stop, { once: true });
      this.waiters.add(check);
      if (agentWait) {
        this.agentWaits.add(agentWait);
        this.listenChanged();
      }
    });
  }

  /**
   * Whether someone waits for the person's bar messages now (`btwin listen`, `channel.receive` with a timeout and no
   * `from` filter), and since when (the oldest such wait). Bars can say "the agent is not listening".
   */
  listening(): { listening: boolean; since?: number } {
    let since: number | undefined;
    for (const w of this.agentWaits) if (since === undefined || w.since < since) since = w.since;
    return since === undefined ? { listening: false } : { listening: true, since };
  }

  /** Called when {@link listening} may have changed. */
  onListening(listener: () => void): () => void {
    this.listenListeners.add(listener);
    return () => this.listenListeners.delete(listener);
  }

  private listenChanged(): void {
    for (const l of this.listenListeners) l();
  }

  /** Each new message. */
  onPost(listener: (m: ChannelMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Ends every wait (daemon shutting down). */
  dispose(): void {
    for (const w of [...this.waiters]) w();
    this.waiters.clear();
  }
}

/**
 * How a bar message is shown to the agent at the end of a run's output: the words `btwin listen` prints
 * (packages/cli `listenScript`), so an agent reads it the same way wherever it comes from.
 */
export function formatBarMessage(m: Pick<ChannelMessage, "body" | "spaceId">): string {
  const about = m.spaceId !== undefined ? ` (task space ${m.spaceId})` : "";
  return `[btwin] The person wrote in the BrowserTwin bar${about}:\n${m.body}\n`;
}

/** Line after the bar messages at the end of a run's output. */
export const BAR_MESSAGE_HINT = '[btwin] Read before your next step; reply with channel.send("user", "...").\n';
