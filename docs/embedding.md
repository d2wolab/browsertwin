# Embedding the engine in another app

This page is for apps that ship the BrowserTwin engine (daemon + `btwin` + SDK + the extension's
page layer) together with their own UI. It lists the options an embedding app sets and the
integration channel it uses. The wire format of that channel (socket, token, framing, JSON-RPC)
is in [hostapi.md](hostapi.md).

**All defaults are unchanged.** Nothing below changes behaviour unless it is turned on. An engine
started without any of these options runs exactly like the standalone BrowserTwin.

## 1. Options for the embedding app

| Option | How to set it | Default | Effect |
|---|---|---|---|
| Turn off BrowserTwin's UI | `WWT_DISPLAY=0`, daemon `--no-display`, settings file `WWT_DISPLAY: "0"` | on | §2 |
| Turn off or change the give-back shortcut | `WWT_TOGGLE_SHORTCUT=off` or a key such as `Ctrl+Shift+U`, daemon `--toggle-shortcut=…`, settings file | `Ctrl+Shift+Y` (macOS ⌘⇧Y) | §1.2 |
| Turn off updates | `WWT_UPDATES=0`, install with `install.mjs install --updates off` (`install.json` `"updates": "off"`), settings file `WWT_UPDATES: "0"` | on | §1.3 |
| Data folder | `WWT_DATA_ROOT=<folder>` | `BrowserTwin` in the user's app data folder | Profiles, locks, socket token, settings file and the shortcut-patched extension copy all live under it |
| Server name | `btwin --server-name=<name>`, daemon `--server-name=<name>` | `default` | Socket (pipe) name. Different names run separate daemons |
| Language | `WWT_UI_LANG=ko` and 11 others | OS language | Page layer and tab group titles |
| Profile | `WWT_PROFILE=<id>`, daemon `--profile=<id>` | `default` | Default profile |

- `WWT_` and `BTWIN_` prefixes are equivalent (`BTWIN_DISPLAY=0` = `WWT_DISPLAY=0`).
- **Settings file**: `<data folder>/daemon-settings.json`, key `env`. Use it when passing
  environment variables is awkward. Environment variables win over the file. Keys and values that
  are not allowed are ignored and logged.

  ```json
  {"schema":1,"env":{"WWT_DISPLAY":"0","WWT_TOGGLE_SHORTCUT":"off","WWT_UPDATES":"0"}}
  ```

- The daemon starts on the first `btwin` call and inherits the environment of that call. So
  environment variables the embedding app passes to `btwin` (or the SDK) reach the daemon.

### 1.1 Turning off BrowserTwin's UI

See §2.

### 1.2 Give-back shortcut

- Chrome reads extension shortcuts only from the manifest (`commands.*.suggested_key`); scripts
  cannot change them (only a person can, at chrome://extensions/shortcuts).
- With this option the daemon makes a copy of the extension in `<data folder>/extension-shortcut/`
  and changes only that copy's manifest. Every other file is byte-identical. The copy is rebuilt
  when the original changes.
- `off`: the command stays, without a key. The toolbar icon still hands control over and back.
  If an old key is still bound in a profile, the daemon ignores it.
- Other keys: exactly one of Ctrl or Alt (`Command` and `MacCtrl` on macOS only), Shift optional,
  plus one of A–Z, 0–9, F1–F12, Comma, Period, Home, End, PageUp, PageDown, Space, Insert,
  Delete or an arrow key. On macOS Chrome reads `Ctrl` as ⌘.
- Keys Chrome does not accept (for example `Shift+Y`, `Ctrl+Alt+Y`) are rejected and the default
  key stays. The extension always loads.
- The page layer's "press … when you are done" text and the toolbar tooltip follow the key.
- Chrome remembers the key of a profile that has used the extension before. After starting
  Chrome the daemon reads the current key (`chrome.commands.getAll`); if it differs from the
  option, it removes and re-adds the extension once so Chrome reads the manifest again. The result
  is logged (`toggle shortcut is …`).
- If another extension already uses the key, Chrome does not assign it; the log says `is NOT`.
- With this option, a key a person set at chrome://extensions/shortcuts returns to the option's
  key on every start.
- The shortcut works only inside the engine's Chrome windows (it is not a global hotkey).

### 1.3 Turning off updates

- `btwin upgrade` (and `--check`) then downloads and installs nothing. It prints
  `Updates are off (…): the app that ships this engine manages its version. Nothing was installed`
  and exits 0, so an agent that calls `btwin upgrade` does not see a failure.
- The engine has no background update check. Updates happen only through `btwin upgrade` and the
  tray app's Update button (which calls `btwin upgrade`), so this one option stops both.
- The embedding app installs the engine at a fixed version in its own folder
  (`BTWIN_INSTALL_ROOT`) and replaces it through its own updater.

## 2. Engine without BrowserTwin's UI

Turned off:

- the in-page bar (hand over, give back and stop buttons, the folded dot)
- the in-page "asked of you" card (the message an agent left with `handOff(message)`)
- the OS notification on hand-over (shown when no app is subscribed)
- the input-shield notice ("The agent is working … press Take over"; there is no bar button to point at)
- the tray app's floating bar and tray waiting signal: `bar.poll` answers carry `display: false`,
  and the BrowserTwin tray app then draws no bar and shows no waiting state

Kept (they belong to the engine and show the person who is in control; they are a safety feature):

- the page edge highlight and the agent pointer with its short caption
- the input shield (keeps the person's input off the page while the agent is acting)
- the toolbar icon (click to hand over or give back) and tab groups
- the confirmation flow of `WWT_BAR_CONFIRM` when that engine option is on: instead of the bar,
  the embedding app draws `bar.poll`'s `confirm`

The engine works without any UI. Hand over, give back and stop work end to end through the
channel in §3 (tested by `packages/daemon/test/embed-channel.test.mjs`).

## 3. Integration channel (`hostapi/1`)

The embedding app uses this channel to draw the "asked of you" card, give-back, stop and messages
in its own style. BrowserTwin's own floating bar uses the same channel.

### 3.1 Connecting

- [hostapi.md](hostapi.md) §1: connect to the socket (pipe) of the server name and say hello with
  the token from the data folder (`client: "hostapi"`).
- TypeScript reference client: `@wwt/hostapi-client` (`HostApiClient.connect({ serverName })`).

### 3.2 `bar.poll`: long polling

```text
r = call("bar.poll", {})                                // current state, at once
loop:
  draw(r)
  r = call("bar.poll", { seq: r.seq, waitMs: 8000 })   // answers on change, or after 8 s with the same seq
```

Answer `{ seq, spaces, messages, agent, display? }`:

| Key | Meaning |
|---|---|
| `seq` | Grows on every change. Pass it back in the next call |
| `spaces` | `BarSpace[]` (§3.3) |
| `messages` | Messages exchanged with the person (last 30, oldest first). Person messages the agent has read carry `readAt` |
| `agent` | `{ listening, since? }`: whether the agent is waiting for a message from the person (`btwin listen`) |
| `display` | `false` only when the engine runs without BrowserTwin's UI. Absent means on |

### 3.3 `BarSpace`

Always present: `id`, `name`, `createdBy` (`agent` or `user`), `ownership` (`agent` = the agent
is acting, `agentDelegatedToUser` = the person's turn, `user` = the person's window), `stateText`,
`profileId`, `extension` (`connected` or `missing`), `activity` (recent activity lines, at most 12).

Present only when set:

| Key | Meaning |
|---|---|
| `handOff` | `{ message, url?, nowUrl? }`: what the agent said when it handed over. Only during the person's turn |
| `label` | Name the person gave the space (`spaces.rename`) |
| `window`, `windows` | Chrome window placement (per window: the space's tabs, which are the agent's). Read every 250 ms while the app has asked within the last 5 s |
| `pid` | Browser process of that Chrome |
| `caller` | App that ran the agent script (for example "Claude Code") |
| `confirm`, `popups`, `waiting` | Engine options, off by default (`WWT_BAR_CONFIRM`, `WWT_BAR_POPUPS`, `WWT_BAR_WAITING`). Types in `packages/protocol/src/bar.ts` |

### 3.4 Actions

| To | Call | Notes |
|---|---|---|
| Let the person take over | `ownership.takeOver { spaceId, bar: true }` | `bar: true` counts as the window button |
| Give back | `ownership.giveBack { spaceId, bar: true }` | Answer `{ ownership, waiters }`. A waiting agent continues |
| Acknowledge a give-back | `control.ack { spaceId }` | Clears `resumePending` |
| Stop | `task.stop { spaceId }` | Stops the agent's work and gives the person the turn. Works without the extension |
| Bring the window to front | `window.show { spaceId }` | The only call that brings a window to the front |
| Send the person's message | `channel.post { body, to?, spaceId? }` | The sender is always `user` |
| Answer a confirmation | `bar.confirm { spaceId, id, answer: "approve"\|"cancel" }` | Accepted only between `readyAt` and `expiresAt`. Never approved automatically. `NOT_AVAILABLE` (-32014) when the option is off |
| Turn off the popup line for a site | `bar.popupsOff { spaceId, site, off }` | Closes nothing |
| Go to that window | `bar.focusWindow { spaceId, windowId }` | Only on the person's click |

Notifications (after `spaces.subscribe`): `control.changed`, `control.returned` (`by`, `waiters`),
`space.changed` and others. Order guarantees are in [hostapi.md](hostapi.md) §5.

Error codes are fixed in `HOSTAPI_ERROR` (`packages/protocol/src/hostapi.ts`), for example
`SPACE_NOT_FOUND` for an unknown space and `NOT_AVAILABLE` for a feature that is off.

### 3.5 Compatibility promise

- Keys and methods in the tables above keep their meaning and are not removed. New keys may be
  added; apps ignore keys they do not know.
- An incompatible change gets a new version (`hostapi/2`), and both are accepted for a while.
- `packages/daemon/test/embed-channel.test.mjs` compares the documented keys with real answers.
  A key in an answer that is not documented fails the test.

## 4. Two engines on one computer

When the BrowserTwin tray app's engine and an embedded engine run at the same time, give them
different values for both:

- `WWT_DATA_ROOT`: profiles (Chrome user data), profile locks, token, settings file, extension
  copy, logs
- `--server-name`: socket (pipe) name

**Both must differ.** On Windows the pipe name depends only on the user and the server name, not
on the data folder. On macOS and Linux a long data folder path falls back to a socket under
`/tmp` named after the server name. So the same server name collides even with different data
folders.

Test: `test/integration/embed-two-engines.mjs` (headless, 127.0.0.1).

## 5. Known limits

- Concurrent downloads while typing like a person are a known limit.
- Bundle size, code signing (Windows and macOS) and update responsibility of an embedding app are
  not settled yet. Open an issue if you are planning an embedding.
