/**
 * @wwt/extension — companion MV3 extension (toolbar take/give-back, badge,
 * tab events, isolated-world input listener). The extension itself is plain
 * JS in `ext/` (no build step, loaded with CDP `Extensions.loadUnpacked`);
 * this module exports its location and the message shapes the daemon reads.
 * @module
 */

import { fileURLToPath } from "node:url";

/** Package name, for diagnostics. */
export const PACKAGE_NAME = "@wwt/extension";

/**
 * Extension id. Stable because `manifest.json` carries a fixed public `key`
 * (the private key was not kept: unpacked loading does not need it).
 */
export const EXTENSION_ID = "hpbppljcldbnbjknpkkpjilkhekdkcgi";

/** Name of the CDP binding the daemon adds to the service worker. */
export const EMIT_BINDING = "__wwtEmit";

/** Global command object in the service worker (`globalThis.wwt`). */
export const SW_GLOBAL = "wwt";

/** `chrome.commands` name of the take/give-back shortcut. */
export const TOGGLE_COMMAND = "wwt-toggle-control";

/** Absolute path of the unpacked extension folder (`ext/`, sibling of `dist/`). */
export function extensionDir(): string {
  return fileURLToPath(new URL("../ext/", import.meta.url)).replace(/[\\/]$/, "");
}

/** Raw input record from the content script (isolated world). */
export interface PageInputRecord {
  /** DOM event type. */
  type: "pointerdown" | "keydown" | "wheel" | "paste" | "drop" | "dragstart";
  /** `Date.now()` in the page process when the event was handled. */
  at: number;
  /** Top frame (`true`) or a subframe. */
  top: boolean;
  /** clientX/Y (frame-relative). */
  x?: number;
  y?: number;
  /** screenX/Y. */
  sx?: number;
  sy?: number;
  /** pointerdown. */
  button?: number;
  pointerType?: string;
  /** keydown. */
  key?: string;
  code?: string;
  keyCode?: number;
  /** Bit mask: 1 ctrl, 2 shift, 4 alt, 8 meta. */
  mods?: number;
  repeat?: boolean;
  composing?: boolean;
}

/** Modifier bits of {@link PageInputRecord.mods}. */
export const MOD = { ctrl: 1, shift: 2, alt: 4, meta: 8 } as const;

/** Message emitted by the service worker through the binding. */
export type SwMessage =
  | { ev: "ready"; reason: string; at: number }
  | { ev: "input"; targetId: string; tabId: number; windowId: number; frameId: number; rec: PageInputRecord; at: number }
  | {
      ev: "tab";
      kind: "activated" | "created" | "removed" | "moved" | "updated" | "committed";
      targetId: string;
      tabId: number;
      windowId: number;
      openerTargetId?: string;
      transitionType?: string;
      transitionQualifiers?: string[];
      url?: string;
      index?: number;
      windowClosing?: boolean;
      at: number;
    }
  | { ev: "toolbar"; action: "toggle"; via: "icon" | "shortcut"; windowId: number; targetId?: string; at: number }
  | { ev: "notification"; spaceId: number; at: number };
