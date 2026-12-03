/**
 * Validator of the raw `page.snapshot()` text format.
 * Shared by the contract suite and the snapshot tests.
 *
 *   line   := indent role [ ' ' json-string ] { ' [' state ']' } [ ' [' meta ']' ]
 *   state  := 'checked' | 'unchecked' | 'disabled' | 'hidden: ' reason | 'inferred: ' word['?'] [' from ' source]   (BrowserTwin agent format only)
 *   indent := 2 spaces per depth, depth grows by at most 1 per line
 *   meta   := 'ref=N' (', loc=…')? (', url=…')?   (order as observed)
 *
 * Throws AssertionError with the offending line number.
 */
import assert from "node:assert/strict";

const ROLE = /^[a-z][a-z0-9_]*$/;

/**
 * Splits one line into its parts. Metadata starts at the first " [ref=" (or " [")
 * outside a JSON string, like the SDK's findSnapshotMetadataStart.
 * @param {string} line
 */
export function parseSnapshotLine(line) {
  const indent = line.length - line.trimStart().length;
  let rest = line.slice(indent);
  const space = rest.indexOf(" ");
  const role = space < 0 ? rest : rest.slice(0, space);
  rest = space < 0 ? "" : rest.slice(space + 1);
  let name;
  if (rest.startsWith('"')) {
    let i = 1;
    for (; i < rest.length; i++) {
      if (rest[i] === "\\") i++;
      else if (rest[i] === '"') break;
    }
    name = JSON.parse(rest.slice(0, i + 1));
    rest = rest.slice(i + 1).trimStart();
  }
  const states = [];
  for (let m; (m = /^\[(checked|unchecked|disabled|hidden: [a-z -]+|inferred: [a-z]+\??(?: from [a-z-]+)?)\](?: |$)/.exec(rest)); ) {
    states.push(m[1]);
    rest = rest.slice(m[0].length);
  }
  let meta;
  if (rest.startsWith("[") && rest.endsWith("]")) {
    meta = {};
    const body = rest.slice(1, -1);
    // split on ", key=" boundaries; values may contain commas (urls, selectors)
    const parts = body.split(/, (?=(?:ref|loc|url)=)/);
    for (const part of parts) {
      const eq = part.indexOf("=");
      meta[part.slice(0, eq)] = part.slice(eq + 1);
    }
    rest = "";
  }
  return { indent, role, name, states, meta, rest };
}

/**
 * Validates `{content, refs}`.
 * @param {{content: string, refs: object[]}} snap
 */
export function validateSnapshot(snap) {
  assert.equal(typeof snap?.content, "string", "content must be a string");
  assert.ok(Array.isArray(snap.refs), "refs must be an array");
  assert.ok(snap.content.endsWith("\n"), "content ends with a newline");
  const lines = snap.content.slice(0, -1).split("\n");
  assert.ok(lines.length >= 1);
  let prevDepth = -1;
  const refLines = [];
  let previousRole;
  lines.forEach((line, i) => {
    const where = `line ${i + 1}: ${JSON.stringify(line)}`;
    const p = parseSnapshotLine(line);
    assert.equal(p.indent % 2, 0, `odd indentation, ${where}`);
    const depth = p.indent / 2;
    assert.ok(depth <= prevDepth + 1, `indentation jumps, ${where}`);
    if (i === 0) assert.equal(p.role, "root", "first line is root");
    assert.match(p.role, ROLE, `bad role, ${where}`);
    assert.equal(p.rest, "", `unparsed trailing text, ${where}`);
    if (p.role === "root" && i > 0) assert.equal(previousRole, "iframe", `nested root must follow an iframe line, ${where}`);
    if (p.meta) {
      if (p.meta.loc !== undefined) {
        assert.match(p.meta.loc, /^(css|href|role):/, `loc prefix, ${where}`);
        assert.ok(!["unstable", "ambiguous"].includes(p.meta.loc), `loc must be omitted instead of ${p.meta.loc}`);
      }
      if (p.meta.ref !== undefined) {
        assert.match(p.meta.ref, /^\d+$/, `ref must be numeric, ${where}`);
        refLines.push({ refId: Number(p.meta.ref), role: p.role, name: p.name ?? "", loc: p.meta.loc, where });
      }
    }
    previousRole = p.role;
    prevDepth = depth;
  });
  assert.equal(snap.refs.length, refLines.length, "one refs[] entry per [ref=N] in the text");
  snap.refs.forEach((ref, i) => {
    const l = refLines[i];
    assert.equal(ref.refId, i + 1, "refIds are 1..n in document order");
    assert.equal(ref.refId, l.refId, `refs[${i}] id vs ${l.where}`);
    assert.equal(ref.role, l.role, `refs[${i}] role vs ${l.where}`);
    assert.equal(ref.name, l.name, `refs[${i}] name vs ${l.where}`);
    assert.equal(typeof ref.backendNodeId, "number", `refs[${i}].backendNodeId`);
    if (ref.loc !== undefined || l.loc !== undefined) assert.equal(ref.loc, l.loc, `refs[${i}] loc vs ${l.where}`);
  });
  return { lines: lines.length, refs: refLines.length };
}
