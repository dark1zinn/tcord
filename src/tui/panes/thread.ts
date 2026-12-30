/** A thread beside its channel, with its own text box. */
import { t } from "../../core/i18n.ts";
import type { Room } from "../../session/room.ts";
import type { Canvas, Rect } from "../canvas.ts";
import type { ActionId } from "../keymap/actions.ts";
import type { Hint, Host } from "../layer.ts";
import { paintTitle } from "../parts.ts";
import { Conversation, type Part } from "../views/conversation.ts";
import type { Panel } from "./panel.ts";

export interface ThreadOwner {
  focus(): void;
  /** Show it in place of the channel. */
  enlarge(): void;
  openThread(threadId: string): void;
  showProfile(userId: string): void;
}

export class ThreadPane implements Panel {
  readonly kind = "thread";
  readonly #host: Host;
  readonly #owner: ThreadOwner;
  readonly conversation: Conversation;
  part: Part = "messages";

  constructor(host: Host, room: Room, owner: ThreadOwner) {
    this.#host = host;
    this.#owner = owner;
    this.conversation = new Conversation(host, room, {
      focus: (part) => {
        this.part = part;
        owner.focus();
      },
      openThread: owner.openThread,
      showProfile: owner.showProfile,
    });
  }

  run(action: ActionId): boolean {
    switch (action) {
      case "focus.composer":
        this.part = "composer";
        return true;
      case "layout.zoom":
        this.#owner.enlarge();
        return true;
      case "item.back":
        return this.conversation.room.cancel();
      default:
        return this.conversation.run(action);
    }
  }

  hints(): Hint[] {
    const { keymap } = this.#host.keys;
    return [
      ...this.conversation.hints(this.part),
      ...(this.part === "messages" ? [{ keys: "Esc", text: t("close") }] : []),
      { keys: keymap.hint("layout.zoom", this.part), text: t("full width") },
    ];
  }

  paint(canvas: Canvas, rect: Rect, focused: boolean): void {
    const { channel } = this.conversation.room;
    if (!channel) return;
    const title = `${canvas.glyphs.thread} ${channel.title}`;
    paintTitle(canvas, rect, title, focused, { about: "" });
    const area = { ...rect, y: rect.y + 1, h: rect.h - 1 };
    this.conversation.paint(canvas, area, focused ? this.part : null, rect.h < 20);
  }
}
