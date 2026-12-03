# Changelog

All notable changes to BrowserTwin (formerly wwt-lite) releases. Dates are UTC. Versions follow `major.minor.patch`.

## [Unreleased]

### Security
- Signed updates: releases carry `SHA256SUMS.sig` (RSA, release key); `install.sh`, `install.ps1` and
  `btwin upgrade` verify it with the built-in public keys, then the archive's SHA-256, then (macOS) the
  Apple Team ID of the programs, before anything runs. A local folder / share / `file://` works as the
  download location with the same checks (offline installs). Unsigned `latest.json` / bundle-folder
  upgrades are development-only. `http://localhost:x@host` no longer passes as a loopback address.
- The installer refuses a bundle whose `wwt-bundle.json` lists no files, leaves the bundle, or misses
  a file that is in the folder.

### Fixed
- macOS: uninstalling deleted the dedicated Chrome profiles (sign-ins), settings and logs even with
  retention `keep`, because program and data share one folder there; it now removes only the program
  files. Deleting the data needs `--purge` (`-Purge`) and typing `delete` (or `--yes`); retention
  `deleteOnUninstall` asks the same way. `install.sh --uninstall` refuses the 0.1.0-beta.1 uninstaller
  (update first). Windows was not affected.

### Changed (rename)
- wwt-lite is now BrowserTwin; the command is `btwin`, and `wwt-browser` keeps working as a second name
  of the same program. Folders, agent skill (`btwin`), menu bar app (`BrowserTwin.app`) and download
  names (`btwin-…`, with copies under the old `wwt-lite-…` names) follow. The first install or upgrade
  moves an existing install to the new folders and keeps the dedicated Chrome profile and its sign-ins.
- Environment variables `BTWIN_*`; every `WWT_*` variable is still read (`BTWIN_` wins).

### Added
- After `task.handOff()`, and when `task.waitForControl()` times out, the output says that the user has
  control, not to take it back, to tell the user what to do and end the round, and to continue with
  `takeOverTaskSpace(<id>)` once the user says they are done; a different goal may go on in a new task
  space meanwhile.
- Agent skill: how to check whether the user still has control, how long to wait (by default not at
  all; at most one short `waitForControl` with a timeout), and which task space to use for other goals
  during a hand-off.

- `help("handOff")` and other short names resolve to the public entry (`TaskSpace.handOff`).
- `task.waitForControl({ onTimeout: "return" })` returns `{ control, ownership, spaceId }` instead of
  throwing; the timeout error itself now names the current ownership and what to do.
- Save paths (`page.screenshot({ path })`, `page.fetch(url, { saveAs })`, `page.setInputFiles`,
  `fileChooser.setFiles`, `download.saveAs`) accept `~/...` and paths relative to the folder
  `btwin` was run from.

### Changed
- The agent skill starts with a short list of rules: a hand-off pauses one goal (other goals go on in
  new task spaces), never take control back on your own, use absolute file paths, wait for the title
  or content after `goto` (`waitUntil: "networkidle"` or a wait for the element), `help()` names.
- The usage guide (`btwin skill`) names itself "btwin usage guide" on its first line.
- The agent skill's description and its hand-off section describe the dedicated Chrome profile and
  the hand-off steps more precisely.

### Fixed
-

### Security
-

<!--
Template for a release:

## [0.1.0] - 2026-MM-DD

### Added
- ...

Assets: wwt-lite-mac-arm64.tar.gz, wwt-lite-win-x64.zip, SHA256SUMS, VERSION, install.sh, install.ps1
-->
