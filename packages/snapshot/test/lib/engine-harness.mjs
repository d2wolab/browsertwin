// Wires a real Chrome page to the engine's SnapshotContext, recording every CDP call.
export function makeContext(C, page) {
  const calls = [];
  const cdp = (method, params = {}, sessionId) => { calls.push({ method, params, sessionId }); return C.cdp(method, params, sessionId); };
  return { ctx: { cdp, pageSessionId: page.sessionId, frameSessions: page.frameSessions, targetId: page.targetId }, calls };
}

/** Session that owns a ref's node. */
export function refSession(page, ref) {
  return (ref.frameId && page.frameSessions.get(ref.frameId)) || page.sessionId;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
