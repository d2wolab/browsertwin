// Shared golden helpers.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const GOLDEN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "golden");
export const GOLDEN_PAGES = ["basic", "forms", "structure", "links", "aria", "frames", "shadow", "text", "viewport", "app"];

export function loadCompat(name) {
  return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, "compat", `${name}.json`), "utf8"));
}
export function loadApc(name) {
  return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, "apc", `${name}.json`), "utf8"));
}

/** Test-only: emulate the golden's viewport ("WxH") so layout and only_within_viewport match. */
export async function emulateViewport(cdp, sessionId, title) {
  const m = /^(\d+)x(\d+)$/.exec(title || "");
  if (!m) return null;
  const width = Number(m[1]), height = Number(m[2]);
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
  return { width, height };
}

/** Replaces a concrete port with the golden placeholder. */
export function portless(text, port) {
  return text.replaceAll(`:${port}`, ":__PORT__");
}
