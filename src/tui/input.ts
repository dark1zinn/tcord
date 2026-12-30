/** Editable text: a line in a form, or the text box with its rows. */
import { graphemes, takeCells, width } from "../core/text.ts";
import type { Canvas, Rect } from "./canvas.ts";
import type { Key } from "./keymap/keys.ts";

export interface InputOptions {
  /** Whether it can hold line breaks. */
  multiline?: boolean;
  /** Shown as dots. */
  secret?: boolean;
}

/** A row on screen: the part of the text from `start` to `end`. */
interface TextRow {
  start: number;
  end: number;
}

const WORD = /[\p{L}\p{N}_]/u;

/** Break `text` into rows of at most `max` cells, after a space where there is one. */
function rowsOf(text: string, max: number): TextRow[] {
  const rows: TextRow[] = [];
  let start = 0;
  for (const line of text.split("\n")) {
    const end = start + line.length;
    let at = start;
    let used = 0;
    /** Where the row can break: after the last space. */
    let space = -1;
    for (const part of graphemes(line)) {
      const size = width(part);
      if (used + size > max && at > start) {
        const split = space > start ? space : at;
        rows.push({ start, end: split });
        start = split;
        used = width(text.slice(split, at));
        space = -1;
      }
      used += size;
      at += part.length;
      if (part === " ") space = at;
    }
    rows.push({ start, end });
    start = end + 1;
  }
  return rows;
}

export class TextInput {
  text = "";
  /** Where typing goes, between two characters. */
  cursor = 0;
  /** Parts that stand for something, such as a person. */
  marks: readonly { at: number; text: string }[] = [];
  readonly #multiline: boolean;
  readonly #secret: boolean;
  /** The width it was drawn with, for moving up and down. */
  #width = 80;
  /** The column to return to after moving over shorter rows. */
  #column: number | null = null;

  constructor(options: InputOptions = {}) {
    this.#multiline = options.multiline ?? false;
    this.#secret = options.secret ?? false;
  }

  set(text: string, cursor = text.length): void {
    this.text = text;
    this.cursor = Math.min(cursor, text.length);
    this.#column = null;
  }

  /** Type or paste. What cannot be shown is left out. */
  insert(text: string): void {
    const lines = text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
    const clean = (this.#multiline ? lines : lines.replace(/\n/g, " ")).replace(
      /[^\P{Cc}\n]/gu,
      "",
    );
    this.set(
      this.text.slice(0, this.cursor) + clean + this.text.slice(this.cursor),
      this.cursor + clean.length,
    );
  }

  #delete(from: number, to: number): void {
    this.set(this.text.slice(0, from) + this.text.slice(to), from);
  }

  #before(): number {
    const last = graphemes(this.text.slice(0, this.cursor)).at(-1);
    return this.cursor - (last?.length ?? 0);
  }

  #after(): number {
    const [first] = graphemes(this.text.slice(this.cursor));
    return this.cursor + (first?.length ?? 0);
  }

  #wordStart(): number {
    let at = this.cursor;
    while (at > 0 && !WORD.test(this.text.charAt(at - 1))) at--;
    while (at > 0 && WORD.test(this.text.charAt(at - 1))) at--;
    return at;
  }

  #wordEnd(): number {
    let at = this.cursor;
    while (at < this.text.length && !WORD.test(this.text.charAt(at))) at++;
    while (at < this.text.length && WORD.test(this.text.charAt(at))) at++;
    return at;
  }

  #lineStart(): number {
    return this.text.lastIndexOf("\n", this.cursor - 1) + 1;
  }

  #lineEnd(): number {
    const end = this.text.indexOf("\n", this.cursor);
    return end < 0 ? this.text.length : end;
  }

  /** Edit or move. Returns false for a key that means nothing here. */
  key(key: Key): boolean {
    if ([...key].length === 1) {
      this.insert(key);
      return true;
    }
    switch (key) {
      case "space":
        this.insert(" ");
        return true;
      case "backspace":
        this.#delete(this.#before(), this.cursor);
        return true;
      case "delete":
        this.#delete(this.cursor, this.#after());
        return true;
      case "ctrl+w":
      case "ctrl+backspace":
      case "alt+backspace":
        this.#delete(this.#wordStart(), this.cursor);
        return true;
      case "ctrl+u":
        this.#delete(this.#lineStart(), this.cursor);
        return true;
      case "left":
        return this.#move(this.#before());
      case "right":
        return this.#move(this.#after());
      case "ctrl+left":
        return this.#move(this.#wordStart());
      case "ctrl+right":
        return this.#move(this.#wordEnd());
      case "home":
      case "ctrl+a":
        return this.#move(this.#lineStart());
      case "end":
      case "ctrl+e":
        return this.#move(this.#lineEnd());
      case "up":
        return this.#moveRow(-1);
      case "down":
        return this.#moveRow(1);
      default:
        return false;
    }
  }

  #move(to: number): boolean {
    this.cursor = to;
    this.#column = null;
    return true;
  }

  /** Returns false in the first or last row. */
  #moveRow(direction: -1 | 1): boolean {
    const { rows, row, column } = this.layout(this.#width);
    const target = rows[row + direction];
    if (!target) return false;
    const goal = this.#column ?? column;
    const start = takeCells(this.text.slice(target.start, target.end), goal);
    this.cursor = target.start + start.length;
    this.#column = goal;
    return true;
  }

  /** The rows for a width, and where the cursor is in them. */
  layout(columns: number): { rows: TextRow[]; row: number; column: number } {
    this.#width = columns;
    // The cursor needs a cell after the last character.
    const rows = this.#multiline
      ? rowsOf(this.text, Math.max(1, columns - 1))
      : [{ start: 0, end: this.text.length }];
    const row = rows.findLastIndex(({ start }) => start <= this.cursor);
    const start = rows[row]?.start ?? 0;
    return { rows, row, column: width(this.text.slice(start, this.cursor)) };
  }

  /**
   * Draw it into `rect`, scrolled to the cursor. `placeholder` shows while it is empty. A click
   * puts the cursor there and calls `clicked`.
   */
  paint(
    canvas: Canvas,
    rect: Rect,
    focused: boolean,
    placeholder = "",
    clicked: () => void = () => {},
  ): void {
    const { rows, row, column } = this.layout(rect.w);
    const left = this.#multiline ? 0 : Math.max(0, column - rect.w + 1);
    const top = Math.max(0, row - rect.h + 1);
    canvas.hit({
      rect,
      click: (x, y) => {
        const target = rows[Math.min(rows.length - 1, y - rect.y + top)];
        if (!target) return;
        const line = this.text.slice(target.start, target.end);
        this.#move(target.start + takeCells(line, x - rect.x + left).length);
        clicked();
      },
    });
    canvas.clip(rect, () => {
      if (!this.text) canvas.text(rect.x, rect.y, placeholder, "muted");
      rows.slice(top, top + rect.h).forEach(({ start, end }, index) => {
        const text = this.text.slice(start, end);
        const shown = this.#secret ? "•".repeat(graphemes(text).length) : text;
        // One cell more than fits, so that no `…` appears where more can be typed.
        const area = { ...rect, w: rect.w + 1 };
        canvas.clip(area, () => {
          canvas.text(rect.x - left, rect.y + index, takeCells(shown, left + rect.w), "text");
          for (const mark of this.marks) {
            const from = Math.max(start, mark.at);
            const part = this.text.slice(from, Math.min(end, mark.at + mark.text.length));
            const x = rect.x - left + width(this.text.slice(start, from));
            if (part && from < end) canvas.text(x, rect.y + index, part, "accent");
          }
        });
      });
    });
    if (focused) canvas.cursor = { x: rect.x + column - left, y: rect.y + row - top };
  }
}
