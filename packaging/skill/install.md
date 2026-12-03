# Install or upgrade BrowserTwin

Read this file only when `btwin` is not found, when `btwin skill` reports an unknown command, or when the user asks to install BrowserTwin. For day-to-day browser work, run `btwin skill` and follow its output.

BrowserTwin is a command-line tool plus a background service. There is no separate app to open.

## Install

Ask the user for approval before installing anything.

- Windows: run the installer `wwt-lite-setup.exe` (per-user install, no administrator rights). Open a new terminal afterwards so the updated PATH is visible.
- macOS: open the `.pkg` for the machine (Apple silicon: arm64, Intel: x64) and follow the steps. Open a new terminal afterwards.
- Unpacked folder (no installer): run `node/node install/install.mjs install` from the unpacked folder with the bundled Node (`node\node.exe` on Windows). It copies the files to the per-user install folder, installs this skill, and can add the command to the PATH (`--add-path`).

Confirm the installation:

```bash
btwin --version
btwin skill
```

## Upgrade

```bash
btwin upgrade
```

Run it only with the user's approval. Run `btwin skill` again afterwards.

## First run

Offer `btwin setup` (the sign-in helper; the menu bar app has the same helper in its menu). The user picks the sites, signs in to each one themselves in the dedicated Chrome window that opens, and marks the ones they finished. The user must run it in their own terminal, because it asks questions. Wait for the user to say they are done before continuing.

## After that, return to the original task

Run `btwin skill` and follow its output.
