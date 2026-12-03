/**
 * Key helpers for InputRelay: Windows virtual-key codes (Chrome needs
 * `windowsVirtualKeyCode` for Enter, Backspace, arrows… to act) and the
 * take-over exceptions.
 *
 * @module
 */

/** CDP modifier bits. */
export const MODIFIER = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;

const NAMED: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  NumpadEnter: 13,
  ShiftLeft: 16,
  ShiftRight: 16,
  Shift: 16,
  ControlLeft: 17,
  ControlRight: 17,
  Control: 17,
  AltLeft: 18,
  AltRight: 18,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  Space: 32,
  " ": 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  MetaLeft: 91,
  MetaRight: 92,
  Meta: 91,
  ContextMenu: 93,
  NumpadMultiply: 106,
  NumpadAdd: 107,
  NumpadSubtract: 109,
  NumpadDecimal: 110,
  NumpadDivide: 111,
  NumLock: 144,
  ScrollLock: 145,
  Semicolon: 186,
  Equal: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  Backquote: 192,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
  Quote: 222,
};

/** Windows virtual-key code for a DOM `code` (preferred) or `key`, or `undefined`. */
export function virtualKeyCode(code: string | undefined, key: string | undefined): number | undefined {
  if (code) {
    if (code in NAMED) return NAMED[code];
    let m = /^Key([A-Z])$/.exec(code);
    if (m) return m[1].charCodeAt(0);
    m = /^Digit([0-9])$/.exec(code);
    if (m) return 48 + Number(m[1]);
    m = /^Numpad([0-9])$/.exec(code);
    if (m) return 96 + Number(m[1]);
    m = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
    if (m) return 111 + Number(m[1]);
  }
  if (key) {
    if (key in NAMED) return NAMED[key];
    if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase().charCodeAt(0);
    if (/^[0-9]$/.test(key)) return key.charCodeAt(0);
  }
  return undefined;
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Fn", "OS"]);

/**
 * True when a key press should NOT count as a take-over:
 * modifier alone, or copy (`Ctrl/⌘+C`).
 */
export function isPassiveKey(key: string, modifiers: number): boolean {
  if (MODIFIER_KEYS.has(key)) return true;
  const ctrlOrMeta = (modifiers & (MODIFIER.ctrl | MODIFIER.meta)) !== 0;
  if (ctrlOrMeta && (key === "c" || key === "C") && (modifiers & (MODIFIER.alt | MODIFIER.shift)) === 0) return true;
  return false;
}
