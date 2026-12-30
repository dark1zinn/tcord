/** What every part of a message needs to become rows: its width, the options and the names in it. */
import { fromNumber, type Hex, readable } from "../core/color.ts";
import type { Glyphs } from "../core/glyphs.ts";
import { truncate } from "../core/text.ts";
import type { NameRef } from "../engine/generated/NameRef.ts";
import * as cdn from "./cdn.ts";
import {
  type Line,
  lineWidth,
  type Picture,
  plainText,
  type Row,
  type Span,
  wrap,
} from "./line.ts";
import { markdown, type MarkdownOptions, type TextLine } from "./markdown.ts";
import type { Clock } from "./time.ts";

export interface MessageOptions {
  /** Cells for the whole message. */
  width: number;
  glyphs: Glyphs;
  density: "cozy" | "compact";
  timestamps: boolean;
  clock: Clock;
  now: number;
  /** Behind the message, to keep names of any colour readable. */
  background: Hex;
  /** A column with the authors' pictures. */
  avatars: boolean;
  /** Attachments, embeds, stickers and emoji as pictures. */
  pictures: boolean;
  /** Pictures one row high are sharp enough to be told apart. */
  inline: boolean;
  /** Pixels of a cell. */
  cell: { width: number; height: number };
  /** Whether a picture could not be loaded, so that its text is shown. */
  broken(url: string): boolean;
  reveal: boolean;
  /** The server it is shown for. */
  guildId: string | null;
  /** Id of the signed-in user. */
  me: string | null;
  /** What to do about a message that was not sent. */
  retryHint: string;
  /** Until when the message is sent by itself once that is possible; null if it is not. */
  waitsUntil: number | null;
}

const INLINE_EMOJI = { cols: 2, rows: 1 };

export const textRow = (...spans: Span[]): Row => ({ spans });

export const pictureRows = (picture: Picture): Row[] =>
  Array.from({ length: picture.rows }, (_, row) => ({
    spans: [],
    pictures: [{ picture, row, x: 0 }],
  }));

export class Page {
  readonly options: MessageOptions;
  /** Cells for the text. */
  readonly width: number;
  readonly names: readonly NameRef[];

  constructor(options: MessageOptions, width: number, names: readonly NameRef[]) {
    this.options = options;
    this.width = Math.max(1, width);
    this.names = names;
  }

  /** The same, with a bar on the left. */
  narrower(cells: number): Page {
    return new Page(this.options, this.width - cells, this.names);
  }

  get markdown(): MarkdownOptions {
    const { glyphs, clock, now, reveal, background } = this.options;
    return {
      glyphs,
      clock,
      now,
      names: this.names,
      reveal,
      roleInk: (color) => readable(fromNumber(color), background),
      emoji: (id, animated) => this.emoji(id, animated),
    };
  }

  canDraw(url: string): boolean {
    return this.options.pictures && !this.options.broken(url);
  }

  /** A server's emoji as a picture in the text, or null when it cannot be drawn. */
  emoji(id: string, animated: boolean): Span | null {
    const remote = cdn.emoji(id, animated, 2 * this.options.cell.width);
    if (!this.options.inline || !this.canDraw(remote.url)) return null;
    const picture: Picture = { ...remote, ...INLINE_EMOJI, fit: "contain" };
    return { text: " ".repeat(INLINE_EMOJI.cols), picture };
  }

  /** Markdown in one line, on top of a style. */
  inline(text: string, style: Omit<Span, "text">): Span[] {
    const lines = markdown(text.replace(/\s+/g, " "), this.markdown);
    return lines
      .flatMap(({ first, spans }) => [...first, ...spans])
      .map((span) => ({
        ...style,
        ...span,
      }));
  }

  /** Wrap lines, with their bars and bullets on every row. */
  layout(lines: readonly TextLine[]): Row[] {
    return lines.flatMap(({ spans, first, rest, code }): Row[] => {
      const room = this.width - lineWidth(rest);
      if (!code) {
        return wrap(spans, room, this.width - lineWidth(first)).map((line, index) => ({
          spans: [...(index === 0 ? first : rest), ...line],
        }));
      }
      const rows = wrap(spans, Math.max(1, room - 2)).map((line): Row => ({
        spans: [...rest, { text: " " }, ...line],
        fill: "surface",
      }));
      if (code.language) {
        const label: Span = { text: ` ${truncate(code.language, room - 2)}`, fg: "muted" };
        rows.unshift({ spans: [...first, label], fill: "surface" });
      }
      return rows;
    });
  }

  /** Pieces beside each other, on as many rows as they need. A piece is cut, but not broken. */
  flow(pieces: readonly Line[]): Row[] {
    const rows: Span[][] = [];
    let used = Infinity;
    for (const whole of pieces) {
      const isLong = lineWidth(whole) > this.width;
      const piece = isLong
        ? [{ ...whole[0], text: truncate(plainText(whole), this.width) }]
        : whole;
      const size = lineWidth(piece);
      if (used + 1 + size > this.width) {
        rows.push([]);
        used = -1;
      } else rows.at(-1)?.push({ text: " " });
      rows.at(-1)?.push(...piece);
      used += 1 + size;
    }
    return rows.map((spans) => ({ spans }));
  }

  text(content: string): Row[] {
    return this.layout(markdown(content, this.markdown));
  }

  /** The cells for a picture of `w`×`h` pixels in a box, without making it larger than it is. */
  fit(w: number, h: number, box: { cols: number; rows: number }): { cols: number; rows: number } {
    const { cell } = this.options;
    const cols = Math.min(box.cols, this.width);
    const scale = Math.min(
      1,
      (cols * cell.width) / Math.max(1, w),
      (box.rows * cell.height) / Math.max(1, h),
    );
    return {
      cols: Math.min(cols, Math.max(1, Math.round((w * scale) / cell.width))),
      rows: Math.min(box.rows, Math.max(1, Math.round((h * scale) / cell.height))),
    };
  }
}

/** Put spans in front of every row, and move its pictures along. */
export const indented = (rows: readonly Row[], ...before: Span[]): Row[] => {
  const cells = lineWidth(before);
  return rows.map((row) => ({
    ...row,
    spans: [...before, ...row.spans],
    ...(row.pictures && {
      pictures: row.pictures.map((part) => ({ ...part, x: part.x + cells })),
    }),
  }));
};
