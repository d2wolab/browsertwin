/**
 * `run_actions`: an ordered list of page actions run as given in one script (one round trip).
 * Executes the list only: no reordering, no retries beyond what each SDK action already does;
 * stops at the first failure. Each step returns the engine's change report (`receipt.changes`
 * of the worker's action-diff layer). Same prologue as the read-only tools: nothing runs in a
 * space the user controls.
 * @module
 */

import { RESULT_MARK } from "./scripts.js";

/** Actions `run_actions` accepts. */
export const BATCH_ACTIONS = ["click", "fill", "press", "select", "check", "uncheck", "wait"] as const;
export type BatchAction = (typeof BATCH_ACTIONS)[number];

/** One step as given by the client (validated). */
export interface BatchStep {
  action: BatchAction;
  target?: string;
  value?: string | string[];
  key?: string;
  ms?: number;
}

/** Largest number of steps in one call. */
export const MAX_STEPS = 50;
/** Longest `wait` with `ms`. */
export const MAX_WAIT_MS = 30_000;

const str = (v: unknown, max = 2000): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/** Validates the `actions` argument; returns the steps or the first problem. */
export function parseSteps(input: unknown): BatchStep[] | string {
  if (!Array.isArray(input) || input.length === 0) return "actions must be a non-empty array";
  if (input.length > MAX_STEPS) return `actions holds at most ${MAX_STEPS} steps`;
  const steps: BatchStep[] = [];
  for (const [i, raw] of input.entries()) {
    const at = `actions[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return `${at} must be an object`;
    const s = raw as Record<string, unknown>;
    const allowed = new Set(["action", "target", "value", "key", "ms"]);
    const extra = Object.keys(s).find((k) => !allowed.has(k));
    if (extra) return `${at}: unknown field ${JSON.stringify(extra)}`;
    if (!(BATCH_ACTIONS as readonly string[]).includes(s.action as string)) return `${at}.action must be one of ${BATCH_ACTIONS.join(", ")}`;
    const action = s.action as BatchAction;
    if (s.target !== undefined && !str(s.target, 1000)) return `${at}.target must be a selector, text=… locator or @ref of 1 to 1000 characters`;
    const needsTarget = action !== "wait" && action !== "press";
    if (needsTarget && s.target === undefined) return `${at}: ${action} needs a target`;
    switch (action) {
      case "fill":
        if (typeof s.value !== "string" || s.value.length > 100_000) return `${at}: fill needs a string value`;
        break;
      case "select":
        if (!(str(s.value, 1000) || (Array.isArray(s.value) && s.value.length > 0 && s.value.length <= 100 && s.value.every((v) => str(v, 1000))))) return `${at}: select needs a value (option value or label, or a list of them)`;
        break;
      case "press":
        if (!str(s.key, 100)) return `${at}: press needs a key such as "Enter" or "Control+A"`;
        break;
      case "wait":
        if (s.target === undefined && s.ms === undefined) return `${at}: wait needs a target (wait until it is visible) or ms`;
        if (s.target !== undefined && s.ms !== undefined) return `${at}: wait takes a target or ms, not both`;
        if (s.ms !== undefined && !(Number.isInteger(s.ms) && (s.ms as number) >= 0 && (s.ms as number) <= MAX_WAIT_MS)) return `${at}.ms must be an integer from 0 to ${MAX_WAIT_MS}`;
        break;
      default:
        break;
    }
    if (action !== "fill" && action !== "select" && s.value !== undefined) return `${at}: ${action} takes no value`;
    if (action !== "press" && s.key !== undefined) return `${at}: only press takes a key`;
    if (action !== "wait" && s.ms !== undefined) return `${at}: only wait takes ms`;
    steps.push({ action, ...(s.target !== undefined ? { target: s.target as string } : {}), ...(s.value !== undefined ? { value: s.value as string | string[] } : {}), ...(s.key !== undefined ? { key: s.key as string } : {}), ...(s.ms !== undefined ? { ms: s.ms as number } : {}) });
  }
  return steps;
}

/**
 * The SDK script for `run_actions`. Values are embedded with `JSON.stringify` only.
 * Prints one `[wwt-mcp:result]` line: `{ page, steps: [{ ok, ms, error?, changes, later?, settled?, settleMs? }], stopped? }`
 * (`settled`: after a click / press followed by another action, `true` once the page was quiet or `"cap"`; `ms` includes it)
 * (`later`: what showed after that step had returned, seen at the next step's first look)
 * or `{ stop }` like the read-only tools.
 */
/** Longest settle wait between steps (ms). */
export const STEP_SETTLE_MS = 300;

export function actionsScript(spaceId: number, label: string | undefined, steps: BatchStep[], options: { settle?: boolean } = {}): string {
  return `
const MARK = ${JSON.stringify(RESULT_MARK)};
const SETTLE = ${JSON.stringify(options.settle !== false)};
const SETTLE_MS = ${JSON.stringify(STEP_SETTLE_MS)};
const SPACE_ID = ${JSON.stringify(spaceId)};
const LABEL = ${JSON.stringify(label ?? null)};
const STEPS = ${JSON.stringify(steps)};
const entry = (await listTaskSpaces()).find((s) => s.id === SPACE_ID);
if (!entry) {
  console.log(MARK + JSON.stringify({ stop: "no-space" }));
} else if (entry.ownership !== "agent") {
  console.log(MARK + JSON.stringify({ stop: "not-agent", ownership: entry.ownership }));
} else {
  const task = await taskSpace(SPACE_ID);
  const tabs = await task.tabs();
  const pick = LABEL ? tabs.find((t) => t.label === LABEL) : tabs.find((t) => t.active && t.label) ?? tabs.find((t) => t.label);
  if (!pick) {
    console.log(MARK + JSON.stringify({ stop: "no-page", labels: tabs.filter((t) => t.label).map((t) => t.label) }));
  } else {
    const page = task.page(pick.label);
    const out = [];
    let stopped;
    for (const [i, s] of STEPS.entries()) {
      const t0 = Date.now();
      try {
        let receipt;
        switch (s.action) {
          case "click": receipt = await page.click(s.target); break;
          case "fill": receipt = await page.fill(s.target, s.value); break;
          case "select": receipt = await page.selectOption(s.target, s.value); break;
          case "press": receipt = s.target === undefined ? await page.keyboard.press(s.key) : await page.press(s.target, s.key); break;
          case "check":
          case "uncheck": {
            const want = s.action === "check";
            if ((await page.isChecked(s.target)) !== want) receipt = await page.click(s.target);
            if ((await page.isChecked(s.target)) !== want) throw new Error(s.action + ": " + s.target + " is still " + (want ? "unchecked" : "checked") + " after the click");
            break;
          }
          case "wait":
            if (s.ms !== undefined) await page.waitForTimeout(s.ms);
            else await page.waitForSelector(s.target, { state: "visible" });
            break;
        }
        const changes = receipt && Array.isArray(receipt.changes) ? receipt.changes.map((c) => c.text) : [];
        const extra = {};
        // changes that showed after the previous step had returned (seen at this step's first look)
        if (receipt && Array.isArray(receipt.changesBefore) && receipt.changesBefore.length && out.length) out[out.length - 1].later = receipt.changesBefore.map((c) => c.text);
        if (receipt && Array.isArray(receipt.popups) && receipt.popups.length) extra.popups = receipt.popups.map((p) => p.label);
        // after a click / press that is followed by another action, wait until the page is quiet (at most
        // SETTLE_MS); "cap" = it was still changing (or a request was still open) when the next step started.
        const next = STEPS[i + 1];
        if (SETTLE && next && next.action !== "wait" && (s.action === "click" || s.action === "press") && typeof page.waitForSettled === "function") {
          try {
            const st = await page.waitForSettled({ timeout: SETTLE_MS });
            extra.settled = st && st.settled ? true : "cap";
            extra.settleMs = st ? st.waitedMs : 0;
          } catch {}
        }
        out.push({ ok: true, ms: Date.now() - t0, changes, ...extra });
      } catch (error) {
        out.push({ ok: false, ms: Date.now() - t0, error: String(error?.message ?? error).slice(0, 2000) });
        stopped = i;
        break;
      }
    }
    // After the last step: the engine's one read check (it waits out the rest of the settle time after a click / press
    // and prints "[btwin] later, after …" when something showed in between, e.g. an alert after a request).
    if (stopped === undefined) { try { await page.evaluate(() => 0); } catch {} }
    let url = "", title = "";
    try { url = await page.url(); title = await page.title(); } catch {}
    console.log(MARK + JSON.stringify({ page: { label: pick.label, url, title }, steps: out, ...(stopped !== undefined ? { stopped } : {}) }));
  }
}
`;
}

/** One line per step, then where it stopped. */
/** One line of the step list: control characters (page text in changes and errors) as `\uXXXX`. */
const line1 = (s: unknown): string => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

export function formatSteps(steps: BatchStep[], result: { steps?: Array<Record<string, unknown>>; stopped?: number }): string {
  const ran = result.steps ?? [];
  const lines: string[] = [];
  for (const [i, s] of steps.entries()) {
    const r = ran[i];
    const what = `${s.action}${s.target !== undefined ? ` ${JSON.stringify(s.target)}` : ""}${s.key !== undefined ? ` ${JSON.stringify(s.key)}` : ""}${s.ms !== undefined ? ` ${s.ms} ms` : ""}`;
    if (!r) break;
    if (r.ok) {
      const changes = Array.isArray(r.changes) && r.changes.length ? ` — ${(r.changes as string[]).map(line1).join("; ")}` : "";
      const later = Array.isArray(r.later) && r.later.length ? `\n   later: ${(r.later as string[]).map(line1).join("; ")}` : "";
      const still = r.settled === "cap" ? ` (the page was still changing ${String(r.settleMs ?? "")} ms later)` : "";
      lines.push(`${i + 1}. ${what}: ok (${String(r.ms)} ms)${changes}${still}${later}`);
    } else lines.push(`${i + 1}. ${what}: failed (${String(r.ms)} ms): ${line1(r.error)}`);
  }
  if (result.stopped !== undefined) {
    const left = steps.length - result.stopped - 1;
    lines.push(left > 0 ? `Stopped at step ${result.stopped + 1}; steps ${result.stopped + 2}–${steps.length} were not run.` : `Stopped at step ${result.stopped + 1} (the last).`);
  }
  return lines.join("\n");
}
