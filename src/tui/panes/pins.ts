/** The pinned messages of the open channel. */
import { t } from "../../core/i18n.ts";
import { wrapWords } from "../../core/text.ts";
import type { ChatMessage } from "../../engine/generated/ChatMessage.ts";
import type { Canvas, Rect } from "../canvas.ts";
import type { ActionId } from "../keymap/actions.ts";
import type { Hint, Host } from "../layer.ts";
import { paintTitle } from "../parts.ts";
import { FoundList } from "./found.ts";
import type { Panel } from "./panel.ts";

export interface PinsOwner {
  focus(): void;
  close(): void;
  /** Go to a message in its channel. */
  goTo(message: ChatMessage, reply: boolean): void;
  /** Ask, and then take a message off the pins. */
  unpin(message: ChatMessage): void;
}

export class Pins implements Panel {
  readonly kind = "pins";
  readonly #host: Host;
  readonly #owner: PinsOwner;
  readonly #list: FoundList;
  #channelId = "";

  constructor(host: Host, owner: PinsOwner) {
    this.#host = host;
    this.#owner = owner;
    this.#list = new FoundList(host);
  }

  run(action: ActionId): boolean {
    if (this.#list.run(action)) return true;
    const { marked } = this.#list;
    const { session } = this.#host;
    switch (action) {
      case "item.open":
      case "message.reply":
        if (marked) this.#owner.goTo(marked, action === "message.reply");
        return true;
      case "message.pin":
        if (marked) this.#owner.unpin(marked);
        return true;
      case "message.retry":
        if (session.listLoad("pins")?.failed) void session.loadList("pins");
        return true;
      default:
        return false;
    }
  }

  hints(): Hint[] {
    const { keymap } = this.#host.keys;
    const { channel } = this.#host.session.main;
    return [
      { keys: "Enter", text: t("go to the message") },
      ...(channel?.pinnable
        ? [{ keys: keymap.hint("message.pin", "messages"), text: t("unpin") }]
        : []),
      { keys: "Esc", text: t("close") },
    ];
  }

  paint(canvas: Canvas, rect: Rect, focused: boolean): void {
    const { session } = this.#host;
    const { channel } = session.main;
    if (!channel) return;
    const pins = session.view.pins(channel.id);
    if (channel.id !== this.#channelId) {
      this.#channelId = channel.id;
      this.#list.reset();
    }
    canvas.fill(rect, "surface");
    canvas.hit({ rect, click: () => this.#owner.focus() });
    const { items } = pins;
    const right = items.length > 0 ? `${items.length}${pins.hasMore ? "+" : ""}` : "";
    paintTitle(canvas, rect, t("Pinned messages"), focused, { about: "", right });
    const load = session.listLoad("pins");
    if (!load) {
      const isNearEnd = pins.hasMore && this.#list.isNearEnd;
      if (!pins.loaded) queueMicrotask(() => void session.loadList("pins"));
      else if (isNearEnd) queueMicrotask(() => void session.loadList("pins", "older"));
    }
    const list = { ...rect, y: rect.y + 2, h: rect.h - 2 };
    if (items.length === 0 || load?.failed) {
      const key = this.#host.keys.keymap.hint("message.retry", "messages");
      const text = load?.failed
        ? t("Could not load messages: {reason} {key} tries again.", { reason: load.failed, key })
        : pins.loaded
          ? t("Nothing is pinned here.")
          : t("Loading…");
      const color = load?.failed ? "error" : "muted";
      wrapWords(text, rect.w - 4).forEach((line, index) => {
        canvas.text(rect.x + 2, list.y + index, line, color);
      });
      return;
    }
    const messages = items.map(({ message }) => message);
    this.#list.paint(canvas, list, messages, {
      focused,
      withChannel: false,
      open: (message) => this.#owner.goTo(message, false),
    });
  }
}
