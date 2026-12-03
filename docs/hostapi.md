# Host API (`hostapi/1`)

The host API lets another app on the same computer connect to the BrowserTwin daemon
(`wwt-browserd`), subscribe to task space state, receive the screen of each space's window,
operate it a little, and bring windows to the front. It has no app-specific concepts. This page
is enough to write a client in any language.

- TypeScript reference client: `packages/hostapi-client`
- Viewer for manual checks: `tools/viewer`
- Types (source of truth): `packages/protocol/src/hostapi.ts`, `ipc.ts`, `paths.ts`
- Options for apps that embed the engine: [embedding.md](embedding.md)

Versioning: `hostapi/1` only **adds** fields and methods. Clients must ignore fields and
notifications they do not know.

## 1. Connecting

### 1.1 Finding the socket

No TCP port is opened. The API shares the CLI's local socket.

- **Server name** `server`: default `default`, pattern `^[a-z0-9][a-z0-9-]{0,63}$`. Same as the
  CLI's `--server-name`.
- **User hash** `userHash` = first 12 hex characters of `sha256(lower(username + "\0" + homedir))`.
  `username` is the OS login name (Node `os.userInfo().username`, Rust `whoami::username()`),
  `homedir` the absolute home folder path.
- **Windows**: named pipe `\\.\pipe\wwt-lite-<userHash>-<server>`.
- **macOS / Linux**: `<dataRoot>/run/<server>.sock`. If that path is longer than 103 bytes
  (UTF-8), `/tmp/wwt-lite-<userHash>/<server>.sock`.
- **Data root** `dataRoot`: `BTWIN_DATA_ROOT` or `WWT_DATA_ROOT` if set; otherwise
  `%LOCALAPPDATA%\BrowserTwin` on Windows and `~/Library/Application Support/BrowserTwin` on macOS.

### 1.2 Token

- File `<dataRoot>/run/<server>.token`: one line of 64 hex characters. Trim whitespace.
- The daemon writes a new token on every start. Only the current OS user can read it
  (Windows ACL, macOS mode 0600).
- Read the file again when reconnecting.

### 1.3 When the daemon is not running

If connecting fails or the token file is missing, the daemon is off. Running `btwin` once with any
command starts it, for example `btwin nodejs -e "0"`. The TypeScript client does this with
`connectOrLaunch` from `@wwt/cli`: it starts the daemon detached and retries the connection every
10 ms for up to 15 s.

### 1.4 Framing

Every message on the socket is a frame:

```
[u8 kind][u32 little-endian length][payload: length bytes]
kind 0x4A ('J') = one UTF-8 JSON value
kind 0x42 ('B') = binary (screen frame)
```

- Maximum length is 65 MiB. An unknown kind closes the connection.
- Clients send JSON frames only.

### 1.5 Hello

The first frame must be:

```json
{"type":"hello","proto":"wwt-ipc/1","token":"<token>","client":"hostapi","version":"<your app version>"}
```

- **Success**: `{"type":"welcome","proto":"wwt-ipc/1","daemonPid":1234,"version":"…"}`. All
  following JSON frames are JSON-RPC 2.0.
- **Failure**: `{"type":"error","code":"AUTH"|"PROTO","message":"…"}`, then the socket closes.

## 2. JSON-RPC

- **Request**: `{"jsonrpc":"2.0","id":<number|string>,"method":"…","params":{…}}`.
  - `params` is an object or omitted.
  - Batches (arrays) are not supported.
  - Client notifications (no `id`) are ignored.
  - Responses may arrive out of order; match them by `id`.
- **Response**: `{"jsonrpc":"2.0","id":…,"result":{…}}` or
  `{"jsonrpc":"2.0","id":…,"error":{"code":…,"message":"…","data"?:…}}`.
- **Notification** (daemon to app, no `id`): `{"jsonrpc":"2.0","method":"…","params":{…}}`.

Error codes:

| Code | Meaning |
|---|---|
| -32700 / -32600 / -32601 / -32602 / -32603 | JSON-RPC standard (parse, request, method not found, params, internal) |
| -32010 | `SPACE_NOT_FOUND` |
| -32011 | `TARGET_NOT_FOUND` |
| -32012 | `STREAM_NOT_FOUND` |
| -32013 | `STREAM_LIMIT`: more than 32 streams in total |
| -32014 | `NOT_AVAILABLE`: not possible right now, e.g. no extension, input before the first frame, Chrome closed, feature off |
| -32015 | `PROFILE_NOT_FOUND` |
| -32016 | `PROFILE_IN_USE` |

## 3. Types

`HostSpace`:

```jsonc
{
  "id": 3,                          // space id (integer)
  "name": "Task",
  "createdBy": "agent" | "user",    // user = a window the person opened
  "ownership": "agent" | "agentDelegatedToUser" | "user",
  "reason": "manual_takeover",      // reason key while ownership is agentDelegatedToUser
  "stateText": "Sign-in needed: …", // progress text the agent set (setAgentTaskState)
  "resumePending": false,           // §5
  "profileId": "default",
  "tabs": [{"targetId":"…","index":0,"url":"…","title":"…","openerId"?:"…"}],
  "activeTargetId": "…",            // logical active tab the agent works on
  "realActiveTargetId": "…",        // tab actually visible in the window = the streamed tab
  "minimized": false,               // known only for streamed spaces; minimized windows send no frames
  "label": "Check admin orders",    // (only when set) name the person gave it in an app (spaces.rename); name stays the agent's
  "caller": "Claude Code"           // (only when known) app that ran the script that opened this space, see §4
}
```

`ownership`:

- `agent`: the agent is acting.
- `agentDelegatedToUser`: the person's turn. The agent's actions are blocked.
- `user`: the agent's work is done; the window is left to the person.

## 4. Methods

| Method | params | result | Notes |
|---|---|---|---|
| `hostapi.hello` | `{}` | `{version:"hostapi/1", methods:[…], daemonVersion}` | Feature discovery |
| `spaces.list` | `{}` | `{version, spaces: HostSpace[]}` | |
| `spaces.subscribe` | `{spaceIds?: number[]}` | `{subscribed:true}` | Omitted or empty = all spaces. Calling again replaces the filter. No notifications before subscribing |
| `screencast.start` | `{spaceId, targetId?, maxWidth, maxHeight, format:"jpeg", quality, fps}` | `{streamId, targetId}` | §6 |
| `screencast.stop` | `{streamId}` | `{}` | |
| `screencast.ack` | `{streamId, seq}` | `{}` | Frames up to `seq` are processed (flow control) |
| `input.mouse` | `{streamId, type:"mousePressed"\|"mouseReleased"\|"mouseMoved", x, y, button:"none"\|"left"\|"middle"\|"right", clickCount, modifiers}` | `{}` | x and y in **stream image pixels**, §7 |
| `input.wheel` | `{streamId, x, y, deltaX, deltaY, modifiers}` | `{}` | Deltas in CSS px |
| `input.key` | `{streamId, type:"keyDown"\|"keyUp"\|"rawKeyDown"\|"char", key, code, text?, modifiers}` | `{}` | DOM `KeyboardEvent.key` and `code` values |
| `input.text` | `{streamId, text}` | `{}` | Committed text only; same path as paste |
| `window.show` | `{spaceId, targetId?}` | `{}` | Brings the window to the OS front, §8 |
| `tabs.activate` | `{spaceId, targetId}` | `{}` | Switches the tab inside the window without moving focus. Needs the extension, otherwise -32014 |
| `ownership.takeOver` | `{spaceId, bar?}` | `{ownership}` | The person takes control. `bar: true` = pressed on a floating bar (source `window-button`) |
| `ownership.giveBack` | `{spaceId, bar?}` | `{ownership, waiters}` | Give back = "done". `bar` as above |
| `control.ack` | `{spaceId}` | `{}` | The resume signal was handled, `resumePending=false` |
| `setup.start` | `{profileId?, sites?: string[]}` | `{spaceId}` | Opens the first-run sign-in window (owned by the person) |
| `profiles.list` | `{}` | `{profiles:[{id,name,isDefault,role?,signinState:{account?,accountStorage},running?}], retention}` | |
| `profiles.setRetention` | `{mode:"keep"\|"deleteOnUninstall"}` | `{retention}` | |
| `profiles.remove` | `{id, backup?}` | `{removed, backupPath?}` | -32016 while an agent space of that profile is open |
| `profiles.create` | `{role}` | `{id, role}` | New profile with a role name. The daemon picks the id (`n-<time>`) |
| `profiles.setRole` | `{id, role}` | `{id, role?}` | Role name of a profile (up to 24 characters). Empty string removes it |
| `spaces.rename` | `{spaceId, label}` | `{label?}` | Name shown in apps. Empty or equal to `name` removes it. Kept in daemon memory only, gone when the space closes, not visible to scripts. Sends `space.changed` |
| `bar.poll` | `{seq?, waitMs?}` | `{seq, spaces: BarSpace[], messages, agent, display?}` | Long poll for a floating bar, see [embedding.md](embedding.md) §3.2–3.3. With the current `seq` it answers on a change or after `waitMs` (at most 10 s) |
| `bar.confirm` | `{spaceId, id, answer:"approve"\|"cancel", bar?}` | `{answer}` | The person's answer to a confirmation (engine option `WWT_BAR_CONFIRM`). Approves only the open question (`BarSpace.confirm.id`) between `readyAt` and `expiresAt` (earlier or later: -32602). Cancel any time while open. The engine never approves by itself; without an answer it cancels at `expiresAt` (1 minute). -32014 when the option is off |
| `bar.popupsOff` | `{spaceId, site, off}` | `{site, off}` | Turns the "popup closed" line off (`off:true`) or on for a site; stored in `bar-popups-off.json` in the data folder. The engine closes no popups. -32014 when the option is off |
| `bar.focusWindow` | `{spaceId, windowId}` | `{}` | Brings the Chrome window of that space with this id to the front (only on the person's click). -32602 if the window is not the space's |
| `task.stop` | `{spaceId}` | `{ownership}` | Stop button: gives control to the person (source `window-button`) |
| `channel.post` | `{body, to?, spaceId?}` | `{id}` | The person's message to the agent (`to` defaults to `"agent"`) or to a space's scripts. The sender is always `user` |
| `bar.place` | `{spaceId, windowId?, x, y, width, height, windowWidth, windowHeight}` | `{}` | Where a floating bar sits in its Chrome window (logical px from the window's outer top left), so the page layer thins its edge highlight behind it |
| `rules.get` | `{}` | `HostRulesState` | The person's site rules and their file state. Read-only for apps; agents have no API for rules |
| `rules.set` | `HostRules` | `{applied, loosens, error?, state}` | Replaces the site rules. A change that loosens anything is applied only after the person approves it in the BrowserTwin Chrome window; the call waits for that answer |
| `actions.recent` | `{limit?}` | `{entries: HostActionEntry[]}` | Latest agent actions from the action log, newest last |
| `login.sites` | `{}` | `{account:{id:"chrome",url}, entries:{<profileId>:[{key,url,openedAt?,doneAt?,recheck}]}, marks, recheckDays}` | Sign-in helper list. No sites are preset (only the Google account step `account`). `entries` are the sites the person added, with the date last opened and the date last marked done (`doneAt`); `recheck` is true after `recheckDays` (30) without opening. `doneAt` is only the person's mark: the engine does not check whether the site is signed in (it reads no cookies) |
| `login.open` | `{profileId?, sites: (string \| {site})[]}` | `{profileId, spaceId, opened:[{key,url}]}` | Opens addresses (`https://` optional; `http` allowed for intranets) or `chrome` (the Chrome profile's Google sign-in page) as tabs in the person's window for that profile, and records the date. Up to 12. A single word is treated as an intranet host. Addresses with a user name or password, and non-http(s) addresses, are refused |
| `login.mark` | `{profileId?, keys: string[], done: boolean}` | `{profileId, entries}` | Records today's date as the person's "signed in" mark (`done: true`) or clears it. Shown as "marked", not as verified |
| `login.forget` | `{profileId?, keys: string[]}` | `{profileId, entries}` | Removes sites from the helper list only; the browser is not touched |
| `login.done` | `{profileId?, marked: string[]}` | `{profileId, marks}` | Older form of `login.mark` |

Engine options of the bar (all off by default): daemon environment `WWT_BAR_CONFIRM=1`,
`WWT_BAR_POPUPS=1`, `WWT_BAR_WAITING=1` (or daemon settings `barFeatures: {confirm, popups, waiting}`).
When off, `BarSpace` has none of these fields and answers are as before. Types: `@wwt/protocol`
`bar.ts` (`BarConfirm`, `BarPopups`, `BarWaiting`).

- `confirm?: {id, action:"click"|"submit"|"select"|"other", target:{name, role?}, site, values?:[{kind:"amount"|"card"|"text", text}], irreversible, askedAt, readyAt, expiresAt, windowId?}`:
  the question asked right before an irreversible action matched by a site rule `confirm`. It
  goes to the bar only when the option is on and a bar app is connected (otherwise the extension's
  confirmation dialog is used). `values` holds only text the page shows near the button (an
  amount, the last 4 card digits printed on the page); input field values are not read. While
  asking, the page layer draws a 2 px orange outline around the button.
- `popups?: {at, closed, names (≤3), site, off}`: windows that disappeared between the reads before
  and after an agent action (closed by that action). Kept for 30 s. Absent for sites turned off.
- `waiting?: {windowId, what, reason:"handOff"|"confirm"|"signIn"}`: when a space has two or more
  windows and one of them waits for the person.

`modifiers` bits: Alt=1, Ctrl=2, Meta (⌘)=4, Shift=8.

There is no method that returns cookies, page storage or passwords, and there will not be one.

`caller` is the value the CLI attaches to a run request. It is taken from environment variables
only (no process lookup): `WWT_CALLER` (set by the calling app), else "Claude Code" when
`CLAUDECODE=1`, else a name for a few known macOS app bundle ids (`__CFBundleIdentifier`). It is
attached only to spaces created during that run.

## 5. Notifications and control hand-off

| Notification | params |
|---|---|
| `space.changed` | `{space: HostSpace, tabs, ownership, reason?, stateText}`. Space created; tabs, active tab, ownership, text, `resumePending` or minimized state changed |
| `space.closed` | `{spaceId}` |
| `control.changed` | `{spaceId, ownership, reason?, source, at, interrupted?:{targetId,method,at}, userScrolled?}` |
| `control.returned` | `{spaceId, by:"user"\|"agent", waiters, changes:{activeTargetId?, activeChanged, navigated:[{targetId,from,to}], openedTabs, closedTabs}}` |
| `dialog.opened` | `{spaceId, targetId, type:"alert"\|"confirm"\|"prompt"\|"beforeunload", message, defaultPrompt?}` |
| `download.started` | `{spaceId, targetId, url, suggestedFilename, guid}` |
| `screencast.changed` | `{streamId, targetId?, ended?, reason?}`. Only to the connection that opened the stream |
| `setup.completed` | `{profileId, account?}` |

`source` values:

| Value | Path |
|---|---|
| `app` | This API's `ownership.*` / `window.show` |
| `window-button` | Extension button or shortcut in the window, or a bar |
| `window-input` | Direct click or key in the window |
| `viewer-input` | This API's `input.*` / `tabs.activate` |
| `agent` | The agent handed over or took back |
| `system` | The daemon itself |

**Order guarantees** (within one connection):

- The person takes over: `control.changed` → `space.changed`.
- Give back: `control.changed` → `control.returned` → `space.changed`. With `waiters == 0`,
  one more `space.changed` with `resumePending: true` follows.
- `ownership.giveBack` on a space that is already `agent` sends only `control.returned` again.
- When `input.*` takes control, the `control.changed` notification arrives before that method's response.

**Resume rule** (does the app have to start the agent script again?):

1. On `control.returned`, look at `waiters`.
   - `waiters > 0`: a waiting script continues by itself at its next check. The app **does nothing**.
   - `waiters == 0`: no script is waiting. The app starts its resume work (a new script) and then sends `control.ack{spaceId}`.
2. The daemon sets `resumePending = true` on every give-back with `waiters == 0`. An app that was
   not running looks for spaces with `resumePending` in `spaces.list` when it starts and does the same.
3. `resumePending` is cleared by `control.ack` or when a new script starts using the space.

A give-back with the button inside the Chrome window sends the same notifications
(`source:"window-button"`), so the app can continue.

## 6. Screen streaming

- **What is streamed**: only the tab that is **actually visible** in each space window (`realActiveTargetId`).
  - If `targetId` is given but that tab is not in front, the front tab is streamed. Check `targetId` in the result.
  - Background tabs cannot be watched live, so the page's view of focus and visibility is never
    changed (no focus or visibility emulation). Bring a tab to the front with `tabs.activate` to watch it.
  - The daemon keeps the last frame of each tab in memory only. When a stream moves to that tab,
    that frame is sent first, with its original `ts`.
- **Tab switches**: when the window's active tab changes, the stream follows and
  `screencast.changed{streamId,targetId}` arrives.
- **End**: when the space closes, `screencast.changed{streamId, ended:true, reason:"space-closed"}`.
  No tab left: `reason:"no-tab"`. Daemon exit: `"shutdown"`.
- **Disconnect**: closing the connection stops all of its streams.
- **Minimized windows** send no frames. Show "minimized" from `space.changed`'s `minimized:true`
  and offer `window.show`.
- **Binary frame** (kind `B`) payload:

  ```
  [u32 LE headerLength][header: UTF-8 JSON][JPEG bytes]
  header = {"streamId","seq","ts","deviceWidth","deviceHeight","scrollX","scrollY","pageScale"}
  ```

  - `seq` starts at 1 per stream.
  - `ts` is the capture time (epoch ms).
  - `deviceWidth/Height` is the page viewport size (CSS px).
  - The image size is read from the JPEG.
- **Flow control**: send `screencast.ack{streamId, seq}` after drawing a frame. The daemon lets
  Chrome send the next frame only after the ack, so a stream without acks stops. Frames faster
  than `fps` are dropped by the daemon.
- **Static pages**: Chrome produces screencast frames only when the page repaints. If no frame
  arrives within 500 ms after a live stream starts or moves to another tab, the daemon sends one
  screenshot of that tab. After that, frames arrive only on change. A long gap does not mean the
  stream is broken.
- **Recommended values and limits**:
  - One large view: 1280 px, quality 60, 15 fps. Thumbnails: 320 px, 1 fps.
  - **Streams with fps < 2 (thumbnails) are sent as periodic screenshots** (no clip) instead of a
    live screencast. They come at the real resolution (`maxWidth` is not applied); the app scales them.
    Reason: several live thumbnails lowered the page `requestAnimationFrame` rate of every window.
  - At most 6 live streams at once. Further streams become screenshots every 2 s (real resolution).
  - They return to live streaming when a slot frees up.
- **Not in the stream**: UI outside the page, such as permission prompts, autofill and password
  manager popups, file pickers, some `<select>` popups, JS dialog windows and HTTP auth.
  - JS dialogs: `dialog.opened` tells you.
  - Everything else: tell the person "only visible in the window" and offer `window.show`.
  - **Sign-in always happens in the real window.**

## 7. Input

- **Coordinates** are image pixels. The daemon converts them with
  `css = image coordinate × deviceWidth / image width` (same for height) to viewport CSS px.
  The browser handles scroll and zoom; the app adds nothing.
- **Before the first frame** coordinates cannot be converted: -32014.
- **App input is the person's input.** While `ownership` is `agent`:

  | Input | Handling |
  |---|---|
  | Press (`mousePressed`), key press (`keyDown`, `rawKeyDown`, `char`), `input.text` | Control passes to the person first (`source:"viewer-input"`), then the input is sent |
  | `mouseMoved` without a pressed button, a modifier key alone, copy (Ctrl/⌘+C) | **Dropped**, so the agent is not disturbed |
  | Wheel | Does not take control. The next `control.changed` carries `userScrolled:true` |
  | Release (`mouseReleased`, `keyUp`) | Sent as is |

  During the person's turn (`agentDelegatedToUser`) or `user`, everything is sent as is.
- **Keys**: send DOM `key` and `code` as they are. Keys that type text send `keyDown` with `text`;
  keys without text send `rawKeyDown`. The daemon fills in key codes for Enter, Backspace, arrows and similar.
- **IME** (Korean, Japanese, Chinese and others): show the composition only in the app's own input
  box and send committed text with `input.text`. For editors that rely on composition events, or
  long IME input, suggest the real window (`window.show`).

## 8. Bringing a window to the front

- `window.show` is the **only** call that changes the OS foreground window. Call it only when the person asks.
- Order:
  1. Restore the window if minimized.
  2. Activate the tab and bring the window to the front.
  3. On macOS, activate the Chrome process.
- If another tab is given and the agent is acting, control passes to the person first (`source:"app"`).
- No other method changes the foreground window.
- The CLI does the same with `btwin window show <spaceId>`.

## 9. Security

- Only the current OS user can connect: token file permissions and pipe/socket permissions.
- Screen frames may contain signed-in pages. The daemon never writes frames to disk or logs;
  apps should not store them either.

## 10. Minimal client (pseudo code)

```
sock  = connect(pipeOrSocketPath(server))
token = read(tokenFile(server)).trim()
send J {"type":"hello","proto":"wwt-ipc/1","token":token,"client":"hostapi","version":"myapp 1.0"}
expect J {"type":"welcome",…}
call spaces.list → spaces; for s in spaces where s.resumePending: resume(s.id); call control.ack{s.id}
call spaces.subscribe {}
on control.returned n: if n.waiters == 0: resume(n.spaceId); call control.ack{n.spaceId}
call screencast.start {spaceId, maxWidth:1280, maxHeight:800, format:"jpeg", quality:60, fps:15}
on B frame: (header, jpeg) = split; draw; call screencast.ack {header.streamId, header.seq}
on click at image (x,y): call input.mouse {streamId, "mousePressed", x, y, "left", 1, 0}; … "mouseReleased"
on "open window": call window.show {spaceId}
```
