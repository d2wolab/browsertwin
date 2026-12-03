// Golden comparison on top of the canonical normalizer (test/diff/normalize.mjs).
// Steps added here, before compareSnapshots():
//  1. goldens are stored with ":__PORT__"; it is replaced by the live/recorded port so the
//     canonical rule (local origins -> <origin>) applies to both sides.
//  2. the golden's `loc=unstable` / `loc=ambiguous` are removed from the golden (the SDK deletes them;
//     we never emit them). The canonical normalizer would otherwise count them as locators.
import { compareSnapshots } from "../../../../test/diff/normalize.mjs";

export function prepareGolden(content, port) {
  return content.replaceAll(":__PORT__", `:${port}`).replace(/, loc=(unstable|ambiguous)(?=[,\]])/g, "");
}

/**
 * @param {string} expected reference golden content (with :__PORT__)
 * @param {string} actual our content
 * @param {{port: number, locMode?: "presence"|"kind"|"full"|"none"}} opts
 * @returns {{matched:number,total:number,rate:number,diff:string[]}}
 */
export function compareGolden(expected, actual, { port, locMode = "full" }) {
  const r = compareSnapshots(prepareGolden(expected, port), actual, { locMode });
  const total = Math.max(r.expectedLines, r.actualLines);
  const matched = Math.round(r.lineMatchRate * total);
  const diff = [...r.onlyExpected.map((l) => "- " + l), ...r.onlyActual.map((l) => "+ " + l)];
  return { matched, total, rate: r.lineMatchRate, diff };
}
