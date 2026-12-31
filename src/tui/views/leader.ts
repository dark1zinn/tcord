/** What the next key does after `Space`. It waits as long as it takes. */
import { t } from "../../core/i18n.ts";
import { truncate } from "../../core/text.ts";
import type { Canvas } from "../canvas.ts";
import { ACTIONS, type ActionId } from "../keymap/actions.ts";
import { displayKey, type Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { paintPopup } from "../menu.ts";

const NEXT: readonly (readonly [Key, ActionId])[] = [
  ["space", "app.switcher"],
  ["u", "channel.next_unread"],
  ["w", "focus.servers"],
  ["c", "focus.channels"],
  ["d", "guild.direct"],
  ["/", "app.search"],
  ["f", "channels.filter"],
  ["i", "app.inbox"],
  ["z", "layout.zoom"],
  ["p", "channel.pins"],
  ["t", "channel.thread"],
  ["m", "channel.members"],
  ["r", "channel.mark_read"],
  ["s", "app.settings"],
  ["h", "app.help"],
  ["?", "app.palette"],
];
const COLUMN = 41;

export class Leader implements Layer {
  readonly #host: Host;

  constructor(host: Host) {
    this.#host = host;
  }

  key(key: Key): void {
    const next = NEXT.find(([other]) => other === key);
    if (!next && key !== "escape") return;
    this.#host.remove(this);
    if (next) this.#host.run(next[1]);
  }

  hints(): Hint[] {
    return [{ keys: "Esc", text: t("cancel") }];
  }

  paint(canvas: Canvas): void {
    const columns = canvas.area.w >= 2 * COLUMN + 6 ? 2 : 1;
    const rows = Math.ceil(NEXT.length / columns);
    const inner = paintPopup(canvas, `${displayKey("space")} …`, columns * COLUMN, rows, {
      close: () => this.#host.remove(this),
    });
    canvas.clip(inner, () => {
      NEXT.forEach(([key, action], index) => {
        const x = inner.x + COLUMN * Math.floor(index / rows);
        const y = inner.y + (index % rows);
        canvas.hover({ x, y, w: COLUMN, h: 1 });
        canvas.text(x, y, displayKey(key), "accent", { bold: true });
        canvas.text(x + 7, y, truncate(t(ACTIONS[action].text), COLUMN - 8), "text");
        canvas.hit({ rect: { x, y, w: COLUMN, h: 1 }, click: () => this.key(key) });
      });
    });
  }
}
