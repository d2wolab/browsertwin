// UI words: one table per language, English fallback.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { LANGS, load } = await import(pathToFileURL(join(repo, "scripts", "make-i18n.mjs")).href);
const { uiText, matchUiLang, UI_LANGS } = await import(pathToFileURL(join(repo, "packages", "protocol", "dist", "index.js")).href);

test("i18n: twelve languages, English complete, no unknown keys, same placeholders", () => {
  assert.deepEqual(LANGS, ["en", "ko", "ja", "zh-Hans", "zh-Hant", "es", "de", "fr", "pt-BR", "vi", "th", "id"]);
  assert.deepEqual([...UI_LANGS], LANGS);
  const { tables, keys } = load(); // throws on unknown keys or placeholder mismatch
  assert.ok(keys.length > 100);
  for (const l of LANGS) assert.ok(tables[l]._name, `${l} has a display name`);
});

test("i18n: generated copies are up to date", () => {
  execFileSync(process.execPath, [join(repo, "scripts", "make-i18n.mjs"), "--check"], { stdio: "pipe" });
});

test("i18n: a word a language lacks falls back to English; values fill in", () => {
  const ext = readFileSync(join(repo, "packages", "extension", "ext", "i18n.js"), "utf8");
  const ctx = {};
  vm.runInNewContext(ext.replace("globalThis", "this"), ctx);
  assert.equal(ctx.__wwtI18n.ko["bar.take"], "직접 하기");
  // uiText with an unknown language and with a key the table lacks
  assert.equal(uiText("xx", "bar.stop"), "Stop");
  assert.equal(uiText("ko", "group.agent", { name: "운영자" }), "운영자 · AI");
  assert.equal(uiText("ja", "group.user", { name: "A" }), "A · 自分");
  const fake = { ...ctx.__wwtI18n.de };
  delete fake["bar.cancel"];
  assert.equal(fake["bar.cancel"] ?? ctx.__wwtI18n.en["bar.cancel"], "Cancel");
});

test("i18n: locales map to our languages", () => {
  assert.equal(matchUiLang("ko_KR.UTF-8"), "ko");
  assert.equal(matchUiLang("zh-TW"), "zh-Hant");
  assert.equal(matchUiLang("zh_CN"), "zh-Hans");
  assert.equal(matchUiLang("pt-PT"), "pt-BR");
  assert.equal(matchUiLang("in"), "id");
  assert.equal(matchUiLang("C"), undefined);
  assert.equal(matchUiLang("sv-SE"), undefined);
});

test("i18n: short words stay short (control bar, card badges and menu fit one line)", () => {
  const { tables } = load();
  const limit = { "bar.take": 18, "bar.give": 18, "bar.stop": 14, "bar.cancel": 12, "bar.agent": 24, "bar.user": 24, "bar.wait": 16, "menu.restart": 28, "menu.update": 30, "set.stall.observe": 12 };
  for (const l of LANGS) for (const [k, max] of Object.entries(limit)) {
    const v = tables[l][k] ?? tables.en[k];
    assert.ok([...v].length <= max, `${l} ${k} "${v}" is ${[...v].length} > ${max}`);
  }
});
