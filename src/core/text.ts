/**
 * Text measured in terminal cells: wide characters take two, combining marks none. Cuts happen
 * between graphemes, so emoji and accented letters never split. Copied from `wv` and reduced.
 */

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Invisible letters that terminals give different widths ("blank name" tricks). */
const FILLERS = /[\u115f\u1160\u3164\uffa0]+/g;
/**
 * What has no cell of its own, would reorder the row, or stands for a picture (U+10EEEE). The
 * zero-width joiner stays, because emoji need it.
 */
const INVISIBLE =
  /[\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{10eeee}]|\p{Cc}/gu;

export const width = (text: string): number => Bun.stringWidth(text);

export const graphemes = (text: string): string[] =>
  Array.from(segmenter.segment(text), (part) => part.segment);

/** `text` as it may reach a row of the screen: every character takes the cells `width` says. */
export function cells(text: string): string {
  return text.replace(FILLERS, " ").replace(INVISIBLE, "");
}

/** The longest start of `text` that fits in `max` cells. */
function head(text: string, max: number): string {
  let out = "";
  let used = 0;
  for (const part of graphemes(text)) {
    used += width(part);
    if (used > max) break;
    out += part;
  }
  return out;
}

/** Cut to at most `max` cells, ending in `…` when something is missing. */
export function truncate(text: string, max: number): string {
  if (max <= 0) return "";
  const clean = cells(text);
  return width(clean) <= max ? clean : `${head(clean, max - 1)}…`;
}

/** The first `max` cells, cut without a mark. */
export function takeCells(text: string, max: number): string {
  if (max <= 0) return "";
  const clean = cells(text);
  return width(clean) <= max ? clean : head(clean, max);
}

/** `text` without its first `count` cells. Half of a wide character becomes a space. */
export function skipCells(text: string, count: number): string {
  let used = 0;
  let out = "";
  for (const part of graphemes(cells(text))) {
    if (used >= count) out += part;
    else {
      used += width(part);
      if (used > count) out += " ";
    }
  }
  return out;
}

/** Truncated or filled up with spaces to exactly `size` cells. */
export function pad(text: string, size: number): string {
  const cut = truncate(text, size);
  return cut + " ".repeat(Math.max(0, size - width(cut)));
}

/** Break into lines of at most `max` cells between words. Longer words are split. */
export function wrapWords(text: string, max: number): string[] {
  if (max <= 0) return [];
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    const before = lines.length;
    let line = "";
    for (const word of cells(paragraph).split(/\s+/)) {
      if (!word) continue;
      if (line && width(line) + 1 + width(word) <= max) {
        line += ` ${word}`;
        continue;
      }
      if (line) lines.push(line);
      let rest = word;
      while (width(rest) > max) {
        // A character wider than the whole line still has to go somewhere.
        const piece = head(rest, max) || (graphemes(rest)[0] ?? rest);
        lines.push(piece);
        rest = rest.slice(piece.length);
      }
      line = rest;
    }
    if (line || lines.length === before) lines.push(line);
  }
  return lines;
}

const WORD_BREAK = /[\s\-_/.,:;()[\]'"&#@]/;

/** Lower case without accents, so that `sao` finds `São`. */
export const fold = (text: string): string =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * How well `query` matches `text`, both folded: 0 when its letters do not appear in order. Letters
 * in a row and at the start of a word count more. An empty query matches everything.
 */
export function fuzzy(query: string, text: string): number {
  if (!query) return 1;
  let found = 0;
  let score = 0;
  let last = -2;
  for (let at = 0; at < text.length && found < query.length; at++) {
    if (text[at] !== query[found]) continue;
    score += at === last + 1 ? 3 : 1;
    if (at === 0 || WORD_BREAK.test(text[at - 1] ?? "")) score += 2;
    last = at;
    found++;
  }
  return found === query.length ? score : 0;
}
