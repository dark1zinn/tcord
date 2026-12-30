/** Choose an emoji by typing a part of its name. */
import { textEmoji } from "../../core/emoji.ts";
import { t } from "../../core/i18n.ts";
import { fold, fuzzy, truncate, width } from "../../core/text.ts";
import type { Emoji } from "../../engine/generated/Emoji.ts";
import type { EmojiGroup } from "../../engine/generated/EmojiGroup.ts";
import * as cdn from "../../render/cdn.ts";
import { sameEmoji } from "../../session/memory.ts";
import type { Canvas } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { paintPopup } from "../menu.ts";
import { paintMarker, scrollTo } from "../parts.ts";

interface Entry {
  emoji: Emoji;
  name: string;
  /** Its meaning, its server, or why it is on top. */
  note: string;
  /** For searching, folded. */
  words: readonly string[];
  /** On top while nothing is searched, and before others that match as well. */
  isNear: boolean;
}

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
const PICTURE = { cols: 2, rows: 1 };

export class EmojiPicker implements Layer {
  readonly #host: Host;
  readonly #choice: EmojiChoice;
  readonly #input = new TextInput();
  #entries: Entry[] = [];
  #matches: Entry[] = [];
  #cursor = 0;
  #top = 0;

  constructor(host: Host, choice: EmojiChoice) {
    this.#host = host;
    this.#choice = choice;
    void this.#load();
  }

  async #load(): Promise<void> {
    const { first, groups } = this.#choice;
    const all: Entry[] = [];
    if (groups) {
      for (const { guildName, emojis } of groups) {
        for (const emoji of emojis) {
          const words = [fold(emoji.name), fold(guildName)];
          all.push({ emoji, name: emoji.name, note: guildName, words, isNear: false });
        }
      }
      for (const { emoji, name, label, words } of await textEmoji()) {
        const plain = { id: null, name: emoji, animated: false };
        all.push({ emoji: plain, name, note: label, words, isNear: false });
      }
    }
    const find = (emoji: Emoji): Entry | undefined =>
      all.find((entry) => sameEmoji(entry.emoji, emoji));
    const top = first.map(({ emoji, note }) => {
      const name = emoji.id === null ? "" : emoji.name;
      const known = find(emoji) ?? { emoji, name, note, words: [fold(name)], isNear: true };
      return { ...known, note, isNear: true };
    });
    const recent = this.#host.session.recentEmoji
      .filter((emoji) => !first.some((other) => sameEmoji(other.emoji, emoji)))
      .map(find)
      .filter((entry) => entry !== undefined)
      .map((entry) => ({ ...entry, isNear: true }));
    const near = [...top, ...recent];
    this.#entries = [
      ...near,
      ...all.filter(({ emoji }) => !near.some((other) => sameEmoji(other.emoji, emoji))),
    ];
    this.#search();
    this.#host.redraw();
  }

  #search(): void {
    // Discord's way to write them works too.
    const words = fold(this.#input.text.replaceAll(":", " ")).split(/\s+/).filter(Boolean);
    this.#cursor = 0;
    this.#top = 0;
    const scoreOf = (entry: Entry): number => {
      let score = 0;
      for (const word of words) {
        let best = 0;
        for (const [index, own] of entry.words.entries()) {
          const found = fuzzy(word, own);
          // The whole word counts more than its start, and the name on screen, which is the
          // first one, more than any keyword.
          const [whole, start] = index === 0 ? [40, 30] : [20, 10];
          const bonus = own === word ? whole : own.startsWith(word) ? start : 0;
          best = Math.max(best, found && found + bonus);
        }
        if (best === 0) return 0;
        score += best;
      }
      return score;
    };
    this.#matches =
      words.length === 0
        ? this.#entries
        : this.#entries
            .map((entry) => ({ entry, score: scoreOf(entry) }))
            .filter(({ score }) => score > 0)
            .sort(
              (one, other) =>
                other.score - one.score ||
                Number(other.entry.isNear) - Number(one.entry.isNear) ||
                one.entry.name.length - other.entry.name.length,
            )
            .map(({ entry }) => entry);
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

  #pick(entry: Entry | undefined): void {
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
      const left = x + 2 + this.#paintEmoji(canvas, x + 2, row.y, entry.emoji) + 1;
      const note = truncate(entry.note, Math.floor(w / 2));
      const room = x + w - 1 - width(note) - 2 - left;
      canvas.text(left, row.y, truncate(entry.name, room), "text", { bold: isMarked });
      canvas.textRight(x + w - 1, row.y, note, "muted");
      canvas.hit({ rect: row, click: () => this.#pick(entry) });
    });
  }

  /** Returns the cells it takes: always the same, so that the names stand in a column. */
  #paintEmoji(canvas: Canvas, x: number, y: number, { id, name, animated }: Emoji): number {
    const { pictures, settings } = this.#host;
    if (id === null) canvas.text(x, y, name, "text");
    else if (pictures.protocol === "kitty" && settings.appearance.show_images) {
      const remote = cdn.emoji(id, animated, 2 * pictures.cell.width);
      pictures.draw(canvas, { ...remote, ...PICTURE, fit: "contain" }, 0, x, y);
    } else canvas.text(x, y, "::", "muted");
    return PICTURE.cols;
  }
}
