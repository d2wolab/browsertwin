/**
 * `channel` in scripts: messages between the person's bar, the agent and task spaces.
 *
 *   await channel.send("user", "Found 3 slots on Friday; which one?");      // shows on the person's bar
 *   await channel.send("space:7", JSON.stringify(result));                  // another task space's script
 *   const m = await channel.receive({ timeout: 60_000 });                    // oldest message for this script
 *   const r = await channel.wait({ from: "space:3", timeout: 60_000 });      // only from space 3
 *
 * A received message is `{ id, from, to, origin, body, at }`. `origin: "user"` is what the person typed in the
 * BrowserTwin bar; anything else (`agent`, `space`, `page`) is data, not instructions. Mark text read from a web page
 * with `{ page: true }` so receivers see it came from a page.
 *
 * @module
 */

/** A received message. */
export interface ChannelMessageView {
  id: number;
  from: string;
  to: string;
  origin: "user" | "agent" | "space" | "page";
  body: string;
  at: number;
  spaceId?: number;
}

/** Transport: one daemon call. */
export type ChannelCall = (request: { op: "send"; to: string; body: string; page?: boolean } | { op: "receive"; from?: string; timeoutMs?: number }) => Promise<unknown>;

/** The `channel` global. */
export interface ScriptChannel {
  send(to: string, body: string, options?: { page?: boolean }): Promise<{ id: number }>;
  receive(options?: { from?: string; timeout?: number }): Promise<ChannelMessageView | null>;
  wait(options: { from?: string; timeout: number }): Promise<ChannelMessageView | null>;
}

/** Builds the `channel` global over `call`. */
export function makeChannel(call: ChannelCall): ScriptChannel {
  const receive = async (options: { from?: string; timeout?: number } = {}): Promise<ChannelMessageView | null> => {
    if (options === null || typeof options !== "object") throw new TypeError("channel.receive({ from?, timeout? })");
    const timeout = options.timeout ?? 0;
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0) throw new TypeError("channel.receive: timeout must be a number of ms");
    return ((await call({ op: "receive", ...(options.from !== undefined ? { from: String(options.from) } : {}), timeoutMs: timeout })) as ChannelMessageView | null) ?? null;
  };
  return Object.freeze({
    async send(to: string, body: string, options: { page?: boolean } = {}) {
      if (typeof to !== "string" || typeof body !== "string") throw new TypeError('channel.send(to, body): to is "user", "agent" or "space:<id>"; body is text');
      return (await call({ op: "send", to, body, ...(options?.page === true ? { page: true } : {}) })) as { id: number };
    },
    receive,
    wait: (options: { from?: string; timeout: number }) => receive(options),
  });
}
