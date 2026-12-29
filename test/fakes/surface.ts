/** A drawing surface that keeps its cells as text and remembers their colours. */
import type { RGBA } from "@opentui/core";
import type { Hex } from "../../src/core/color.ts";
import { graphemes, width } from "../../src/core/text.ts";
import type { Surface } from "../../src/tui/canvas.ts";

interface Cell {
  /** Empty for the second half of a wide character. */
  text: string;
  fg: Hex;
  bg: Hex;
  attributes: number;
}

const hex = (color: RGBA): Hex =>
  `#${color
    .toInts()
    .slice(0, 3)
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("")}`;

export class PlainSurface implements Surface {
  readonly #rows: Cell[][];

  constructor(columns: number, rows: number) {
    this.#rows = Array.from({ length: rows }, () =>
      Array.from({ length: columns }, () => ({
        text: " ",
        fg: "#000000",
        bg: "#000000",
        attributes: 0,
      })),
    );
  }

  fillRect(x: number, y: number, w: number, h: number, color: RGBA): void {
    const bg = hex(color);
    for (const row of this.#rows.slice(y, y + h)) {
      for (let column = x; column < x + w; column++) {
        row[column] = { text: " ", fg: bg, bg, attributes: 0 };
      }
    }
  }

  drawText(text: string, x: number, y: number, fg: RGBA, bg?: RGBA, attributes = 0): void {
    const row = this.#rows[y];
    if (!row) throw new Error(`drew outside of the screen, in row ${y}`);
    let column = x;
    for (const part of graphemes(text)) {
      for (let index = 0; index < width(part); index++) {
        const before = row[column];
        if (!before) throw new Error(`drew outside of the screen: ${text}`);
        row[column++] = {
          text: index === 0 ? part : "",
          fg: hex(fg),
          bg: bg ? hex(bg) : before.bg,
          attributes,
        };
      }
    }
  }

  at(x: number, y: number): Cell | undefined {
    return this.#rows[y]?.[x];
  }

  cells(): readonly (readonly Cell[])[] {
    return this.#rows;
  }

  /** The rows without spaces at their ends. */
  text(): string {
    return this.#rows
      .map((row) =>
        row
          .map((cell) => cell.text)
          .join("")
          .trimEnd(),
      )
      .join("\n");
  }
}
