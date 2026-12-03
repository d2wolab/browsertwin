/**
 * Co-work interceptor: user priority for the agent's own SDK commands (and, phase 2, "preview, then the
 * person confirms"), without any SDK or contract change.
 *
 * Phase 1 (`WWT_COWORK=1`): every page-changing command below waits while the person holds the page, then
 * passes unchanged. Phase 2 (`WWT_COWORK_PREVIEW=1` as well) adds the previews:
 *
 * | SDK command | in a co-work Space |
 * |---|---|
 * | `Input.insertText` | wait for the person to be quiet → grey preview in the focused field → → forwards it as is; Esc / typing / timeout → CDP error |
 * | `Input.dispatchMouseEvent` `mousePressed` | on an editable field: wait, then pass (moving to the next suggestion spot); elsewhere: virtual cursor shows the spot → confirmed → pass; declined → error, and its `mouseReleased` is answered without reaching Chrome |
 * | other `Input.*`, navigation, script evaluation, focus | wait while the person holds the page, then pass |
 * | everything else (reads, snapshots) | pass at once |
 *
 * Registered after the host's gate: after any wait the ownership is checked again, and a Space the
 * person has taken over (toolbar / app) fails the same way the gate does.
 *
 * @module
 */

import type { CdpMux, InterceptContext, InterceptDecision, SpaceId, SpaceRegistry, Unsubscribe } from "@wwt/protocol";

import type { CoworkController, PreviewOutcome } from "./controller.js";

/** Error of the input module when the person cut into the agent's input (`input/humanizer.ts`). */
const INPUT_INTERRUPTED_CODE = "BTWIN_INPUT_INTERRUPTED";
const INPUT_INTERRUPTED_MESSAGE = "Agent input was interrupted because the user started using the page";

/** Error code of the host's gate (`sdk-host/interceptors.ts` USER_IN_CONTROL). */
const BTWIN_TASK_SPACE_USER_IN_CONTROL = "BTWIN_TASK_SPACE_USER_IN_CONTROL";

/** Commands that change the page and wait while the person holds it. */
export const COWORK_GATED = new Set([
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Input.dispatchTouchEvent",
  "Input.dispatchDragEvent",
  "Input.synthesizeScrollGesture",
  "Input.synthesizeTapGesture",
  "Input.synthesizePinchGesture",
  "Input.imeSetComposition",
  "Input.insertText",
  "Page.navigate",
  "Page.reload",
  "Page.navigateToHistoryEntry",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "DOM.focus",
  "DOM.setFileInputFiles",
  "DOM.setAttributeValue",
  "DOM.setNodeValue",
  "DOM.removeNode",
  "Target.closeTarget",
]);

/** CDP error message when the person declines a suggestion. */
export const COWORK_DECLINED_MESSAGE = "wwt cowork: suggestion declined by the user";
/** CDP error message when nobody confirmed in time. */
export const COWORK_TIMEOUT_MESSAGE = "wwt cowork: suggestion not confirmed in time";

/** Options. */
export interface CoworkInterceptorOptions {
  controller: CoworkController;
  registry: Pick<SpaceRegistry, "get">;
  log?: (message: string) => void;
}

/** Registers the co-work interceptor on one Chrome's mux. */
export function registerCoworkInterceptor(mux: Pick<CdpMux, "registerInterceptor">, options: CoworkInterceptorOptions): Unsubscribe {
  const handler = createCoworkHandler(options);
  return mux.registerInterceptor("*", handler);
}

/** The interceptor function itself (exported for tests). */
export function createCoworkHandler(options: CoworkInterceptorOptions): (ctx: InterceptContext) => Promise<InterceptDecision | undefined> {
  const { controller, registry } = options;
  /** Tabs whose last `mousePressed` was declined: the paired `mouseReleased` must not reach Chrome. */
  const swallowRelease = new Set<string>();

  const agentSpace = (ctx: InterceptContext) => {
    if (ctx.clientKind !== "sdk" || ctx.spaceId === undefined || !ctx.targetId) return undefined;
    const s = registry.get(ctx.spaceId);
    if (!s || s.ownership !== "agent" || !s.targetIds.includes(ctx.targetId) || !controller.isOn(s.id)) return undefined;
    return s;
  };

  const stillAgent = (spaceId: SpaceId): InterceptDecision | undefined => {
    const s = registry.get(spaceId);
    if (s && s.ownership === "agent") return undefined;
    return { kind: "sendError", message: s?.reason ?? "manual_takeover", error_code: BTWIN_TASK_SPACE_USER_IN_CONTROL };
  };

  const interrupted: InterceptDecision = { kind: "sendError", message: INPUT_INTERRUPTED_MESSAGE, error_code: INPUT_INTERRUPTED_CODE };

  const refuse = (o: PreviewOutcome): InterceptDecision => ({ kind: "error", code: -32000, message: o === "timeout" ? COWORK_TIMEOUT_MESSAGE : COWORK_DECLINED_MESSAGE });

  return async (ctx) => {
    const space = agentSpace(ctx);
    if (!space) return undefined;
    const method = ctx.command.method;
    if (!COWORK_GATED.has(method)) return undefined;
    const targetId = ctx.targetId!;
    const params = (ctx.command.params ?? {}) as Record<string, unknown>;

    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && swallowRelease.delete(targetId)) {
      return { kind: "respond", result: {} };
    }

    // Cut (user priority, no mixing): input of an action the person interrupted never resumes afterwards —
    // e.g. the rest of page.keyboard.type, or fill's insertText after its focus step, would land in whatever
    // the person is using now. The agent gets the input module's interrupted error and plans again.
    const isInput = method.startsWith("Input.");
    if (isInput && controller.isCut(space.id)) return interrupted;
    const epoch = controller.cutEpoch(space.id);
    await controller.waitFree(space.id);
    const blocked = stillAgent(space.id);
    if (blocked) return blocked;
    if (isInput && controller.cutEpoch(space.id) !== epoch) return interrupted;

    // Phase 1 (default): occupancy only — the command runs now that the person is quiet.
    if (!controller.previewEnabled) return mark(controller, space.id);

    if (method === "Input.insertText" && typeof params.text === "string" && params.text.length > 0) {
      const outcome = await controller.previewText(space.id, targetId, params.text);
      if (outcome === "accepted" || outcome === "unavailable") {
        // `unavailable`: nothing editable has focus (e.g. an out-of-process frame) — it goes on as before.
        if (outcome === "unavailable") options.log?.(`cowork: no field to preview in ${targetId}, text passed`);
        return stillAgent(space.id) ?? mark(controller, space.id);
      }
      return outcome === "cancelled" ? (stillAgent(space.id) ?? refuse("declined")) : refuse(outcome);
    }

    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
      const x = Number(params.x), y = Number(params.y);
      if (await controller.isFieldClick(targetId, x, y)) return mark(controller, space.id);
      const outcome = await controller.previewClick(space.id, targetId, x, y);
      if (outcome === "accepted") {
        await controller.waitFree(space.id);
        return stillAgent(space.id) ?? mark(controller, space.id);
      }
      swallowRelease.add(targetId);
      return outcome === "cancelled" ? (stillAgent(space.id) ?? refuse("declined")) : refuse(outcome);
    }

    return mark(controller, space.id);
  };
}

/** Marks the Space `agent` briefly (a pass decision; the command then runs). */
function mark(controller: CoworkController, spaceId: SpaceId): undefined {
  const done = controller.busy(spaceId);
  setTimeout(done, 300);
  return undefined;
}
