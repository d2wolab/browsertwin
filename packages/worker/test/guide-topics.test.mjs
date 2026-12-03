// 305 P4: help("guide") lists the guide topics, help("guide:<topic>") prints one (agent-help.ts).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { guideTopicText, installHelpAliases, setGuideTopicsDir } from "../dist/index.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const topics = join(repo, "dist", "sdk", "btwin", "topics");
const built = existsSync(topics);

test("help: every topic the core points to is found, on both systems", { skip: !built && "run `npm run build:sdk` first" }, () => {
  setGuideTopicsDir(topics);
  try {
    for (const [platform, file] of [["darwin", "SKILL.macos.md"], ["win32", "SKILL.windows.md"]]) {
      const core = readFileSync(join(repo, "dist", "sdk", "btwin", file), "utf8");
      const named = [...new Set([...core.matchAll(/help\("guide:([a-z-]+)"\)/g)].map((m) => m[1]))];
      assert.ok(named.length >= 5, `${file} names ${named.join(", ")}`);
      const list = guideTopicText("guide", platform);
      for (const t of named) {
        const text = guideTopicText(`guide:${t}`, platform);
        assert.match(text, new RegExp(`^\\[btwin:guide-topic\\] ${t} \\(usage guide v`), `${platform} ${t}`);
        assert.ok(text.length > 200);
        assert.ok(list.includes(`help("guide:${t}")`), `listed: ${t}`);
      }
      assert.match(guideTopicText("guide:nope", platform), /^Unknown guide topic "nope"\. Guide topics/);
    }
    // what moved is really there: one line from each topic of the macOS guide
    assert.match(guideTopicText("guide:files", "darwin"), /download\.saveAs\(\)/);
    assert.match(guideTopicText("guide:selectors", "darwin"), /Playwright-compatible selector subset/);
    assert.match(guideTopicText("guide:popups", "darwin"), /acceptDialog/);
  } finally {
    setGuideTopicsDir(undefined);
  }
});

test("help: guide names print the topic; other names still go to the SDK's help", () => {
  const calls = [];
  const target = { help: (...n) => (calls.push(n), "sdk") };
  installHelpAliases(target);
  const logged = [];
  const log = console.log;
  console.log = (...a) => logged.push(a.join(" "));
  try {
    setGuideTopicsDir(undefined);
    assert.equal(target.help("guide"), undefined);
    assert.match(logged[0], /No guide topics in this BrowserTwin version/);
    assert.equal(target.help("page.click"), "sdk");
    assert.equal(target.help("guidebook"), "sdk", "only guide / guide:<topic>");
    assert.deepEqual(calls, [["Page.click"], ["guidebook"]]);
  } finally {
    console.log = log;
  }
});
