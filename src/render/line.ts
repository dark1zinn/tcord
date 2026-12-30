/** Styled text before it is drawn, and how it breaks into lines. */
import type { Hex } from "../core/color.ts";
import { graphemes, width } from "../core/text.ts";
import type { Emoji } from "../engine/generated/Emoji.ts";

/** Colours by meaning; a theme gives each its value. */
export type Token =
  /** Behind messages. */
  | "background"
  /** Behind the side panes, popups and code. */
  | "surface"
  /** Behind the marked row. */
  | "selection"
  | "text"
  /** Times, hints, and whatever is quiet. */
  | "muted"
  /** Focus, and what is active. */
  | "accent"
  | "link"
  /** Mentions of the user. */
  | "mention"
  | "error"
  | "success"
  /** Quiet lines. */
  | "border";

/** By meaning, or fixed, such as the colour of a role. */
export type Color = Token | Hex;

/** What a click on a part of a message does, unless the part is a link. */
export type Target =
  | { kind: "react"; emoji: Emoji }
  /** Show or hide the spoilers. */
  | { kind: "reveal" }
  /** Go to the message that was answered. */
  | { kind: "answered" }
  | { kind: "thread" }
  | { kind: "person"; userId: string }
  /** Vote, starting at this answer. */
  | { kind: "vote"; answerId: number }
  /** Use a button or menu of an app. */
  | { kind: "control"; customId: string };

export const REVEAL: Target = { kind: "reveal" };

export interface TextStyle {
  bg?: Color;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
}

/** A picture and the cells it takes. */
export interface Picture {
  url: string;
  cols: number;
  rows: number;
  /** The address has more than one frame. */
  animated: boolean;
  /** `cover` fills the box, `contain` shows all of the picture. */
  fit: "contain" | "cover";
  /** Drawn over a round avatar. */
  decoration?: string;
  /** Opened by a click. */
  link?: string;
}

export interface Span extends TextStyle {
  text: string;
  fg?: Color;
  link?: string;
  target?: Target;
  /** Drawn instead of `text`, which holds as many spaces as it is wide. */
  picture?: Picture;
}

export type Line = readonly Span[];

/** One row of a message. */
export interface Row {
  spans: Line;
  /** The background of the whole row. */
  fill?: Token;
  /** Rows of larger pictures that lie here. */
  pictures?: readonly { picture: Picture; row: number; x: number }[];
}

export const lineWidth = (line: Line): number =>
  line.reduce((sum, { text }) => sum + width(text), 0);

export const plainText = (line: Line): string => line.map(({ text }) => text).join("");

/** Chinese and Japanese text may break after every character. */
const PIECES =
  /\s+|[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]|[^\s\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]+/gu;
const BREAKS_ANYWHERE = /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]/u;

/**
 * Break a line into lines of at most `max` cells, between words where possible. Spaces at a break
 * disappear; those at the start of the text stay. The first line can have another limit.
 */
export function wrap(line: Line, max: number, firstMax = max): Line[] {
  let limit = Math.max(1, firstMax);
  const lines: Span[][] = [];
  let current: Span[] = [];
  let used = 0;
  /** A word can go on over several spans, such as `**un**believable`. */
  let word: Span[] = [];
  let wordWidth = 0;

  const newLine = (): void => {
    const last = current.at(-1);
    if (last && !last.picture) current[current.length - 1] = { ...last, text: last.text.trimEnd() };
    lines.push(current);
    limit = Math.max(1, max);
    current = [];
    used = 0;
  };
  const endWord = (): void => {
    if (word.length === 0) return;
    if (used > 0 && used + wordWidth > limit) newLine();
    for (const span of word) {
      let { text } = span;
      while (used + width(text) > limit && !span.picture) {
        let start = "";
        for (const part of graphemes(text)) {
          if (used + width(start + part) > limit) break;
          start += part;
        }
        // A character wider than the line still has to go somewhere.
        if (!start && used === 0) start = graphemes(text)[0] ?? text;
        if (start) current.push({ ...span, text: start });
        text = text.slice(start.length);
        if (!text) break;
        newLine();
      }
      if (!text) continue;
      current.push(text === span.text ? span : { ...span, text });
      used += width(text);
    }
    word = [];
    wordWidth = 0;
  };

  for (const span of line) {
    if (span.picture) {
      endWord();
      word = [span];
      wordWidth = width(span.text);
      endWord();
      continue;
    }
    for (const [piece] of span.text.matchAll(PIECES)) {
      const isSpace = /^\s/.test(piece);
      if (!isSpace) {
        if (BREAKS_ANYWHERE.test(piece)) endWord();
        word.push({ ...span, text: piece });
        wordWidth += width(piece);
        if (BREAKS_ANYWHERE.test(piece)) endWord();
        continue;
      }
      endWord();
      const size = width(piece);
      if (used + size > limit) newLine();
      else if (used > 0 || lines.length === 0) {
        current.push({ ...span, text: piece });
        used += size;
      }
    }
  }
  endWord();
  if (current.length > 0 || lines.length === 0) lines.push(current);
  return lines.map(join);
}

/** Put neighbours of the same style together again. */
function join(line: Span[]): Line {
  const joined: Span[] = [];
  for (const span of line) {
    const last = joined.at(-1);
    if (last && !last.picture && !span.picture && sameStyle(last, span)) {
      joined[joined.length - 1] = { ...last, text: last.text + span.text };
    } else if (span.text) joined.push(span);
  }
  return joined;
}

const sameStyle = (one: Span, other: Span): boolean =>
  one.fg === other.fg &&
  one.bg === other.bg &&
  one.link === other.link &&
  one.target === other.target &&
  one.bold === other.bold &&
  one.dim === other.dim &&
  one.italic === other.italic &&
  one.underline === other.underline &&
  one.strike === other.strike;
