#!/usr/bin/env node
/**
 * Builds the menu bar app and lays it out for a bundle:
 *
 *   node scripts/release/build-menubar.mjs [--out <dir>] [--skip-cargo]
 *
 * - `cargo build --release` in `apps/menubar` (Tauri 2; no tauri-cli, no npm packages);
 * - macOS: `<out>/BrowserTwin.app` (Info.plist with LSUIElement = no Dock icon, icon.icns made with
 *   `iconutil`), signed ad hoc so the bundle manifest hash stays stable (the pkg step re-signs);
 * - Windows: `<out>/wwt-lite-menubar.exe` (not built or run on Windows yet).
 *
 * - `<out>/THIRD_PARTY_CRATES.txt`: the Rust crates compiled in, with their licenses (`cargo metadata`).
 *
 * `build-bundle.mjs --with-menubar` calls this with `<bundle>/menubar`.
 *
 * @module
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildRoot, parseArgs, productVersion, repoRoot } from "./lib.mjs";

export const MENUBAR_DIR = join(repoRoot, "apps", "menubar");
export const MENUBAR_APP = "BrowserTwin.app";
export const MENUBAR_EXE = "wwt-lite-menubar";

function run(cmd, args, opts = {}) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} failed (exit ${r.status})`);
}

function infoPlist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>ko</string>
  <key>CFBundleDisplayName</key><string>BrowserTwin</string>
  <key>CFBundleExecutable</key><string>${MENUBAR_EXE}</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundleIdentifier</key><string>com.d2wolab.wwt-lite.menubar</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>BrowserTwin</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version.split("-")[0]}</string>
  <key>CFBundleVersion</key><string>${version.split("-")[0]}</string>
  <key>WWTProductVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
}

/** Crates in the release build of the app (normal dependencies, this target), with licenses. */
function crateNotices() {
  const r = spawnSync("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", hostTriple()], { cwd: MENUBAR_DIR, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`cargo metadata failed: ${r.stderr}`);
  const meta = JSON.parse(r.stdout);
  const byId = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const seen = new Set();
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const d of nodes.get(id)?.deps ?? []) if (d.dep_kinds.some((k) => k.kind === null)) visit(d.pkg);
  };
  visit(meta.resolve.root);
  const lines = [...seen].map((id) => byId.get(id)).filter((p) => p && p.source).map((p) => `${p.name} ${p.version}  ${p.license ?? "see crate"}  ${p.repository ?? ""}`.trim()).sort();
  return `BrowserTwin menu bar app: third-party Rust crates (${lines.length})\nEach crate's license text is in its source package on crates.io.\n\n${lines.join("\n")}\n`;
}

function hostTriple() {
  const r = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  return /host: (\S+)/.exec(r.stdout ?? "")?.[1] ?? "";
}

/** `icon.png` (512) → `icon.icns` with sips + iconutil. */
function makeIcns(png, icns) {
  const set = join(buildRoot, "menubar", "icon.iconset");
  rmSync(set, { recursive: true, force: true });
  mkdirSync(set, { recursive: true });
  for (const size of [16, 32, 128, 256]) {
    run("sips", ["-z", String(size), String(size), png, "--out", join(set, `icon_${size}x${size}.png`)], { stdio: "ignore" });
    run("sips", ["-z", String(size * 2), String(size * 2), png, "--out", join(set, `icon_${size}x${size}@2x.png`)], { stdio: "ignore" });
  }
  copyFileSync(png, join(set, "icon_512x512.png"));
  run("iconutil", ["-c", "icns", set, "-o", icns]);
}

/**
 * @param {{out?: string, skipCargo?: boolean, version?: string}} [o]
 * @returns {{path: string}} the `.app` folder (macOS) or the `.exe` (Windows)
 */
export function buildMenubar(o = {}) {
  const out = o.out ?? join(buildRoot, "menubar", "out");
  const version = o.version ?? productVersion();
  // Windows: tauri-build embeds icons/icon.ico into the .exe and fails without it.
  if (process.platform === "win32" && !existsSync(join(MENUBAR_DIR, "icons", "icon.ico"))) {
    throw new Error("apps/menubar/icons/icon.ico is missing: run node apps/menubar/scripts/gen-icons.mjs");
  }
  if (!o.skipCargo) {
    const cargo = spawnSync("cargo", ["--version"], { encoding: "utf8" });
    if (cargo.status !== 0) throw new Error("the menu bar app needs Rust (cargo) to build: https://rustup.rs");
    run("cargo", ["build", "--release", "--locked"], { cwd: MENUBAR_DIR });
  }
  const exe = process.platform === "win32" ? `${MENUBAR_EXE}.exe` : MENUBAR_EXE;
  const built = join(MENUBAR_DIR, "target", "release", exe);
  if (!existsSync(built)) throw new Error(`menu bar app not built: ${built}`);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "THIRD_PARTY_CRATES.txt"), crateNotices());
  if (process.platform === "win32") {
    const dest = join(out, exe);
    copyFileSync(built, dest);
    return { path: dest };
  }
  if (process.platform !== "darwin") throw new Error("the menu bar app is packaged for macOS and Windows");
  const app = join(out, MENUBAR_APP);
  rmSync(app, { recursive: true, force: true });
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(app, "Contents", "Resources"), { recursive: true });
  copyFileSync(built, join(app, "Contents", "MacOS", MENUBAR_EXE));
  chmodSync(join(app, "Contents", "MacOS", MENUBAR_EXE), 0o755);
  writeFileSync(join(app, "Contents", "Info.plist"), infoPlist(version));
  makeIcns(join(MENUBAR_DIR, "icons", "icon.png"), join(app, "Contents", "Resources", "icon.icns"));
  run("codesign", ["--force", "--sign", "-", app]);
  return { path: app };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = parseArgs(process.argv.slice(2), ["skip-cargo"]);
  const r = buildMenubar({ out: a.out, skipCargo: a.skipCargo === true });
  console.log(`menu bar app: ${r.path}`);
}
