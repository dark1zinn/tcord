/** Fills the place of the messages while no channel is open: what can be done now. */
import { t, tn } from "../../core/i18n.ts";
import { wrapWords } from "../../core/text.ts";
import type { Canvas, Rect } from "../canvas.ts";
import type { ActionId } from "../keymap/actions.ts";
import type { Host } from "../layer.ts";
import { paintMarker, paintTitle } from "../parts.ts";

export class Welcome {
  readonly #host: Host;
  #cursor = 0;

  constructor(host: Host) {
    this.#host = host;
  }

  get #items(): { action: ActionId; text: string }[] {
    const { unread } = this.#host.session.view;
    const items: { action: ActionId; text: string }[] = [
      { action: "focus.channels", text: t("browse channels") },
      { action: "focus.servers", text: t("browse servers") },
    ];
    if (unread.length > 0) {
      const text = tn("read {n} unread channel", "read {n} unread channels", unread.length);
      items.unshift(
        { action: "channel.next_unread", text },
        { action: "app.inbox", text: t("see everything that waits for you") },
      );
    }
    return [
      { action: "app.switcher", text: t("go to a channel, person or server") },
      ...items,
      { action: "app.help", text: t("see every key") },
    ];
  }

  run(action: ActionId): void {
    const items = this.#items;
    const last = items.length - 1;
    if (action === "cursor.down") this.#cursor = Math.min(last, this.#cursor + 1);
    else if (action === "cursor.up") this.#cursor = Math.max(0, this.#cursor - 1);
    else if (action === "item.open") {
      const item = items[this.#cursor];
      if (item) this.#host.run(item.action);
    }
  }

  paint(canvas: Canvas, rect: Rect, focused: boolean): void {
    paintTitle(canvas, rect, t("Welcome"), focused);
    const { keymap } = this.#host.keys;
    const x = rect.x + 3;
    canvas.text(x, rect.y + 2, t("No channel is open yet."), "text", { bold: true });
    const items = this.#items;
    this.#cursor = Math.min(this.#cursor, items.length - 1);
    items.forEach(({ action, text }, index) => {
      const row = { x: rect.x + 1, y: rect.y + 4 + index, w: rect.w - 2, h: 1 };
      if (index === this.#cursor) paintMarker(canvas, row, focused);
      else canvas.hover(row, "background");
      canvas.text(x, row.y, keymap.hint(action, "composer"), "accent", { bold: true });
      canvas.text(x + 10, row.y, text, "text");
      canvas.hit({ rect: row, click: () => this.#host.run(action) });
    });
    const tip = t("h j k l and the arrow keys move everywhere.");
    wrapWords(tip, rect.w - 6).forEach((line, index) => {
      canvas.text(x, rect.y + 5 + items.length + index, line, "muted");
    });
  }
}
