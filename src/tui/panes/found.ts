/** Messages out of their channel, such as pins and search results: who, where, when and the start. */
import { fromNumber, readable } from "../../core/color.ts";
import { t } from "../../core/i18n.ts";
import { truncate, width, wrapWords } from "../../core/text.ts";
import type { ChatMessage } from "../../engine/generated/ChatMessage.ts";
import { quoteOf } from "../../render/message.ts";
import { clockTime, dayLabel, sameDay } from "../../render/time.ts";
import type { Canvas, Rect } from "../canvas.ts";
import type { ActionId } from "../keymap/actions.ts";
import type { Host } from "../layer.ts";
import { channelLabel, paintMarker } from "../parts.ts";

/** Rows of text for each message. */
const MAX_LINES = 3;

export interface FoundOptions {
  focused: boolean;
  /** Say in which channel each message is. */
  withChannel: boolean;
  open(message: ChatMessage): void;
}

export class FoundList {
  readonly #host: Host;
  /** The marked message, and where it was in case it disappears. */
  #cursor: string | null = null;
  #cursorAt = 0;
  #top = 0;
  #page = 1;
  #messages: readonly ChatMessage[] = [];

  constructor(host: Host) {
    this.#host = host;
  }

  get marked(): ChatMessage | null {
    return this.#messages[this.#at] ?? null;
  }

  get #at(): number {
    const at = this.#messages.findIndex(({ id }) => id === this.#cursor);
    return at >= 0 ? at : Math.max(0, Math.min(this.#cursorAt, this.#messages.length - 1));
  }

  /** Whether the end of the list is near what is on screen. */
  get isNearEnd(): boolean {
    return this.#top + 2 * this.#page >= this.#messages.length;
  }

  reset(): void {
    this.#cursor = null;
    this.#cursorAt = 0;
    this.#top = 0;
  }

  move(by: number): void {
    const at = Math.max(0, Math.min(this.#messages.length - 1, this.#at + by));
    this.#cursor = this.#messages[at]?.id ?? null;
  }

  /** The keys for moving. Returns whether it was one. */
  run(action: ActionId): boolean {
    const steps: Partial<Record<ActionId, number>> = {
      "cursor.down": 1,
      "cursor.up": -1,
      "cursor.top": -Infinity,
      "cursor.bottom": Infinity,
      "half.down": Math.ceil(this.#page / 2),
      "half.up": -Math.ceil(this.#page / 2),
      "page.down": this.#page,
      "page.up": -this.#page,
    };
    const by = steps[action];
    if (by !== undefined) this.move(by);
    return by !== undefined;
  }

  #linesOf(message: ChatMessage, columns: number): string[] {
    const { glyphs, settings } = this.#host;
    const clock = settings.appearance.time_format;
    const options = { glyphs, clock, now: Date.now(), names: message.names };
    const lines = wrapWords(quoteOf(message, options) || t("(no text)"), columns);
    const last = lines[MAX_LINES - 1];
    if (lines.length <= MAX_LINES || last === undefined) return lines;
    return [...lines.slice(0, MAX_LINES - 1), truncate(`${last} …`, columns)];
  }

  paint(
    canvas: Canvas,
    rect: Rect,
    messages: readonly ChatMessage[],
    { focused, withChannel, open }: FoundOptions,
  ): void {
    this.#messages = messages;
    const at = this.#at;
    this.#cursorAt = at;
    this.#cursor = messages[at]?.id ?? null;
    const columns = rect.w - 4;
    const heights = messages.map((message) => 2 + this.#linesOf(message, columns).length);
    // Scroll by whole messages, so that the marked one is on screen.
    this.#top = Math.min(this.#top, at);
    const height = (from: number, to: number): number =>
      heights.slice(from, to + 1).reduce((sum, rows) => sum + rows, 0);
    while (this.#top < at && height(this.#top, at) - 1 > rect.h) this.#top++;
    canvas.hit({ rect, wheel: (direction) => this.move(direction) });
    let { y } = rect;
    let shown = 0;
    canvas.clip(rect, () => {
      for (let index = this.#top; index < messages.length && y < rect.y + rect.h; index++) {
        const message = messages[index]!;
        const area = { ...rect, y, h: heights[index]! - 1 };
        if (index === at) paintMarker(canvas, area, focused);
        else canvas.hover(area);
        this.#paintOne(canvas, area, message, withChannel);
        canvas.hit({
          rect: area,
          click: () => {
            this.#cursor = message.id;
            open(message);
          },
        });
        y += area.h + 1;
        if (y <= rect.y + rect.h + 1) shown++;
      }
    });
    this.#page = Math.max(1, shown);
  }

  #paintOne(canvas: Canvas, area: Rect, message: ChatMessage, withChannel: boolean): void {
    const { session, settings } = this.#host;
    const { x, y, w } = area;
    const now = Date.now();
    const { timestamp, authorColor } = message;
    const time = clockTime(timestamp, settings.appearance.time_format);
    const when = sameDay(timestamp, now) ? time : dayLabel(timestamp, now);
    const right = canvas.textRight(x + w - 1, y, when, "muted") - 2;
    const color = authorColor
      ? readable(fromNumber(authorColor), canvas.theme.surface)
      : ("text" as const);
    const name = truncate(message.authorName, Math.floor((right - x) / (withChannel ? 2 : 1)));
    canvas.text(x + 2, y, name, color, { bold: true });
    if (withChannel) {
      const item = session.find(message.channelId);
      const label = item ? channelLabel(item) : t("no longer available");
      const left = x + 4 + width(name);
      canvas.text(left, y, truncate(label, right - left), "muted");
    }
    this.#linesOf(message, w - 4).forEach((line, index) => {
      canvas.text(x + 2, y + 1 + index, line, "text");
    });
  }
}
