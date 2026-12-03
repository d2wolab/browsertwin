// Offline golden comparison: renders saved APC payloads and compares with reference goldens.
// usage: node test/golden/compare.mjs [--diff] [page ...]
import { decodeApc } from "../../dist/proto/apc.js";
import { renderApc, applyLocators } from "../../dist/render.js";
import { GOLDEN_PAGES, loadCompat, loadApc } from "../lib/golden.mjs";
import { compareGolden } from "../lib/compare-golden.mjs";

/** Golden keys compared offline, and how to render each. Locators are checked by the real-browser test. */
export function offlineCases(compat, ours) {
  const cases = [];
  for (const [key, snap] of Object.entries(compat.snaps)) {
    if (snap.error || key === "maxlen200" || key === "full2") continue;
    let opts = { ...snap.opts };
    delete opts.includeStableLocator;
    delete opts.maxResultLength;
    if (opts.scope === "subtree") {
      // Map the golden's root (its backendNodeId) to our node through the ref number of the full snapshot.
      const sdkRef = compat.snaps.full.refs.find((r) => r.backendNodeId === snap.opts.root && r.refId === Number(key.split("_")[1]));
      const ourRef = sdkRef && ours.full.refs[sdkRef.refId - 1];
      if (!ourRef) continue;
      opts = { ...opts, root: ourRef.backendNodeId };
    }
    cases.push({ key, opts, expected: snap.content });
  }
  return cases;
}

export function scorePage(name) {
  const compat = loadCompat(name);
  const apc = loadApc(name);
  const page = decodeApc(apc.content);
  // Golden comparison uses the compat format (no BrowserTwin escaping, markers or `clickable` refs).
  const full = renderApc(page, { format: "compat" });
  const results = [];
  for (const c of offlineCases(compat, { full })) {
    let actual;
    try { actual = applyLocators(renderApc(page, { ...c.opts, format: "compat" }).content, new Map()); } catch (e) { actual = "ERROR " + e.message; }
    // Offline there is no DOM, so locators are not compared (locMode "none"); the real-browser test compares them.
    results.push({ page: name, key: c.key, ...compareGolden(c.expected, actual, { port: apc.port, locMode: "none" }) });
  }
  return results;
}

if (process.argv[1] && process.argv[1].replaceAll("\\", "/").endsWith("test/golden/compare.mjs")) {
  const args = process.argv.slice(2);
  const showDiff = args.includes("--diff");
  const pages = args.filter((a) => !a.startsWith("--"));
  let matched = 0, total = 0;
  for (const name of pages.length ? pages : GOLDEN_PAGES) {
    for (const r of scorePage(name)) {
      matched += r.matched; total += r.total;
      console.log(`${r.page.padEnd(10)} ${r.key.padEnd(12)} ${(r.rate * 100).toFixed(1).padStart(5)}%  ${r.matched}/${r.total}`);
      if (showDiff && r.rate < 1) console.log(r.diff.map((l) => "      " + l).join("\n"));
    }
  }
  console.log(`TOTAL ${(matched / total * 100).toFixed(2)}% (${matched}/${total} lines)`);
}
