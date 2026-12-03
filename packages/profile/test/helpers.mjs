import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { FileProfileStore } from "../dist/index.js";

/** Fresh temp data root. The store is always given this root explicitly, never the real one. */
export function tempRoot(label = "p") {
  const base = mkdtempSync(join(tmpdir(), `wwt-profile-${label}-`));
  const root = join(base, "wwt-lite");
  mkdirSync(root);
  return { base, root, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

export function makeStore(root, extra = {}) {
  return new FileProfileStore({
    platform: { platform: process.platform, env: { WWT_DATA_ROOT: root }, homedir: homedir(), username: "tester" },
    secure: () => {},
    isInUse: () => false,
    ...extra,
  });
}

/** Writes a fake source browser user-data folder with secrets that must never be copied. */
export function fakeSource(userData, { running = false } = {}) {
  const def = join(userData, "Default");
  mkdirSync(join(def, "Extensions", "a".repeat(32), "1.0"), { recursive: true });
  mkdirSync(join(def, "Extensions", "b".repeat(32), "2.0"), { recursive: true });
  mkdirSync(join(def, "Network"), { recursive: true });
  writeFileSync(join(def, "Extensions", "a".repeat(32), "1.0", "manifest.json"), "{}");
  writeFileSync(join(def, "Bookmarks"), JSON.stringify({ roots: { bookmark_bar: { children: [{ name: "x", url: "https://example.com/" }] } } }));
  writeFileSync(
    join(def, "Preferences"),
    JSON.stringify({
      intl: { accept_languages: "ko,en" },
      webkit: { webprefs: { default_font_size: 18 } },
      homepage: "https://protected.example/",
      sync: { token: "SECRET-SYNC-TOKEN" },
      account_info: [{ email: "secret@example.com", gaia: "SECRET-GAIA" }],
      extensions: { settings: { ["a".repeat(32)]: { from_webstore: true }, ["b".repeat(32)]: { from_webstore: false } } },
    }),
  );
  writeFileSync(join(def, "Cookies"), "SECRET-COOKIE-VALUE");
  writeFileSync(join(def, "Network", "Cookies"), "SECRET-COOKIE-VALUE");
  writeFileSync(join(def, "Login Data"), "SECRET-PASSWORD");
  writeFileSync(join(def, "Login Data For Account"), "SECRET-PASSWORD");
  writeFileSync(join(def, "Web Data"), "SECRET-TOKEN");
  writeFileSync(join(def, "History"), "history-bytes");
  writeFileSync(join(userData, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: "SECRET-KEY" }, profile: { last_used: "Default", info_cache: { Default: { gaia_id: "SECRET-GAIA", user_name: "secret@example.com" } } } }));
  if (running) writeFileSync(join(userData, "RUNNING"), "1");
}

/** Every file under `dir` (relative paths). */
export function walk(dir, base = dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else out.push(p.slice(base.length + 1));
  }
  return out;
}

export { existsSync, readFileSync, statSync };
