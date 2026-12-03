/**
 * UX checklist hooks U9–U14.
 * Lightweight runtime checks (no visual OCR): crash/stall/wrong-control signals
 * after kinds tagged with these UX ids. Failures become defect candidates.
 */

const UX_DEFS = {
  U9: { title: "dark↔light contrast / palette", kinds: ["EMUL.dark_mode", "EMUL.color_scheme_flip"] },
  U10: { title: "DPR change cursor/grid/hit", kinds: ["EMUL.dpr_change"] },
  U11: { title: "prefers-reduced-motion", kinds: ["EMUL.reduced_motion"] },
  U12: { title: "runtime rich/quiet/grid toggle", kinds: ["OPT.rich_flip", "OPT.grid_flip", "OPT.cowork_flip"] },
  U13: { title: "cowork user spam during preview", kinds: ["COW.preview_spam", "COW.accept_arrow", "COW.esc_reject", "COW.user_type_during_preview", "COW.handoff_during_cowork"] },
  U14: { title: "click-time target move/vanish/cover", kinds: ["HIT.move_away", "HIT.disappear", "HIT.cover_overlay", "HIT.size_zero", "HIT.pointer_none", "HIT.opacity_0", "HIT.iframe_swap", "HIT.scroll_during_click"] },
};

/**
 * After a kind event, record UX observation.
 * @returns {{ uxId: string, status: 'pass'|'fail'|'skip'|'observe', note: string }[]}
 */
export function evaluateUxHooks(kind, event) {
  const tags = kind.ux || [];
  if (!tags.length) return [];
  const out = [];
  const cli = event.cli;
  const timedOut = cli?.timedOut || event.result?.timedOut;
  const crash = event.result?.crashLike || cli?.result?.crashLike;
  const code = cli?.code;

  for (const uxId of tags) {
    const def = UX_DEFS[uxId];
    if (!def) continue;
    if (!kind.impl) {
      out.push({ uxId, status: "skip", note: `not_impl · ${def.title}` });
      continue;
    }
    if (timedOut) {
      out.push({ uxId, status: "fail", note: `stall after ${kind.id} · ${def.title}` });
      continue;
    }
    if (crash) {
      out.push({ uxId, status: "fail", note: `crash-like after ${kind.id} · ${def.title}` });
      continue;
    }
    // Soft observe: non-zero exit alone is not UX fail (expected for some fuzz/HIT)
    if (code !== 0 && code != null && ["U9", "U10", "U11", "U12"].includes(uxId)) {
      out.push({
        uxId,
        status: "observe",
        note: `exit ${code} after ${kind.id} (no crash/stall) · ${def.title}`,
      });
      continue;
    }
    out.push({ uxId, status: "pass", note: def.title });
  }
  return out;
}

export function summarizeUx(uxEvents) {
  const by = {};
  for (const u of uxEvents) {
    if (!by[u.uxId]) by[u.uxId] = { pass: 0, fail: 0, skip: 0, observe: 0 };
    by[u.uxId][u.status] = (by[u.uxId][u.status] || 0) + 1;
  }
  return by;
}

export { UX_DEFS };
