/**
 * Keys as text: a character stands for itself (`j`, `G`, `?`), anything else is a name with its
 * modifiers in this order (`ctrl+d`, `alt+shift+down`, `enter`). A sequence is keys with spaces.
 */

export type Key = string;

/** The part of OpenTUI's KeyEvent used here. Alt arrives as `meta`. */
export interface KeyEventLike {
  name: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  sequence: string;
  super?: boolean;
  hyper?: boolean;
  eventType?: "press" | "repeat" | "release";
}

const NAMES = new Set([
  "enter",
  "escape",
  "tab",
  "backspace",
  "delete",
  "insert",
  "home",
  "end",
  "pageup",
  "pagedown",
  "up",
  "down",
  "left",
  "right",
  "space",
  "plus",
  ...Array.from({ length: 12 }, (_, index) => `f${index + 1}`),
]);

const ALIASES: Record<string, Key> = {
  return: "enter",
  esc: "escape",
  del: "delete",
  ins: "insert",
  pgup: "pageup",
  pgdown: "pagedown",
  spacebar: "space",
};

const canonical = (name: string): Key | null => {
  const key = ALIASES[name] ?? name;
  return NAMES.has(key) ? key : null;
};

const withModifiers = (ctrl: boolean, alt: boolean, shift: boolean, key: string): Key =>
  `${ctrl ? "ctrl+" : ""}${alt ? "alt+" : ""}${shift ? "shift+" : ""}${key}`;

/** `text` when it is exactly one visible character. */
function character(text: string): string | null {
  const [first = "", ...rest] = text;
  return first && rest.length === 0 && !/[\p{Cc}\s]/u.test(first) ? first : null;
}

const isLetter = (text: string): boolean => text.toLowerCase() !== text.toUpperCase();

/** Null for releases and for chords a terminal cannot send reliably. */
function keyFromEvent(event: KeyEventLike): Key | null {
  const { ctrl, meta: alt, shift } = event;
  if (event.eventType === "release" || event.super || event.hyper) return null;
  // Without a newer keyboard protocol this is how Ctrl+J arrives.
  if (event.name === "linefeed") return withModifiers(true, alt, false, "j");
  const named = canonical(event.name);
  if (named) return withModifiers(ctrl, alt, shift && named !== "space", named);
  if (event.sequence === " " || event.name === " ") return withModifiers(ctrl, alt, false, "space");
  let typed: string | null;
  if (ctrl) {
    typed = character(event.name)?.toLowerCase() ?? null;
    // Most terminals send the same bytes as without Shift.
    if (typed && shift && isLetter(typed)) return null;
  } else {
    // The sequence has Shift applied to symbols, and starts with Escape for Alt.
    const sequence =
      alt && event.sequence.startsWith("\x1b") ? event.sequence.slice(1) : event.sequence;
    typed = character(sequence) ?? character(event.name);
    if (typed && shift && isLetter(typed)) typed = typed.toUpperCase();
  }
  if (!typed) return null;
  if (!ctrl && !alt) return typed;
  return withModifiers(ctrl, alt, false, typed === "+" ? "plus" : typed);
}

/** Two quick presses of Escape arrive as Alt+Escape, so they count as two. */
export function keysFromEvent(event: KeyEventLike): Key[] {
  const key = keyFromEvent(event);
  if (key === "alt+escape") return ["escape", "escape"];
  return key ? [key] : [];
}

/** Read one key as people write it, or null. */
function parseKey(text: string): Key | null {
  const typed = character(text);
  if (typed) return typed;
  const parts = text.toLowerCase().replace(/\+\+$/, "+plus").split("+");
  const name = parts.pop() ?? "";
  if (parts.some((part) => part !== "ctrl" && part !== "alt" && part !== "shift")) return null;
  const modifiers = new Set(parts);
  const named = canonical(name);
  const key = named ?? character(name);
  if (!key) return null;
  const shift = modifiers.has("shift");
  if (!named && shift) {
    // `shift+g` is the character `G`; for symbols nobody can know which one is meant.
    if (!isLetter(key) || modifiers.has("ctrl")) return null;
    return withModifiers(false, modifiers.has("alt"), false, key.toUpperCase());
  }
  return withModifiers(modifiers.has("ctrl"), modifiers.has("alt"), shift && key !== "space", key);
}

/** `g g` and `ctrl+w h` are sequences of two keys. Null when a key is not valid. */
export function parseSequence(text: string): Key[] | null {
  const keys = text.trim().split(/\s+/).map(parseKey);
  return keys.length > 0 && keys.every((key) => key !== null) ? keys : null;
}

/** Keys that mean something while typing text, so they cannot run commands there. */
export const isTyped = (key: Key): boolean => !/^(ctrl\+|alt\+)|^(shift\+)?f\d+$/.test(key);

/** For people: `Ctrl+D`, `Shift+F6`, `g`. */
export function displayKey(key: Key): string {
  const parts = key === "+" ? [key] : key.split("+");
  if (parts.length === 1 && key.length === 1) return key;
  const names: Record<string, string> = {
    pageup: "PageUp",
    pagedown: "PageDown",
    escape: "Esc",
    plus: "+",
  };
  return parts.map((part) => names[part] ?? part.charAt(0).toUpperCase() + part.slice(1)).join("+");
}

export const displaySequence = (keys: readonly Key[]): string => keys.map(displayKey).join(" ");
