/**
 * OS cursor position for the input shield (`input-shield.ts`): where the person's pointer is on the screen, whether
 * the left button is down, and which app is in front. One long-lived helper process prints a line when something
 * changes; it exits by itself when the daemon goes away.
 *
 * - macOS: JXA (`osascript -l JavaScript`), `NSEvent.mouseLocation` / `NSEvent.pressedMouseButtons` /
 *   `NSWorkspace.frontmostApplication`. None of them needs a permission (no prompt; unlike event taps or Accessibility).
 *   Points, flipped to a top-left origin on the primary screen — the space of Chrome's `window.screenX/Y`.
 * - Windows: PowerShell + `user32` `GetCursorPos` (per-monitor DPI aware) divided by the monitor's scale
 *   (`GetDpiForMonitor`), `GetAsyncKeyState(VK_LBUTTON)`, foreground window's process id. Also no permission.
 * - Other platforms: none (the bar is then reachable only through the toolbar button and the shortcut).
 *
 * @module
 */

import { spawn, type ChildProcess } from "node:child_process";

/** One sample. */
export interface CursorSample {
  /** Screen x/y in DIP (CSS px at zoom 100%), top-left origin of the primary screen. */
  x: number;
  y: number;
  /** Left button down. */
  down: boolean;
  /** Process id of the frontmost app (0 when unknown). */
  frontPid: number;
  /** Epoch ms. */
  at: number;
}

/** Source of samples. */
export interface CursorSource {
  start(listener: (s: CursorSample) => void): void;
  stop(): void;
}

/** Default poll interval of the helper (ms). */
export const CURSOR_POLL_MS = 50;

const MAC_SCRIPT = (ms: number) => `ObjC.import('AppKit'); ObjC.import('unistd');
var parent = $.getppid(); var last = '';
while ($.getppid() === parent) {
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(${(ms / 1000).toFixed(3)}));
  var p = $.NSEvent.mouseLocation;
  var h = $.NSScreen.screens.objectAtIndex(0).frame.size.height;
  var b = $.NSEvent.pressedMouseButtons & 1;
  var f = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  var line = Math.round(p.x) + ' ' + Math.round(h - p.y) + ' ' + b + ' ' + (f ? f.processIdentifier : 0);
  if (line !== last) { last = line; console.log(line); }
}`;

const WIN_SCRIPT = (ms: number, parentPid: number) => `$ErrorActionPreference = 'Stop'
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class WwtCursor {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int v);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT p, uint f);
  [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr m, int t, out uint x, out uint y);
}
"@
try { [WwtCursor]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch {}
$last = ''; $n = 0
while ($true) {
  $p = New-Object WwtCursor+POINT
  [WwtCursor]::GetCursorPos([ref]$p) | Out-Null
  $dx = [uint32]96; $dy = [uint32]96
  try { [WwtCursor]::GetDpiForMonitor([WwtCursor]::MonitorFromPoint($p, 2), 0, [ref]$dx, [ref]$dy) | Out-Null } catch {}
  $s = [double]$dx / 96.0; if ($s -le 0) { $s = 1.0 }
  $b = 0; if ([WwtCursor]::GetAsyncKeyState(1) -band 0x8000) { $b = 1 }
  $fp = [uint32]0; [WwtCursor]::GetWindowThreadProcessId([WwtCursor]::GetForegroundWindow(), [ref]$fp) | Out-Null
  $line = '{0} {1} {2} {3}' -f [int][math]::Round($p.X / $s), [int][math]::Round($p.Y / $s), $b, $fp
  if ($line -ne $last) { $last = $line; [Console]::Out.WriteLine($line); [Console]::Out.Flush() }
  $n++
  if ($n % 20 -eq 0) { try { [System.Diagnostics.Process]::GetProcessById(${parentPid}) | Out-Null } catch { exit 0 } }
  Start-Sleep -Milliseconds ${ms}
}`;

/** Helper process per platform. */
export class OsCursorSource implements CursorSource {
  private child: ChildProcess | undefined;
  private stopped = false;

  constructor(private readonly options: { pollMs?: number; platform?: NodeJS.Platform; log?: (m: string) => void } = {}) {}

  /** Whether this platform has a helper. */
  static supported(platform: NodeJS.Platform = process.platform): boolean {
    return platform === "darwin" || platform === "win32";
  }

  start(listener: (s: CursorSample) => void): void {
    if (this.child || this.stopped) return;
    const ms = Math.max(16, this.options.pollMs ?? CURSOR_POLL_MS);
    const platform = this.options.platform ?? process.platform;
    let child: ChildProcess;
    if (platform === "darwin") {
      child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_SCRIPT(ms)], { stdio: ["ignore", "ignore", "pipe"] });
    } else if (platform === "win32") {
      child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WIN_SCRIPT(ms, process.pid)], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } else return;
    this.child = child;
    // JXA's console.log goes to stderr; PowerShell writes to stdout.
    const out = platform === "darwin" ? child.stderr : child.stdout;
    let buf = "";
    out?.setEncoding("utf8");
    out?.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const [x, y, b, f] = line.split(/\s+/).map(Number);
        if ([x, y, b, f].every((v) => typeof v === "number" && Number.isFinite(v))) listener({ x: x!, y: y!, down: b === 1, frontPid: f!, at: Date.now() });
      }
    });
    child.on("error", (e) => this.options.log?.(`cursor source: ${e.message}`));
    child.on("exit", () => {
      if (this.child === child) this.child = undefined;
    });
  }

  stop(): void {
    this.stopped = true;
    this.child?.kill();
    this.child = undefined;
  }

  /** Pid of the helper (CPU measurement). */
  get pid(): number | undefined {
    return this.child?.pid;
  }
}
