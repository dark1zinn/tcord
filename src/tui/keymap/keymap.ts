/** Keys to actions: the preset, the user's changes to it, and sequences such as `g g`. */
import { t } from "../../core/i18n.ts";
import {
  ACTION_IDS,
  ACTIONS,
  type ActionId,
  type Focus,
  isAction,
  type Preset,
  type Scope,
} from "./actions.ts";
import { displaySequence, isTyped, type Key, parseSequence } from "./keys.ts";

/** A started sequence ends after this long. */
export const SEQUENCE_MS = 1000;

const startsWith = (keys: readonly Key[], start: readonly Key[]): boolean =>
  start.length <= keys.length && start.every((key, index) => key === keys[index]);

/** Whether a binding is looked at while `focus` has the keyboard. */
function applies(scope: Scope, keys: readonly Key[], focus: Focus): boolean {
  if (scope === "everywhere") return focus !== "composer" || !isTyped(keys[0] ?? "");
  if (scope === "panes") return focus !== "composer";
  return scope === focus;
}

const FOCUSES: readonly Focus[] = ["servers", "channels", "messages", "composer", "other"];

export class Keymap {
  readonly #keys = new Map<ActionId, Key[][]>();
  /** Changes that could not be used, in the user's words. */
  readonly warnings: string[] = [];

  constructor(preset: Preset, overrides: Readonly<Record<string, readonly string[]>> = {}) {
    for (const id of ACTION_IDS) {
      const action = ACTIONS[id];
      const keys = (preset === "standard" ? undefined : action[preset]) ?? action.keys;
      this.#keys.set(
        id,
        keys.map((text) => {
          const sequence = parseSequence(text);
          if (!sequence) throw new Error(`invalid key ${text} for ${id}`);
          return sequence;
        }),
      );
    }
    for (const [id, keys] of Object.entries(overrides)) this.#override(id, keys);
  }

  #override(id: string, texts: readonly string[]): void {
    if (!isAction(id)) {
      this.warnings.push(t("Unknown keymap action {action}", { action: id }));
      return;
    }
    const sequences: Key[][] = [];
    for (const text of texts) {
      const sequence = parseSequence(text);
      if (!sequence) {
        this.warnings.push(t("Invalid key {key} for {action}", { key: text, action: id }));
        return;
      }
      sequences.push(sequence);
    }
    const other = sequences.map((keys) => [keys, this.#conflict(id, keys)] as const);
    for (const [keys, action] of other) {
      if (!action) continue;
      this.warnings.push(
        t("Key {key} for {action} conflicts with {other}; override ignored", {
          key: displaySequence(keys),
          action: id,
          other: action,
        }),
      );
      return;
    }
    this.#keys.set(id, sequences);
  }

  /** Another action that the same keys, or the start of them, would run. */
  #conflict(id: ActionId, keys: readonly Key[]): ActionId | undefined {
    return ACTION_IDS.find(
      (other) =>
        other !== id &&
        this.keys(other).some(
          (existing) =>
            (startsWith(existing, keys) || startsWith(keys, existing)) &&
            FOCUSES.some(
              (focus) =>
                applies(ACTIONS[id].scope, keys, focus) &&
                applies(ACTIONS[other].scope, existing, focus),
            ),
        ),
    );
  }

  /** Pairs of actions that share keys. Empty unless the table is wrong. */
  conflicts(): [ActionId, ActionId][] {
    return ACTION_IDS.flatMap((id) =>
      this.keys(id).flatMap((keys): [ActionId, ActionId][] => {
        const other = this.#conflict(id, keys);
        return other ? [[id, other]] : [];
      }),
    );
  }

  keys(id: ActionId): readonly (readonly Key[])[] {
    return this.#keys.get(id) ?? [];
  }

  /** The first key of an action that works while `focus` has the keyboard, for hints. */
  hint(id: ActionId, focus: Focus): string {
    const { scope } = ACTIONS[id];
    const keys = this.keys(id).find((sequence) => applies(scope, sequence, focus));
    return keys ? displaySequence(keys) : "";
  }

  /** What `typed` runs, or whether it starts something longer. */
  find(typed: readonly Key[], focus: Focus): ActionId | "more" | null {
    let more = false;
    for (const id of ACTION_IDS) {
      for (const keys of this.keys(id)) {
        if (!startsWith(keys, typed) || !applies(ACTIONS[id].scope, keys, focus)) continue;
        if (keys.length === typed.length) return id;
        more = true;
      }
    }
    return more ? "more" : null;
  }
}

/** Feeds keys to a keymap one at a time. */
export class KeyReader {
  keymap: Keymap;
  readonly #onExpire: () => void;
  #pending: Key[] = [];
  #timer: Timer | undefined;

  /** `onExpire` is called when a started sequence was given up, to draw the screen again. */
  constructor(keymap: Keymap, onExpire: () => void) {
    this.keymap = keymap;
    this.#onExpire = onExpire;
  }

  /** The keys of a started sequence. */
  get pending(): readonly Key[] {
    return this.#pending;
  }

  reset(): void {
    clearTimeout(this.#timer);
    this.#pending = [];
  }

  /** The action to run now, `more` while a sequence is started, or null for an unknown key. */
  read(key: Key, focus: Focus): ActionId | "more" | null {
    const started = this.#pending;
    this.reset();
    if (started.length > 0 && key === "escape") return "more";
    const typed = [...started, key];
    const found = this.keymap.find(typed, focus);
    // A sequence that does not exist: the key starts anew.
    if (found === null && started.length > 0) return this.read(key, focus);
    if (found === "more") {
      this.#pending = typed;
      this.#timer = setTimeout(() => {
        this.#pending = [];
        this.#onExpire();
      }, SEQUENCE_MS);
      this.#timer.unref();
    }
    return found;
  }
}
