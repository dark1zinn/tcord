/** Choose an emoji by typing a part of its name. */
import { t } from "../../core/i18n.ts";
import { fold, truncate, width } from "../../core/text.ts";
import type { Emoji } from "../../engine/generated/Emoji.ts";
import type { EmojiGroup } from "../../engine/generated/EmojiGroup.ts";
import {
  allEmoji,
  type EmojiEntry,
  findEmoji,
  searchEmoji,
  withNear,
} from "../../session/emoji.ts";
import type { Canvas } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { paintPopup } from "../menu.ts";
import { paintEmoji, paintMarker, scrollTo } from "../parts.ts";

export interface EmojiChoice {
  title: string;
  /** Shown first, with something to say about them. */
  first: readonly { emoji: Emoji; note: string }[];
  /** Of servers. Null offers nothing but `first`. */
  groups: readonly EmojiGroup[] | null;
  pick(emoji: Emoji): void;
}

const COLUMNS = 60;
const ROWS = 12;

export class EmojiPicker implements Layer {
  readonly #host: Host;
  readonly #choice: EmojiChoice;
  readonly #input = new TextInput();
  #entries: readonly EmojiEntry[] = [];
  #matches: readonly EmojiEntry[] = [];
  #cursor = 0;
  #top = 0;

  constructor(host: Host, choice: EmojiChoice) {
    this.#host = host;
    this.#choice = choice;
    void this.#load();
  }

  async #load(): Promise<void> {
    const { first, groups } = this.#choice;
    const all = groups ? await allEmoji(groups) : [];
    const top = first.map(({ emoji, note }) => {
      const name = emoji.id === null ? "" : emoji.name;
      const known = findEmoji(all, emoji) ?? { emoji, name, words: [fold(name)], isNear: true };
      return { ...known, note };
    });
    const recent = this.#host.session.recentEmoji
      .filter((emoji) => !findEmoji(top, emoji))
      .map((emoji) => findEmoji(all, emoji))
      .filter((entry) => entry !== undefined);
    this.#entries = withNear([...top, ...recent], all);
    this.#search();
    this.#host.redraw();
  }

  #search(): void {
    this.#cursor = 0;
    this.#top = 0;
    this.#matches = searchEmoji(this.#entries, this.#input.text);
  }

  #move(by: number): void {
    this.#cursor = Math.max(0, Math.min(this.#matches.length - 1, this.#cursor + by));
  }

  key(key: Key): void {
    switch (key) {
      case "escape":
        return this.#host.remove(this);
      case "enter":
        return this.#pick(this.#matches[this.#cursor]);
      case "down":
      case "tab":
        return this.#move(1);
      case "up":
      case "shift+tab":
        return this.#move(-1);
      case "pagedown":
        return this.#move(ROWS);
      case "pageup":
        return this.#move(-ROWS);
      default: {
        const before = this.#input.text;
        this.#input.key(key);
        if (this.#input.text !== before) this.#search();
      }
    }
  }

  paste(text: string): void {
    this.#input.insert(text);
    this.#search();
  }

  #pick(entry: EmojiEntry | undefined): void {
    if (!entry) return;
    this.#host.remove(this);
    this.#choice.pick(entry.emoji);
  }

  hints(): Hint[] {
    return [
      { keys: "Enter", text: t("choose") },
      { keys: "Up/Down", text: t("move") },
      { keys: "Esc", text: t("close") },
    ];
  }

  paint(canvas: Canvas): void {
    const rows = Math.min(ROWS, canvas.area.h - 5);
    const inner = paintPopup(canvas, this.#choice.title, COLUMNS, rows + 2, {
      close: () => this.#host.remove(this),
    });
    canvas.clip(inner, () => {
      const { x, y, w } = inner;
      this.#input.paint(canvas, { x: x + 1, y, w: w - 2, h: 1 }, true, t("type a name"));
      canvas.rule(x, y + 1, w, canvas.glyphs.line, "border");
      this.#paintMatches(canvas, x, y + 2, w, rows);
    });
  }

  #paintMatches(canvas: Canvas, x: number, y: number, w: number, rows: number): void {
    if (this.#matches.length === 0) {
      canvas.text(x + 1, y, this.#entries.length > 0 ? t("Nothing matches.") : "", "muted");
      return;
    }
    this.#top = scrollTo(this.#top, this.#cursor, this.#matches.length, rows);
    canvas.hit({
      rect: { x, y, w, h: rows },
      wheel: (direction) => this.#move(direction),
    });
    this.#matches.slice(this.#top, this.#top + rows).forEach((entry, index) => {
      const row = { x, y: y + index, w, h: 1 };
      const isMarked = this.#top + index === this.#cursor;
      if (isMarked) paintMarker(canvas, row, true);
      else canvas.hover(row);
      const left = x + 2 + paintEmoji(canvas, this.#host, x + 2, row.y, entry.emoji) + 1;
      const note = truncate(entry.note, Math.floor(w / 2));
      const room = x + w - 1 - width(note) - 2 - left;
      canvas.text(left, row.y, truncate(entry.name, room), "text", { bold: isMarked });
      canvas.textRight(x + w - 1, row.y, note, "muted");
      canvas.hit({ rect: row, click: () => this.#pick(entry) });
    });
  }
}
