/**
 * Writes the release keys and the Apple Team ID (packaging/keys/release-keys.json) into the one-line
 * install scripts, between their `# BEGIN RELEASE KEYS` / `# END RELEASE KEYS` lines.
 * @module
 */
import { describeKey } from "./release-keys.mjs";

const BLOCK = /^([ \t]*)# BEGIN RELEASE KEYS\r?\n[\s\S]*?^([ \t]*)# END RELEASE KEYS$/m;

/** Replaces the block's inside with `lines`; `indent` false keeps them in column 0 (heredocs). */
function fill(text, lines, file, indent) {
  const m = BLOCK.exec(text);
  if (!m) throw new Error(`${file}: no "# BEGIN RELEASE KEYS" / "# END RELEASE KEYS" block`);
  const inner = lines.map((l) => (indent ? m[1] + l : l));
  const block = [`${m[1]}# BEGIN RELEASE KEYS`, ...inner, `${m[2]}# END RELEASE KEYS`].join("\n");
  return text.replace(BLOCK, () => block); // a function: "$1" in the keys block is not a group reference
}

/** install.sh with the keys (one heredoc per key) and the Team ID. */
export function renderInstallSh(text, keys) {
  if (!text.includes('WWT_MAC_TEAM_ID="@@MAC_TEAM_ID@@"')) throw new Error("install.sh: no WWT_MAC_TEAM_ID placeholder");
  const lines = keys.keys.flatMap((k) => {
    const d = describeKey(k.pem);
    return [`cat > "$1/key-${d.id}.pem" <<'WWT_KEY'`, ...d.pem.split("\n"), "WWT_KEY"];
  });
  return fill(text, lines, "install.sh", false).replace('WWT_MAC_TEAM_ID="@@MAC_TEAM_ID@@"', () => `WWT_MAC_TEAM_ID="${keys.macTeamId ?? ""}"`);
}

const PS1_DEFAULT_BASE = /^([ \t]*\$DefaultBase = )'[^']*'$/m;

/**
 * install.ps1 with the keys as `@{ id; n; e }` entries (RSA modulus and exponent, base64).
 * `options.base`: the download folder the script uses when run with no -Base (a Windows-only
 * release: `https://github.com/<repo>/releases/download/<tag>`). `btwin upgrade` still looks at
 * the latest release later ($DefaultUpdateBase).
 * @param {string} text
 * @param {{keys: {pem: string}[]}} keys
 * @param {{base?: string}} [options]
 */
export function renderInstallPs1(text, keys, options = {}) {
  const lines = keys.keys.map((k) => {
    const d = describeKey(k.pem);
    return `@{ id = '${d.id}'; n = '${d.n}'; e = '${d.e}' }`;
  });
  let out = fill(text, lines, "install.ps1", true);
  if (options.base) {
    const base = checkOnelineBase(options.base);
    if (!PS1_DEFAULT_BASE.test(out)) throw new Error("install.ps1: no $DefaultBase line");
    out = out.replace(PS1_DEFAULT_BASE, (_, head) => `${head}'${base}'`);
  }
  return out;
}

/** A default download folder for the scripts: https, no quotes or user info, no trailing slash. */
export function checkOnelineBase(text) {
  const u = new URL(text);
  if (u.protocol !== "https:" || u.username || u.password || /['"`$\s]/.test(text)) throw new Error(`release base must be a plain https:// URL (got ${text})`);
  return text.replace(/\/+$/, "");
}
