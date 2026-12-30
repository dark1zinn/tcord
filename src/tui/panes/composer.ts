/** The text box. What it holds lives in the session's drafts, one for each channel. */
import { t } from "../../core/i18n.ts";
import { truncate } from "../../core/text.ts";
import { clockTime } from "../../render/time.ts";
import { MAX_MESSAGE, messageLength } from "../../session/session.ts";
import type { Canvas, Rect } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { Key } from "../keymap/keys.ts";
import type { Host } from "../layer.ts";
import { channelLabel } from "../parts.ts";

const MAX_ROWS = 10;
const MAX_ROWS_LOW = 3;
/** The length is shown from here on. */
const COUNT_FROM = 1800;

export class Composer {
  readonly #host: Host;
  readonly #focus: () => void;
  readonly #input = new TextInput({ multiline: true });

  constructor(host: Host, focus: () => void) {
    this.#host = host;
    this.#focus = focus;
  }

  /** The open channel, if the user may write there. */
  get #channel() {
    const { channel } = this.#host.session.view;
    return channel?.writable ? channel : null;
  }

  get isUsable(): boolean {
    return this.#channel !== null;
  }

  /** Show what belongs to the open channel. */
  #sync(): void {
    const { session } = this.#host;
    const { channel } = session.view;
    if (!channel) return;
    const { text, cursor } = session.drafts.current(channel.id);
    if (text !== this.#input.text || cursor !== this.#input.cursor) this.#input.set(text, cursor);
  }

  get isEmpty(): boolean {
    this.#sync();
    return this.#input.text === "";
  }

  key(key: Key): void {
    if (!this.isUsable) return;
    this.#sync();
    if (this.#input.key(key)) this.#save();
  }

  paste(text: string): void {
    if (!this.isUsable) return;
    this.#sync();
    this.#input.insert(text);
    this.#save();
  }

  #save(): void {
    this.#host.session.type(this.#input.text, this.#input.cursor);
  }

  /** What is being answered or edited. */
  get #banner(): string | null {
    const { session, settings, keys, glyphs } = this.#host;
    const { channel, history } = session.view;
    if (!channel) return null;
    const cancel = keys.keymap.hint("composer.cancel", "composer");
    const edit = session.drafts.edit(channel.id);
    if (edit) {
      const message = history.messages.find(({ id }) => id === edit.messageId);
      const time = message && clockTime(message.timestamp, settings.appearance.time_format);
      const text = time
        ? t("Editing your message from {time}", { time })
        : t("Editing your message");
      return `${glyphs.draft} ${text}   ${cancel} ${t("cancel, your draft comes back")}`;
    }
    const { reply } = session.drafts.draft(channel.id);
    if (!reply) return null;
    const text = t("Reply to {name}: {text}", { name: reply.author, text: reply.preview });
    return `${glyphs.reply} ${text}`;
  }

  /** The rows it needs, with its border. */
  heightFor(area: Rect, isLow: boolean): number {
    if (!this.#host.session.view.channel) return 0;
    this.#sync();
    const most = isLow ? MAX_ROWS_LOW : Math.min(MAX_ROWS, Math.floor(area.h * 0.4));
    const { rows } = this.#input.layout(area.w - 4);
    return Math.min(rows.length, Math.max(1, most)) + 2 + (this.#banner ? 1 : 0);
  }

  paint(canvas: Canvas, rect: Rect, focused: boolean): void {
    const { session } = this.#host;
    const { channel } = session.view;
    if (!channel) return;
    canvas.hit({ rect, click: this.#focus });
    let { y, h } = rect;
    const banner = this.#banner;
    if (banner) {
      canvas.text(rect.x + 1, y, truncate(banner, rect.w - 2), "accent");
      y++;
      h--;
    }
    const box = { x: rect.x, y, w: rect.w, h };
    canvas.box(box, focused, focused ? "accent" : "border");
    const inner = { x: rect.x + 2, y: y + 1, w: rect.w - 4, h: h - 2 };
    if (!this.isUsable) {
      const text = t("You don't have permission to write here.");
      canvas.text(inner.x, inner.y, truncate(text, inner.w), "muted");
      return;
    }
    const hint = truncate(t("Message {target}", { target: channelLabel(channel) }), inner.w);
    this.#input.paint(canvas, inner, focused, hint, () => {
      this.#save();
      this.#focus();
    });
    const length = messageLength(this.#input.text);
    if (length >= COUNT_FROM) {
      const text = ` ${length}/${MAX_MESSAGE} `;
      const color = length > MAX_MESSAGE ? "error" : "muted";
      canvas.textRight(rect.x + rect.w - 2, y + h - 1, text, color, { bold: true });
    }
  }
}
