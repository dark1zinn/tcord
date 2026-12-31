/** Choosing one or several things from a list: answers of a poll, or what an app asks for. */
import { t, tn } from "../../core/i18n.ts";
import { fold, truncate, width } from "../../core/text.ts";
import type { Color } from "../../render/line.ts";
import type { Canvas } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { paintPopup } from "../menu.ts";
import { paintMarker, scrollTo } from "../parts.ts";

export interface Option {
  id: string;
  label: string;
  note: string;
  color?: Color;
}

export interface Choice {
  title: string;
  /** What fits a text. */
  find(query: string): readonly Option[];
  /** Without a text it finds only some of them. */
  isOpen: boolean;
  /** Chosen from the start. */
  chosen: readonly Option[];
  min: number;
  max: number;
  /** What `Enter` does, such as "vote". */
  yes: string;
  done(ids: string[]): void;
}

/** Options that are all there, by any part of their text. */
export const among =
  (options: readonly Option[]) =>
  (query: string): readonly Option[] =>
    options.filter(({ label, note }) => fold(`${label} ${note}`).includes(fold(query)));

const COLUMNS = 60;
const ROWS = 14;
/** With fewer there is no need to look for one. */
const MANY = 10;

export class ChooseView implements Layer {
  readonly #host: Host;
  readonly #choice: Choice;
  readonly #input = new TextInput();
  readonly #isSearchable: boolean;
  #chosen: Option[];
  /** The user changed something, so what is chosen now is what they want. */
  #isChanged = false;
  #cursor: number;
  #top = 0;

  constructor(host: Host, choice: Choice, marked?: string) {
    this.#host = host;
    this.#choice = choice;
    this.#chosen = [...choice.chosen];
    const all = choice.find("");
    this.#isSearchable = choice.isOpen || all.length > MANY;
    const first = marked ?? choice.chosen[0]?.id;
    this.#cursor = Math.max(
      0,
      all.findIndex(({ id }) => id === first),
    );
  }

  get #options(): readonly Option[] {
    return this.#choice.find(this.#input.text);
  }

  #isChosen({ id }: Option): boolean {
    return this.#chosen.some((other) => other.id === id);
  }

  key(key: Key): void {
    const last = this.#options.length - 1;
    const marked = this.#options[this.#cursor];
    switch (key) {
      case "escape":
        return this.#host.remove(this);
      case "enter":
        return this.#accept(marked);
      case "down":
        this.#cursor = this.#cursor >= last ? 0 : this.#cursor + 1;
        return;
      case "up":
        this.#cursor = this.#cursor <= 0 ? Math.max(0, last) : this.#cursor - 1;
        return;
      case "tab":
        if (marked) this.#toggle(marked);
        return;
      default:
        break;
    }
    if (this.#isSearchable) {
      const before = this.#input.text;
      this.#input.key(key);
      if (this.#input.text !== before) this.#cursor = 0;
    } else if (key === "space" && marked) this.#toggle(marked);
    else if (key === "j") this.key("down");
    else if (key === "k") this.key("up");
  }

  paste(text: string): void {
    if (this.#isSearchable) this.#input.insert(text);
  }

  #toggle(option: Option): void {
    const { max } = this.#choice;
    if (this.#isChosen(option)) this.#chosen = this.#chosen.filter(({ id }) => id !== option.id);
    else if (max === 1) this.#chosen = [option];
    else if (this.#chosen.length >= max) {
      const text = tn("Choose at most {n}.", "Choose at most {n}.", max);
      return this.#host.notify(text, "info");
    } else this.#chosen.push(option);
    this.#isChanged = true;
  }

  #accept(marked: Option | undefined): void {
    const { min, max, done } = this.#choice;
    // One of several is chosen with one key. The one that is chosen already can be taken back.
    if (marked && (max === 1 || (!this.#isChanged && this.#chosen.length === 0))) {
      const isBack = this.#isChosen(marked) && !this.#isChanged && min === 0;
      this.#chosen = isBack ? [] : [marked];
    }
    if (this.#chosen.length < min) {
      const text = tn("Choose at least {n}.", "Choose at least {n}.", min);
      return this.#host.notify(text, "info");
    }
    this.#host.remove(this);
    done(this.#chosen.map(({ id }) => id));
  }

  hints(): Hint[] {
    const { max, yes } = this.#choice;
    return [
      { keys: "Enter", text: yes },
      ...(max > 1 ? [{ keys: this.#isSearchable ? "Tab" : "Space", text: t("choose") }] : []),
      { keys: "Up/Down", text: t("move") },
      { keys: "Esc", text: t("cancel") },
    ];
  }

  paint(canvas: Canvas): void {
    const { title, max } = this.#choice;
    const options = this.#options;
    const head = this.#isSearchable ? 2 : 0;
    const wanted = this.#isSearchable ? ROWS : options.length;
    const rows = Math.max(1, Math.min(wanted, ROWS, canvas.area.h - 3 - head));
    const inner = paintPopup(canvas, title, COLUMNS, rows + head, {
      close: () => this.#host.remove(this),
    });
    canvas.clip(inner, () => {
      const { x, w } = inner;
      const y = inner.y + head;
      if (head > 0) {
        const box = { x: x + 1, y: inner.y, w: w - 2, h: 1 };
        this.#input.paint(canvas, box, true, t("type a name"));
        canvas.rule(x, inner.y + 1, w, canvas.glyphs.line, "border");
      }
      if (options.length === 0) canvas.text(x + 1, y, t("Nothing matches."), "muted");
      this.#cursor = Math.max(0, Math.min(this.#cursor, options.length - 1));
      this.#top = scrollTo(this.#top, this.#cursor, options.length, rows);
      canvas.hit({
        rect: { x, y, w, h: rows },
        wheel: (direction) => {
          const last = options.length - 1;
          this.#cursor = Math.max(0, Math.min(last, this.#cursor + direction));
        },
      });
      options.slice(this.#top, this.#top + rows).forEach((option, index) => {
        const row = { x, y: y + index, w, h: 1 };
        if (this.#top + index === this.#cursor) paintMarker(canvas, row, true);
        else canvas.hover(row);
        const isChosen = this.#isChosen(option);
        const mark = isChosen ? canvas.glyphs.unread : canvas.glyphs.offline;
        canvas.text(x + 2, row.y, mark, isChosen ? "accent" : "muted");
        const note = truncate(option.note, Math.floor(w / 2));
        const label = truncate(option.label, w - 6 - width(note));
        canvas.text(x + 4, row.y, label, option.color ?? "text", { bold: isChosen });
        canvas.textRight(x + w - 1, row.y, note, "muted");
        canvas.hit({
          rect: row,
          click: () => {
            this.#cursor = this.#top + index;
            if (max > 1) this.#toggle(option);
            else this.#accept(option);
          },
        });
      });
    });
  }
}
