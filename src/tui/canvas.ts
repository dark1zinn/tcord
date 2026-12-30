/**
 * Drawing cells. Each frame everything is painted again from the state, and mouse targets are
 * registered on the way, so they always match the screen. Copied from `wv` and reduced.
 */
import { type OptimizedBuffer, RGBA, TextAttributes } from "@opentui/core";
import { type Hex, mix } from "../core/color.ts";
import { cells, skipCells, takeCells, truncate, width } from "../core/text.ts";
import type { Glyphs } from "../core/glyphs.ts";
import type { Color, Line, TextStyle, Token } from "../render/line.ts";
import type { Theme } from "./theme/themes.ts";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface Hit {
  rect: Rect;
  click?(x: number, y: number): void;
  /** The right button: what can be done with it. */
  menu?(at: Point): void;
  /** Held and moved, then let go. */
  drag?(x: number, y: number): void;
  drop?(): void;
  /** -1 is up. */
  wheel?(direction: -1 | 1): void;
}

/** The part of OpenTUI's buffer used here. */
export type Surface = Pick<OptimizedBuffer, "drawText" | "fillRect">;

const inks = new Map<string, RGBA>();
export function ink(hex: string): RGBA {
  let color = inks.get(hex);
  if (!color) {
    // Role and picture colours could be endless.
    if (inks.size > 8192) inks.clear();
    color = RGBA.fromHex(hex);
    inks.set(hex, color);
  }
  return color;
}

export const inside = (rect: Rect, x: number, y: number): boolean =>
  x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;

export function intersect(one: Rect, other: Rect): Rect {
  const x = Math.max(one.x, other.x);
  const y = Math.max(one.y, other.y);
  return {
    x,
    y,
    w: Math.max(0, Math.min(one.x + one.w, other.x + other.w) - x),
    h: Math.max(0, Math.min(one.y + one.h, other.y + other.h) - y),
  };
}

export class Canvas {
  readonly hits: Hit[] = [];
  /** Where the terminal's cursor goes: into the text box that has the keyboard. */
  cursor: Point | null = null;
  /** Where the mouse is, for what can be clicked now. */
  pointer: Point | null = null;
  /** About what lies under the mouse, for the last line of the screen. */
  tip: string | null = null;
  /** Nothing is drawn outside of it. */
  #area: Rect;

  constructor(
    readonly surface: Surface,
    readonly theme: Theme,
    readonly glyphs: Glyphs,
    readonly width: number,
    readonly height: number,
  ) {
    this.#area = { x: 0, y: 0, w: width, h: height };
  }

  get area(): Rect {
    return this.#area;
  }

  ink(color: Color): RGBA {
    return ink(color.startsWith("#") ? color : this.theme[color as Token]);
  }

  fill(rect: Rect, color: Color): void {
    const { x, y, w, h } = intersect(rect, this.#area);
    if (w > 0 && h > 0) this.surface.fillRect(x, y, w, h, this.ink(color));
  }

  /** Whether the mouse is over a part of the area. */
  isOver(rect: Rect): boolean {
    return (
      this.pointer !== null && inside(intersect(rect, this.#area), this.pointer.x, this.pointer.y)
    );
  }

  /** The background of a row under the mouse, quieter than that of the marked one. */
  hover(rect: Rect, base: "background" | "surface" = "surface"): void {
    if (this.isOver(rect)) this.fill(rect, mix(this.theme[base], this.theme.selection, 0.5));
  }

  /**
   * Draw one line and return its width. It is cut at the edges of the area, without a mark on the
   * left and with `…` on the right. Without `bg` the background stays.
   */
  text(x: number, y: number, text: string, color: Color, style: TextStyle = {}): number {
    const { x: left, y: top, w, h } = this.#area;
    if (!text || y < top || y >= top + h) return 0;
    let start = x;
    let shown = cells(text);
    if (start < left) {
      shown = skipCells(shown, left - start);
      start = left;
    }
    shown = truncate(shown, left + w - start);
    if (!shown) return 0;
    let attributes = TextAttributes.NONE;
    if (style.bold) attributes |= TextAttributes.BOLD;
    if (style.dim) attributes |= TextAttributes.DIM;
    if (style.italic) attributes |= TextAttributes.ITALIC;
    if (style.underline) attributes |= TextAttributes.UNDERLINE;
    if (style.strike) attributes |= TextAttributes.STRIKETHROUGH;
    const background = style.bg ? this.ink(style.bg) : undefined;
    this.surface.drawText(shown, start, y, this.ink(color), background, attributes);
    return width(shown);
  }

  /** Draw styled text and return its width. `base` is for spans without a colour of their own. */
  line(x: number, y: number, line: Line, base: Color = "text"): number {
    let at = x;
    for (const span of line) {
      this.text(at, y, span.text, span.fg ?? base, span);
      at += width(span.text);
    }
    return at - x;
  }

  /** Which of `count` cells from `x` on lie inside the area: the first one and how many. */
  visible(x: number, y: number, count: number): [from: number, count: number] | null {
    const { x: left, y: top, w, h } = this.#area;
    if (y < top || y >= top + h) return null;
    const from = Math.max(0, left - x);
    const visible = Math.min(count, left + w - x) - from;
    return visible > 0 ? [from, visible] : null;
  }

  /** Cells of a picture. The caller cuts them to what is `visible`. */
  raw(x: number, y: number, text: string, fg: Hex, bg?: Hex): void {
    this.surface.drawText(text, x, y, ink(fg), bg && ink(bg));
  }

  /** Text that ends before column `right`. Returns the column it starts in. */
  textRight(right: number, y: number, text: string, color: Color, style: TextStyle = {}): number {
    const x = right - width(cells(text));
    this.text(x, y, text, color, style);
    return x;
  }

  /** One character over and over. */
  rule(x: number, y: number, length: number, glyph: string, color: Color): void {
    if (length > 0) this.text(x, y, takeCells(glyph.repeat(length), length), color);
  }

  /** The border of a popup or text box; heavy when it has the keyboard. */
  box(rect: Rect, heavy: boolean, color: Color): void {
    if (rect.w < 2 || rect.h < 2) return;
    const [topLeft, topRight, bottomLeft, bottomRight, line = "", wall = ""] = [
      ...(heavy ? this.glyphs.heavyBox : this.glyphs.box),
    ];
    const right = rect.x + rect.w - 1;
    const bottom = rect.y + rect.h - 1;
    const middle = line.repeat(rect.w - 2);
    this.text(rect.x, rect.y, `${topLeft}${middle}${topRight}`, color);
    this.text(rect.x, bottom, `${bottomLeft}${middle}${bottomRight}`, color);
    for (let y = rect.y + 1; y < bottom; y++) {
      this.text(rect.x, y, wall, color);
      this.text(right, y, wall, color);
    }
  }

  /** Run `draw` with nothing reaching outside of `rect`, mouse targets included. */
  clip(rect: Rect, draw: () => void): void {
    const before = this.#area;
    this.#area = intersect(rect, before);
    try {
      draw();
    } finally {
      this.#area = before;
    }
  }

  /** Register a mouse target. Later ones lie on top. */
  hit(hit: Hit): void {
    const rect = intersect(hit.rect, this.#area);
    if (rect.w > 0 && rect.h > 0) this.hits.push({ ...hit, rect });
  }
}

/** The topmost target at a cell; with `can`, the topmost that knows this. */
export const hitAt = (
  hits: readonly Hit[],
  x: number,
  y: number,
  can?: "wheel" | "menu",
): Hit | undefined => hits.findLast((hit) => inside(hit.rect, x, y) && (!can || hit[can]));
