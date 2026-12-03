/**
 * Chaos kind registry
 * (16 groups · 130 kinds). Unimplemented → status skipped:not_impl at runtime.
 *
 * `impl` maps to an action handler key in actions.mjs (null = not_impl).
 * `ux` lists UX checklist ids from 21-chaos-ux-checks.md (U9–U14 etc.).
 */

/** @typedef {{ id: string, group: string, weight: number, impl: string|null, ux?: string[], note?: string }} ChaosKind */

/** @type {ChaosKind[]} */
export const KINDS = [
  // #### G-own — human interruption, control (12)
  { id: "OWN.click", group: "G-own", weight: 3, impl: "human.click" },
  { id: "OWN.key", group: "G-own", weight: 2, impl: "human.key" },
  { id: "OWN.wheel", group: "G-own", weight: 2, impl: "human.wheel" },
  { id: "OWN.tab_switch", group: "G-own", weight: 2, impl: "tab.switch" },
  { id: "OWN.window_close", group: "G-own", weight: 1, impl: "tab.close-active" },
  { id: "OWN.handoff_spam", group: "G-own", weight: 2, impl: "human.handoff-burst" },
  { id: "OWN.takeback_spam", group: "G-own", weight: 2, impl: "human.handoff-burst" },
  { id: "OWN.paste", group: "G-own", weight: 1, impl: "human.key", note: "approx: keyboard type" },
  { id: "OWN.drag", group: "G-own", weight: 1, impl: null },
  { id: "OWN.focus_steal", group: "G-own", weight: 1, impl: "win.move-offscreen" },
  { id: "OWN.idle_then_burst", group: "G-own", weight: 1, impl: "human.click" },
  { id: "OWN.during_type", group: "G-own", weight: 2, impl: "agent.type" },

  // #### G-win — window, tab, zoom (14)
  { id: "WIN.resize_tiny", group: "G-win", weight: 3, impl: "win.resize-tiny", ux: ["U1"] },
  { id: "WIN.resize_max", group: "G-win", weight: 3, impl: "win.resize-huge", ux: ["U1"] },
  { id: "WIN.move_offscreen", group: "G-win", weight: 2, impl: "win.move-offscreen", ux: ["U1"] },
  { id: "WIN.minimize", group: "G-win", weight: 1, impl: "win.minimize", ux: ["U1"] },
  { id: "WIN.close_agent", group: "G-win", weight: 1, impl: "win.close-agent", ux: ["U7"] },
  { id: "WIN.close_user", group: "G-win", weight: 1, impl: "tab.close", ux: ["U7"] },
  { id: "WIN.close_last", group: "G-win", weight: 1, impl: "tab.close-active", ux: ["U7"] },
  { id: "WIN.tab_reorder", group: "G-win", weight: 1, impl: "tab.reorder", ux: ["U6"] },
  { id: "WIN.tab_detach", group: "G-win", weight: 0.5, impl: null, note: "OS DnD; phase 2" },
  { id: "WIN.tab_merge", group: "G-win", weight: 0.5, impl: null, note: "OS DnD; phase 2" },
  { id: "WIN.tab_close_restore", group: "G-win", weight: 1, impl: "tab.close", ux: ["U6"] },
  { id: "WIN.new_window", group: "G-win", weight: 2, impl: "win.new", ux: ["U6"] },
  { id: "WIN.fullscreen", group: "G-win", weight: 1, impl: "win.resize-huge", ux: ["U2"] },
  { id: "WIN.zoom_pm", group: "G-win", weight: 2, impl: "nav.zoom-in", ux: ["U3", "U4"] },

  // #### G-nav — navigation, history (8)
  { id: "NAV.back", group: "G-nav", weight: 2, impl: "nav.back" },
  { id: "NAV.forward", group: "G-nav", weight: 1, impl: "nav.forward" },
  { id: "NAV.reload", group: "G-nav", weight: 2, impl: "nav.reload" },
  { id: "NAV.hash_spam", group: "G-nav", weight: 1, impl: "hist.hash-spam" },
  { id: "NAV.history_spam", group: "G-nav", weight: 1, impl: "hist.pushstate" },
  { id: "NAV.window_open_burst", group: "G-nav", weight: 0.5, impl: "tab.create" },
  { id: "NAV.goto_closed_target", group: "G-nav", weight: 1, impl: "fuzz.bad-ref", ux: ["U7"] },
  { id: "NAV.cmd_after_close", group: "G-nav", weight: 1, impl: "tab.close-active", ux: ["U7"] },

  // #### G-kill — kill, recover (7)
  { id: "KILL.chrome", group: "G-kill", weight: 2, impl: "kill.chrome" },
  { id: "KILL.daemon", group: "G-kill", weight: 0.3, impl: "kill.daemon-soft" },
  { id: "KILL.worker", group: "G-kill", weight: 0.3, impl: null },
  { id: "KILL.chrome_mid_cmd", group: "G-kill", weight: 1, impl: "kill.chrome" },
  { id: "KILL.daemon_mid_snapshot", group: "G-kill", weight: 0.3, impl: null },
  { id: "KILL.double_kill", group: "G-kill", weight: 0.5, impl: "kill.chrome" },
  { id: "KILL.recover_assert_meta", group: "G-kill", weight: 1, impl: "kill.chrome" },

  // #### G-race — races (8)
  { id: "RACE.spaces_4", group: "G-race", weight: 2, impl: "race.multi-space" },
  { id: "RACE.spaces_8", group: "G-race", weight: 1, impl: "race.multi-space" },
  { id: "RACE.spaces_16", group: "G-race", weight: 0.3, impl: null, note: "phase 2 full" },
  { id: "RACE.dual_cmd_same_space", group: "G-race", weight: 2, impl: "race.same-space" },
  { id: "RACE.snap_click_parallel", group: "G-race", weight: 1, impl: "race.same-space" },
  { id: "RACE.close_while_type", group: "G-race", weight: 1, impl: "tab.close" },
  { id: "RACE.multi_script_one_space", group: "G-race", weight: 1, impl: "race.same-space" },
  { id: "RACE.screenshot_storm", group: "G-race", weight: 1, impl: "agent.screenshot" },

  // #### G-fuzz — input and argument fuzzing (12)
  { id: "FUZZ.empty", group: "G-fuzz", weight: 2, impl: "fuzz.empty" },
  { id: "FUZZ.long_1m", group: "G-fuzz", weight: 1, impl: "fuzz.long" },
  { id: "FUZZ.unicode_mixed", group: "G-fuzz", weight: 2, impl: "fuzz.unicode" },
  { id: "FUZZ.hangul_compose", group: "G-fuzz", weight: 1, impl: "fuzz.unicode" },
  { id: "FUZZ.emoji_zwj", group: "G-fuzz", weight: 1, impl: "fuzz.unicode" },
  { id: "FUZZ.rtl", group: "G-fuzz", weight: 1, impl: "fuzz.unicode" },
  { id: "FUZZ.neg_coord", group: "G-fuzz", weight: 2, impl: "fuzz.neg-coord" },
  { id: "FUZZ.missing_ref", group: "G-fuzz", weight: 2, impl: "fuzz.bad-ref" },
  { id: "FUZZ.huge_json", group: "G-fuzz", weight: 0.5, impl: "eval.big-return" },
  { id: "FUZZ.cli_garbage", group: "G-fuzz", weight: 0.5, impl: "fuzz.empty" },
  { id: "FUZZ.null_bytes", group: "G-fuzz", weight: 0.5, impl: "fuzz.unicode" },
  { id: "FUZZ.surrogate_pair", group: "G-fuzz", weight: 0.5, impl: "fuzz.unicode" },

  // #### G-net — network, fixture server (8)
  { id: "NET.latency", group: "G-net", weight: 2, impl: "net.slow" },
  { id: "NET.drop", group: "G-net", weight: 1, impl: "net.offline" },
  { id: "NET.offline", group: "G-net", weight: 1, impl: "net.offline" },
  { id: "NET.redirect_loop", group: "G-net", weight: 1, impl: "net.redirect-loop" },
  { id: "NET.slow_body", group: "G-net", weight: 1, impl: "net.slow" },
  { id: "NET.flaky_500", group: "G-net", weight: 2, impl: "net.flaky" },
  { id: "NET.partial_response", group: "G-net", weight: 0.5, impl: null },
  { id: "NET.ws_close", group: "G-net", weight: 0.3, impl: null },

  // #### G-page — odd pages, DOM (14)
  { id: "PAGE.dom_10k", group: "G-page", weight: 2, impl: "page.huge-dom" },
  { id: "PAGE.dom_100k", group: "G-page", weight: 0.3, impl: null, note: "phase 2" },
  { id: "PAGE.iframe_nest3", group: "G-page", weight: 2, impl: "page.nested-iframe" },
  { id: "PAGE.iframe_nest5_xorigin", group: "G-page", weight: 0.3, impl: null },
  { id: "PAGE.shadow_closed", group: "G-page", weight: 1, impl: "page.shadow" },
  { id: "PAGE.shadow_open", group: "G-page", weight: 1, impl: "page.shadow" },
  { id: "PAGE.infinite_scroll", group: "G-page", weight: 1, impl: "page.infinite-scroll" },
  { id: "PAGE.mutating_dom", group: "G-page", weight: 2, impl: "page.mutating" },
  { id: "PAGE.alert_burst", group: "G-page", weight: 1, impl: "page.alerts" },
  { id: "PAGE.beforeunload", group: "G-page", weight: 0.5, impl: null },
  { id: "PAGE.popup_burst", group: "G-page", weight: 0.5, impl: null },
  { id: "PAGE.download_burst", group: "G-page", weight: 0.3, impl: null },
  { id: "PAGE.big_canvas", group: "G-page", weight: 1, impl: "page.canvas" },
  { id: "PAGE.self_resize_focus", group: "G-page", weight: 0.5, impl: "win.resize-tiny" },

  // #### G-hit — target changes at click time (8) — UX U14
  { id: "HIT.move_away", group: "G-hit", weight: 2, impl: "dom.moving-target", ux: ["U14"] },
  { id: "HIT.disappear", group: "G-hit", weight: 2, impl: "dom.vanish", ux: ["U14"] },
  { id: "HIT.cover_overlay", group: "G-hit", weight: 2, impl: "dom.cover", ux: ["U14"] },
  { id: "HIT.size_zero", group: "G-hit", weight: 1, impl: "dom.zero-size", ux: ["U14"] },
  { id: "HIT.pointer_none", group: "G-hit", weight: 1, impl: "dom.pointer-none", ux: ["U14"] },
  { id: "HIT.opacity_0", group: "G-hit", weight: 1, impl: "dom.vanish", ux: ["U14"] },
  { id: "HIT.iframe_swap", group: "G-hit", weight: 0.5, impl: "page.nested-iframe", ux: ["U14"] },
  { id: "HIT.scroll_during_click", group: "G-hit", weight: 1, impl: "agent.scroll", ux: ["U14"] },

  // #### G-emul — clock, locale, throttle, zoom factor (9) — UX U9–U11
  { id: "EMUL.tz_shift", group: "G-emul", weight: 0.5, impl: null },
  { id: "EMUL.locale", group: "G-emul", weight: 0.5, impl: null },
  { id: "EMUL.cpu_throttle", group: "G-emul", weight: 1, impl: "emu.cpu-throttle" },
  { id: "EMUL.mem_pressure", group: "G-emul", weight: 0.3, impl: null },
  { id: "EMUL.dpr_change", group: "G-emul", weight: 2, impl: "emu.dpr", ux: ["U10"] },
  { id: "EMUL.dark_mode", group: "G-emul", weight: 2, impl: "emu.dark", ux: ["U9"] },
  { id: "EMUL.reduced_motion", group: "G-emul", weight: 2, impl: "emu.reduced-motion", ux: ["U11"] },
  { id: "EMUL.color_scheme_flip", group: "G-emul", weight: 1, impl: "emu.dark", ux: ["U9"] },
  { id: "EMUL.clock_jump", group: "G-emul", weight: 0.3, impl: null },

  // #### G-eval — evaluate, runtime (6)
  { id: "EVAL.infinite_loop", group: "G-eval", weight: 0.3, impl: null, note: "hang risk; soak only" },
  { id: "EVAL.throw", group: "G-eval", weight: 1, impl: "eval.throw" },
  { id: "EVAL.huge_return", group: "G-eval", weight: 1, impl: "eval.big-return" },
  { id: "EVAL.snap_during_nav", group: "G-eval", weight: 1, impl: "agent.snapshot" },
  { id: "EVAL.mid_iframe_replace", group: "G-eval", weight: 0.5, impl: "page.nested-iframe" },
  { id: "EVAL.promise_never", group: "G-eval", weight: 0.3, impl: null },

  // #### G-cli — process, abort (4)
  { id: "CLI.sigint_spam", group: "G-cli", weight: 0.3, impl: null },
  { id: "CLI.sigterm_daemon", group: "G-cli", weight: 0.2, impl: null },
  { id: "CLI.kill_mid_fill", group: "G-cli", weight: 0.5, impl: "kill.chrome" },
  { id: "CLI.double_start", group: "G-cli", weight: 0.3, impl: null },

  // #### G-dlg — dialogs, auth, files, print (7)
  { id: "DLG.file_cancel", group: "G-dlg", weight: 0.3, impl: null },
  { id: "DLG.download_cancel", group: "G-dlg", weight: 0.3, impl: null },
  { id: "DLG.basic_auth", group: "G-dlg", weight: 0.3, impl: null },
  { id: "DLG.self_signed", group: "G-dlg", weight: 0.3, impl: "https.self-signed" },
  { id: "DLG.strict_csp", group: "G-dlg", weight: 1, impl: "csp.strict" },
  { id: "DLG.sw_update", group: "G-dlg", weight: 0.2, impl: null },
  { id: "DLG.print", group: "G-dlg", weight: 0.2, impl: null },

  // #### G-opt — option toggles while running (5) — UX U12
  { id: "OPT.rich_flip", group: "G-opt", weight: 1, impl: "ui.toggle-rich", ux: ["U12", "U8"] },
  { id: "OPT.grid_flip", group: "G-opt", weight: 1, impl: "ui.toggle-rich", ux: ["U12", "U5"] },
  { id: "OPT.cowork_flip", group: "G-opt", weight: 0.5, impl: null, ux: ["U12", "U13"] },
  { id: "OPT.headful_mismatch", group: "G-opt", weight: 0.3, impl: null },
  { id: "OPT.lang_flip", group: "G-opt", weight: 0.3, impl: null },

  // #### G-cowork — interruption during co-work (5) — UX U13
  { id: "COW.preview_spam", group: "G-cowork", weight: 0.5, impl: null, ux: ["U13"] },
  { id: "COW.accept_arrow", group: "G-cowork", weight: 0.5, impl: null, ux: ["U13"] },
  { id: "COW.esc_reject", group: "G-cowork", weight: 0.5, impl: null, ux: ["U13"] },
  { id: "COW.user_type_during_preview", group: "G-cowork", weight: 0.5, impl: "human.key", ux: ["U13"] },
  { id: "COW.handoff_during_cowork", group: "G-cowork", weight: 0.5, impl: "human.handoff", ux: ["U13"] },

  // #### G-soak — long runs, leftovers (3)
  { id: "SOAK.2h_mix", group: "G-soak", weight: 0.05, impl: null, note: "use --soak-2h" },
  { id: "SOAK.rss_watch", group: "G-soak", weight: 0.2, impl: "agent.snapshot" },
  { id: "SOAK.zombie_check", group: "G-soak", weight: 0.2, impl: "agent.evaluate" },
];

// Fix typo if any slipped in
for (const k of KINDS) {
  if (k.group === "G and-win") k.group = "G-win";
}

export const EXPECTED_KIND_COUNT = 130;
export const EXPECTED_GROUP_COUNT = 16;

export function assertCatalogShape() {
  const groups = listGroups();
  const n = KINDS.length;
  const ids = new Set(KINDS.map((k) => k.id));
  const dupes = KINDS.length - ids.size;
  return {
    ok: n === EXPECTED_KIND_COUNT && groups.length === EXPECTED_GROUP_COUNT && dupes === 0,
    kinds: n,
    groups: groups.length,
    dupes,
    groupList: groups,
  };
}

export function listGroups() {
  return [...new Set(KINDS.map((k) => k.group))];
}

export function kindById(id) {
  return KINDS.find((k) => k.id === id);
}

/** Weighted pick among kinds; optional group filter; skip not_impl when preferImpl. */
export function pickKind(rng, { groups = null, preferImpl = true, allowNotImpl = false } = {}) {
  let pool = groups?.length ? KINDS.filter((k) => groups.includes(k.group)) : KINDS.slice();
  if (preferImpl && !allowNotImpl) {
    const impl = pool.filter((k) => k.impl);
    if (impl.length) pool = impl;
  }
  const weights = pool.map((k) => k.weight ?? 1);
  const sum = weights.reduce((a, b) => a + b, 0);
  let t = rng.next() * sum;
  for (let i = 0; i < pool.length; i++) {
    t -= weights[i];
    if (t <= 0) return pool[i];
  }
  return pool[pool.length - 1];
}

/** Sample N distinct kinds for one cycle (weighted without replacement). */
export function sampleCycleKinds(rng, n = 12, { groups = null, preferImpl = true } = {}) {
  const picked = [];
  const used = new Set();
  let guard = 0;
  while (picked.length < n && guard++ < n * 20) {
    const k = pickKind(rng, { groups, preferImpl, allowNotImpl: !preferImpl });
    if (!k || used.has(k.id)) continue;
    used.add(k.id);
    picked.push(k);
  }
  // fill with not_impl if needed to reach n for catalog coverage reporting
  if (picked.length < n) {
    for (const k of KINDS) {
      if (picked.length >= n) break;
      if (used.has(k.id)) continue;
      if (groups?.length && !groups.includes(k.group)) continue;
      used.add(k.id);
      picked.push(k);
    }
  }
  // shuffle order with same rng
  for (let i = picked.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [picked[i], picked[j]] = [picked[j], picked[i]];
  }
  return picked;
}

export function formatKindCatalog() {
  const shape = assertCatalogShape();
  const by = new Map();
  for (const k of KINDS) {
    if (!by.has(k.group)) by.set(k.group, []);
    by.get(k.group).push(k);
  }
  const lines = [
    `chaos kinds: ${KINDS.length} (expected ${EXPECTED_KIND_COUNT}) · groups: ${shape.groups} (expected ${EXPECTED_GROUP_COUNT}) · shape_ok=${shape.ok}`,
  ];
  for (const [g, items] of [...by.entries()].sort()) {
    const implN = items.filter((k) => k.impl).length;
    lines.push(
      `  ${g} (${items.length}, impl ${implN}): ${items
        .slice(0, 6)
        .map((k) => k.id)
        .join(", ")}${items.length > 6 ? ", …" : ""}`,
    );
  }
  return lines.join("\n");
}

/** Derive per-cycle seed: hash(root, cycle) → u32 */
export function cycleSeed(rootSeed, cycle) {
  let h = (rootSeed >>> 0) ^ Math.imul(cycle + 1, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0 || 1;
}
