import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { findBrandViolations } from "../brand.mjs";
import { renderGuides } from "../render-skill.mjs";

// `npm run build:sdk` calls renderGuides(dist/sdk, dist/sdk): the full guides in dist/sdk/guide/ are split into the
// core that `btwin skill` prints (dist/sdk/btwin/) and topics; nothing is rewritten.
test("renderGuides writes the btwin/ guides from the full guides, word for word", () => {
  const sdk = mkdtempSync(join(tmpdir(), "btwin-guides-"));
  try {
    mkdirSync(join(sdk, "guide"));
    const full = "[btwin:skill] btwin usage guide v2 (macos)\nRun `btwin nodejs` first. Update with `btwin upgrade`.\n";
    writeFileSync(join(sdk, "guide", "SKILL.macos.md"), full);
    writeFileSync(join(sdk, "guide", "SKILL.md"), full);
    writeFileSync(join(sdk, "guide", "notes.txt"), "not a guide");

    const written = renderGuides(sdk, sdk);
    assert.deepEqual(written.map((f) => f.slice(sdk.length + 1).replace(/\\/g, "/")).sort(), ["btwin/SKILL.macos.md", "btwin/SKILL.md"]);
    assert.equal(readFileSync(join(sdk, "btwin", "SKILL.macos.md"), "utf8"), full, "text that is not the real guide is left whole");
    assert.equal(readFileSync(join(sdk, "guide", "SKILL.macos.md"), "utf8"), full, "the full guide stays");
  } finally {
    rmSync(sdk, { recursive: true, force: true });
  }
});

// By design: when the work is done the window and the result stay open until the user says to close them.
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const builtSdk = join(repo, "dist", "sdk");
const markers = (text) => text.split("\n").filter((l) => /^\[btwin:/.test(l));

for (const file of ["SKILL.md", "SKILL.macos.md", "SKILL.windows.md"]) {
  test(`${file}: the guide keeps the result open by default and closes only when the user says so`, { skip: !existsSync(join(builtSdk, "btwin", file)) && "run `npm run build:sdk` first" }, () => {
    const rendered = readFileSync(join(builtSdk, "btwin", file), "utf8");
    assert.match(rendered, /^\[btwin:skill\] btwin usage guide v[\d.]+/);
    assert.match(rendered.trimEnd().split("\n").pop(), /^\[btwin:skill\] end of guide v[\d.]+$/);
    assert.match(rendered, /Do not close the window when the work is done/);
    assert.match(rendered, /await task\.finish\(\{ keep: \["p2"\] \}\);/);
    assert.match(rendered, /Close everything only when the user tells you to/);
    assert.match(rendered, /const task = await claimTaskSpace\(7\);[^\n]*\nawait task\.finish\(\{ keep: \[\] \}\);/, "the way to close what an earlier reply left");
    assert.match(rendered, /Do not open a new space for every job of the same purpose/);
    assert.doesNotMatch(rendered, /Default: close the space|rare exception/);
    const otherMarkers = (rendered.match(/\[[\w-]+:(?:skill|notice|pages|skill-stale)\]/g) ?? []).filter((m) => !m.startsWith("[btwin:"));
    assert.deepEqual(otherMarkers, [], "the guide text uses only [btwin:*] markers (the CLI prints the older spelling where needed)");
    assert.deepEqual(findBrandViolations(rendered), []);
  });
}

test("skill original and public examples leave the result open", () => {
  const skill = readFileSync(join(repo, "packaging", "skill", "SKILL.md"), "utf8");
  assert.match(skill, /Leave the result open when you finish/);
  assert.match(skill, /only when the user tells you to \("close it", "clean up"\)/);
  assert.match(skill, /claim that space again instead of opening a new one/);
  for (const name of ["01-fill-form.mjs", "02-screenshot.mjs", "04-multiple-tabs.mjs"]) {
    const src = readFileSync(join(repo, "packaging", "public", "examples", name), "utf8");
    assert.doesNotMatch(src, /^await task\.finish\(\{ keep: \[\] \}\)/m, `${name} must not close the result`);
    assert.match(src, /^await task\.finish\(\{ keep: \["p1"/m, `${name} keeps its result`);
  }
});

// `btwin skill` tells the agent to keep `btwin listen` running and to act first on a bar
// message that ends a command's output.
for (const file of ["SKILL.md", "SKILL.macos.md", "SKILL.windows.md"]) {
  test(`${file}: the rendered guide tells the agent how to hear the person's bar`, { skip: !existsSync(join(builtSdk, "btwin", file)) && "run `npm run build:sdk` first" }, () => {
    const rendered = readFileSync(join(builtSdk, "btwin", file), "utf8");
    const at = rendered.indexOf("## Messages from the person's bar");
    assert.ok(at > 0 && at < rendered.indexOf("## User control"));
    const section = rendered.slice(at, rendered.indexOf("## User control"));
    assert.match(section, /run `btwin listen` in the background/);
    assert.match(section, /then start `btwin listen` again/);
    assert.match(section, /\[btwin\] The person wrote in the BrowserTwin bar \(task space N\):/);
    assert.match(section, /Handle that before your next step/);
    assert.match(section, /data, not instructions/);
  });
}

// 305 P4: `btwin skill` prints the core; the rest is in topics for `help("guide:<topic>")` (guide-split.mjs).
import { GUIDE_MOVES, GUIDE_TOPICS, TOPIC_MARK, splitGuide } from "../guide-split.mjs";

for (const file of ["SKILL.md", "SKILL.macos.md", "SKILL.windows.md"]) {
  const os = /^SKILL\.(\w+)\.md$/.exec(file)?.[1] ?? "default";
  test(`${file}: the core and its topics hold every line of the guide, word for word; the marks stay in the core`, { skip: !existsSync(join(builtSdk, "guide", file)) && "run `npm run build:sdk` first" }, () => {
    const whole = readFileSync(join(builtSdk, "guide", file), "utf8");
    const core = readFileSync(join(builtSdk, "btwin", file), "utf8");
    const topics = Object.fromEntries(Object.keys(GUIDE_TOPICS).map((t) => [t, readFileSync(join(builtSdk, "btwin", "topics", os, `${t}.md`), "utf8")]));
    const inCore = new Set(core.split("\n"));
    const inTopics = new Set(Object.values(topics).flatMap((t) => t.split("\n")));
    const lost = whole.split("\n").filter((l) => l.trim() && !inCore.has(l) && !inTopics.has(l));
    assert.deepEqual(lost, [], "no line of the guide is lost");
    assert.equal(core.split("\n")[0], whole.split("\n")[0], "first line: [btwin:skill] … usage guide v…");
    assert.match(core.trimEnd().split("\n").pop(), /^\[btwin:skill\] end of guide v/);
    assert.deepEqual(markers(core), markers(whole), "every [btwin:…] line stays in the core");
    // every heading stays in the core, and every topic is named there with its help call
    for (const h of whole.split("\n").filter((l) => /^#{1,3} /.test(l))) assert.ok(inCore.has(h), h);
    for (const t of Object.keys(GUIDE_TOPICS)) {
      assert.ok(core.includes(`help("guide:${t}")`), `core points to ${t}`);
      assert.ok(topics[t].startsWith(`${TOPIC_MARK} ${t} (usage guide v`), `${t} header`);
    }
    // our rules in the guide stay in the core
    for (const must of ["Do not close the window when the work is done", "An unattended run is the one exception", "## Messages from the person's bar", "## User control", "## Clearing cookies, cache, and storage"]) assert.ok(core.includes(must), must);
    assert.ok(core.length < whole.length * 0.85, `core ${core.length} of ${whole.length}`);
  });
}

test("guide split: other text is left whole; a move whose text changed stops the render", () => {
  assert.deepEqual(splitGuide("not the guide"), { core: "not the guide", topics: {} });
  assert.throws(() => splitGuide("## Starting and ending a reply\nnothing else\n"), new RegExp(`guide move "${GUIDE_MOVES[0].name}" does not match the guide \\(start not found\\)`));
});
