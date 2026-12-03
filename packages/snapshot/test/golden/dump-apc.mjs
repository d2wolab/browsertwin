// Debug: prints a saved APC payload as an indented tree.  usage: node test/golden/dump-apc.mjs <page>
import { decodeApc } from "../../dist/proto/apc.js";
import { roleOf } from "../../dist/roles.js";
import { loadApc } from "../lib/golden.mjs";
const page = decodeApc(loadApc(process.argv[2]).content);
const box = (r) => (r ? `${r.x},${r.y},${r.w}x${r.h}` : "-");
(function walk(n, d) {
  const bits = [roleOf(n), `dom=${n.domId}`];
  if (n.label !== undefined) bits.push(`label=${JSON.stringify(n.label)}`);
  if (n.text !== undefined) bits.push(`text=${JSON.stringify(n.text)}`);
  if (n.ariaRole && n.ariaRole !== 181) bits.push(`aria=${n.ariaRole}`);
  if (n.annotatedRoles.length) bits.push(`ann=${n.annotatedRoles}`);
  if (n.focusable) bits.push("F");
  if (n.clickabilityReasons.length) bits.push(`click=${n.clickabilityReasons}`);
  bits.push(`ob=${box(n.outer)} vb=${box(n.visible)}`);
  console.log("  ".repeat(d) + bits.join(" "));
  for (const c of n.children) walk(c, d + 1);
})(page.root, 0);
