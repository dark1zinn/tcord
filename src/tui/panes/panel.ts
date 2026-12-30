/** What stands beside the messages of a channel. */
import type { Canvas, Rect } from "../canvas.ts";
import type { ActionId } from "../keymap/actions.ts";
import type { Hint } from "../layer.ts";

export interface Panel {
  readonly kind: "pins";
  paint(canvas: Canvas, rect: Rect, focused: boolean): void;
  /** Use an action of the keymap. Returns false when it means nothing here. */
  run(action: ActionId): boolean;
  hints(): Hint[];
}
