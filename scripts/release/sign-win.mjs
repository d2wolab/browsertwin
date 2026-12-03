/**
 * Windows Authenticode signing hook. OFF by default: Windows builds ship unsigned
 * for now (no paid certificate yet). It runs only when the environment
 * names a certificate:
 *
 *   WWT_WIN_SIGN_CERT_SHA1   SHA-1 thumbprint of a code signing certificate in the user's store
 *   WWT_WIN_SIGNTOOL         path to signtool.exe (default: `signtool` on PATH)
 *   WWT_WIN_TIMESTAMP_URL    RFC 3161 timestamp server (default http://timestamp.digicert.com)
 *
 * It signs the bundle's .exe files before `wwt-bundle.json` is written (build-bundle.mjs), so the
 * installer's hash check sees the signed files. The Inno Setup output can be signed with the same
 * function (build-installer-win.mjs).
 *
 * @module
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Signing settings from the environment, or undefined (unsigned build, the default). */
export function winSignConfig(env = process.env) {
  const cert = (env.WWT_WIN_SIGN_CERT_SHA1 || "").trim();
  if (!cert) return undefined;
  if (!/^[0-9A-Fa-f]{40}$/.test(cert)) throw new Error("WWT_WIN_SIGN_CERT_SHA1 must be a 40-hex certificate thumbprint");
  return { cert, signtool: env.WWT_WIN_SIGNTOOL || "signtool", timestampUrl: env.WWT_WIN_TIMESTAMP_URL || "http://timestamp.digicert.com" };
}

/** Signs files with signtool. Returns the files signed ([] when signing is off). */
export function signFilesWin(files, config = winSignConfig()) {
  if (!config) return [];
  const list = files.filter((f) => existsSync(f));
  if (list.length === 0) return [];
  const r = spawnSync(config.signtool, ["sign", "/sha1", config.cert, "/fd", "sha256", "/tr", config.timestampUrl, "/td", "sha256", ...list], { stdio: "inherit", windowsHide: true });
  if (r.error) throw new Error(`signtool: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`signtool failed (exit ${r.status})`);
  return list;
}

/** The executables of a Windows bundle. */
export function winSignTargets(bundleDir) {
  return ["btwin.exe", "wwt-browserd.exe", join("node", "node.exe"), join("menubar", "wwt-lite-menubar.exe")].map((p) => join(bundleDir, p));
}
