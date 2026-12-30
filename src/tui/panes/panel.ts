/** What stands beside the messages of a channel. */
import type { Canvas, Rect } from "../canvas.ts";
import type { ActionId } from "../keymap/actions.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint } from "../layer.ts";

export interface Panel {
  readonly kind: "pins" | "members";
  paint(canvas: Canvas, rect: Rect, focused: boolean): void;
  /** Use a key of its own, before the keymap sees it. Returns false when it is not one. */
  key?(key: Key): boolean;
  /** Returns whether it took the text. */
  paste?(text: string): boolean;
  /** Use an action of the keymap. Returns false when it means nothing here. */
  run(action: ActionId): boolean;
  hints(): Hint[];
}
