/**
 * Discord's Markdown. The text is cut into code blocks and lines; each line is read once from left
 * to right. A marker without its end is remembered, so that hostile text cannot make the search for
 * ends slow. Ported from the Python version.
 */
import type { Hex } from "../core/color.ts";
import type { Glyphs } from "../core/glyphs.ts";
import { t } from "../core/i18n.ts";
import { width } from "../core/text.ts";
import type { NameRef } from "../engine/generated/NameRef.ts";
import { type Line, plainText, REVEAL, type Span } from "./line.ts";
import { type Clock, timestamp } from "./time.ts";

export interface MarkdownOptions {
  glyphs: Glyphs;
  clock: Clock;
  now: number;
  /** Names for the ids in the text. */
  names: readonly NameRef[];
  /** Show what is hidden behind `||`. */
  reveal?: boolean;
  /** Make a role's colour readable. */
  roleInk?(color: number): Hex;
  /** A picture for a custom emoji, or null to show its name. */
  emoji?(id: string, animated: boolean): Span | null;
}

/** A line of the text before it is wrapped. */
export interface TextLine {
  spans: Line;
  /** Before the first and before every further row of it: the bar of a quote, a bullet. */
  first: Line;
  rest: Line;
  /** Part of a code block; the first line has its language. */
  code?: { language: string | null };
}

type Style = Omit<Span, "text">;

const MAX_DEPTH = 8;
const CODE: Style = { bg: "surface" };
const LINK: Style = { fg: "link", underline: true };
const MENTION: Style = { fg: "accent", bold: true };
/** Longest first. Null is a spoiler. */
const EMPHASIS: readonly [marker: string, style: Style | null][] = [
  ["***", { bold: true, italic: true }],
  ["**", { bold: true }],
  ["__", { underline: true }],
  ["~~", { strike: true }],
  ["||", null],
  ["*", { italic: true }],
  ["_", { italic: true }],
];
/** The same emoji pattern finds messages made of emoji only. */
export const CUSTOM_EMOJI = /<(a?):(\w+):(\d+)>/g;
const ANGLE =
  /<(?:@!?(?<user>\d+)|@&(?<role>\d+)|#(?<channel>\d+)|(?<animated>a?):(?<emoji>\w+):(?<emojiId>\d+)|\/(?<command>[\w-]+(?: [\w-]+){0,2}):\d+|t:(?<time>-?\d+)(?::(?<style>[tTdDfFR]))?)>/y;
const MASKED_LINK = /\[([^[\]\n]+)\]\((https?:\/\/[^\s)]+)\)/y;
const URL_START = /https?:\/\/[^\s<>]+/y;
const EVERYONE = /@(?:everyone|here)\b/y;
const ESCAPABLE = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/** Where the closing `marker` after `start` is, or -1. */
function closing(text: string, marker: string, start: number): number {
  const character = marker.charAt(0);
  for (let at = text.indexOf(marker, start); at >= 0; at = text.indexOf(marker, at + 1)) {
    const before = text.charAt(at - 1);
    const after = text.charAt(at + marker.length);
    if (
      at > start &&
      before !== character &&
      before !== "\\" &&
      before.trim() !== "" &&
      after !== character &&
      !(character === "_" && WORD.test(after))
    ) {
      return at;
    }
  }
  return -1;
}

/** Punctuation at the end belongs to the sentence, not to the address. */
function trimUrl(url: string): string {
  let end = url.length;
  let depth = 0;
  for (const character of url) depth += character === "(" ? 1 : character === ")" ? -1 : 0;
  for (;;) {
    const last = url.charAt(end - 1);
    if (".,;:!?".includes(last) && last) end--;
    else if (last === ")" && depth < 0) {
      depth++;
      end--;
    } else return url.slice(0, end);
  }
}

class Inline {
  readonly #options: MarkdownOptions;
  spans: Span[] = [];

  constructor(options: MarkdownOptions) {
    this.#options = options;
  }

  #emit(text: string, style: Style): void {
    if (text) this.spans.push({ ...style, text });
  }

  read(text: string, base: Style, depth = 0): void {
    /** Markers that have no end in the rest of this text. */
    const open = new Set<string>();
    let literal = 0;
    let at = 0;
    while (at < text.length) {
      const before = this.spans.length;
      const end = this.#construct(text, at, base, depth, open);
      if (end < 0) {
        at++;
        continue;
      }
      // What was read went to the end; the text before it belongs in front.
      if (literal < at) {
        this.spans.splice(before, 0, { ...base, text: text.slice(literal, at) });
      }
      at = literal = end;
    }
    this.#emit(text.slice(literal), base);
  }

  /** Read what starts at `at` and return its end, or -1 when it is ordinary text. */
  #construct(text: string, at: number, base: Style, depth: number, open: Set<string>): number {
    switch (text.charAt(at)) {
      case "\\": {
        const next = text.charAt(at + 1);
        if (!next || !ESCAPABLE.test(next)) return -1;
        this.#emit(next, base);
        return at + 2;
      }
      case "`": {
        const end = text.indexOf("`", at + 1);
        if (end <= at + 1) return -1;
        this.#emit(text.slice(at + 1, end), { ...base, ...CODE });
        return end + 1;
      }
      case "<": {
        const match = matchAt(ANGLE, text, at);
        if (!match) return -1;
        this.#reference(match, base);
        return at + match[0].length;
      }
      case "[": {
        const match = depth < MAX_DEPTH ? matchAt(MASKED_LINK, text, at) : null;
        if (!match) return -1;
        const [whole, label = "", link = ""] = match;
        this.read(label, { ...base, ...LINK, link }, depth + 1);
        return at + whole.length;
      }
      case "h": {
        const match = matchAt(URL_START, text, at);
        const link = trimUrl(match?.[0] ?? "");
        if (link.length <= "https://".length) return -1;
        this.#emit(link, { ...base, ...LINK, link });
        return at + link.length;
      }
      case "@": {
        const match = matchAt(EVERYONE, text, at);
        if (!match) return -1;
        this.#emit(match[0], { ...base, ...MENTION });
        return at + match[0].length;
      }
      case "*":
      case "_":
      case "~":
      case "|":
        return this.#emphasis(text, at, base, depth, open);
      default:
        return -1;
    }
  }

  #emphasis(text: string, at: number, base: Style, depth: number, open: Set<string>): number {
    for (const [marker, style] of EMPHASIS) {
      if (open.has(marker) || !text.startsWith(marker, at)) continue;
      // snake_case is not italic.
      if (marker.startsWith("_") && WORD.test(text.charAt(at - 1))) continue;
      const start = at + marker.length;
      if (text.charAt(start).trim() === "") continue;
      if (depth >= MAX_DEPTH) return -1;
      const end = closing(text, marker, start);
      if (end < 0) {
        open.add(marker);
        continue;
      }
      const inner = text.slice(start, end);
      if (style) this.read(inner, { ...base, ...style }, depth + 1);
      else if (this.#options.reveal) this.read(inner, { ...base, bg: "surface" }, depth + 1);
      else {
        const blocks = this.#options.glyphs.hidden.repeat(width(inner));
        this.#emit(blocks, { fg: "muted", target: REVEAL });
      }
      return end + marker.length;
    }
    return -1;
  }

  #name(kind: NameRef["kind"], id: string): NameRef | undefined {
    return this.#options.names.find((name) => name.kind === kind && name.id === id);
  }

  #reference(match: RegExpExecArray, base: Style): void {
    const groups = match.groups ?? {};
    const { user, role, channel, emoji, emojiId, command, time } = groups;
    const mention = { ...base, ...MENTION };
    if (user !== undefined) {
      const name = this.#name("user", user)?.name;
      const target = { kind: "person", userId: user } as const;
      this.#emit(name ? `@${name}` : t("@unknown-user"), { ...mention, target });
    } else if (role !== undefined) {
      const found = this.#name("role", role);
      const color = found?.color ? this.#options.roleInk?.(found.color) : undefined;
      const style = color ? { ...mention, fg: color } : mention;
      this.#emit(found ? `@${found.name}` : t("@unknown-role"), style);
    } else if (channel !== undefined) {
      const name = this.#name("channel", channel)?.name;
      this.#emit(name ? `#${name}` : t("#unknown-channel"), mention);
    } else if (emoji !== undefined && emojiId !== undefined) {
      const picture = this.#options.emoji?.(emojiId, groups.animated === "a");
      if (picture) this.spans.push(picture);
      else this.#emit(`:${emoji}:`, base);
    } else if (command !== undefined) this.#emit(`/${command}`, mention);
    else {
      const { clock, now } = this.#options;
      const shown = timestamp(Number(time), groups.style ?? "f", clock, now);
      this.#emit(shown ?? match[0], base);
    }
  }
}

interface Segment {
  text: string;
  code: { language: string | null } | null;
}

/** Cut the text into code blocks and what is around them. */
function* segments(text: string): Generator<Segment> {
  let at = 0;
  let search = 0;
  for (;;) {
    const start = text.indexOf("```", search);
    if (start < 0) break;
    if (text.charAt(start - 1) === "\\") {
      search = start + 1;
      continue;
    }
    const end = text.indexOf("```", start + 3);
    if (end < 0) break;
    if (start > at) yield { text: text.slice(at, start).replace(/\n$/, ""), code: null };
    const body = text.slice(start + 3, end);
    const [first = "", ...lines] = body.split("\n");
    const hasLanguage = lines.length > 0 && !/\S\s+\S/.test(first);
    const code = (hasLanguage ? lines.join("\n") : body).replace(/\n$/, "");
    yield { text: code, code: { language: (hasLanguage && first.trim()) || null } };
    at = search = end + 3;
    if (text.charAt(at) === "\n") at = search = at + 1;
  }
  if (at < text.length || at === 0) yield { text: text.slice(at), code: null };
}

/**
 * What stands between two `||`, as positions in the text. Like Discord, this allows spaces, line
 * breaks and code in it; markers in code or after a backslash do not count.
 */
function spoilers(text: string): [start: number, end: number][] {
  const found: [number, number][] = [];
  let at = 0;
  while (at < text.length) {
    if (text.charAt(at) === "\\") at += 2;
    else if (text.charAt(at) === "`") {
      const fence = text.startsWith("```", at) ? "```" : "`";
      const end = text.indexOf(fence, at + fence.length);
      at = end < 0 ? at + fence.length : end + fence.length;
    } else if (text.startsWith("||", at)) {
      const end = text.indexOf("||", at + 3);
      if (end < 0) break;
      found.push([at + 2, end]);
      at = end + 2;
    } else at++;
  }
  return found;
}

export const hasSpoiler = (text: string): boolean => spoilers(text).length > 0;

/**
 * Give every line of a spoiler markers of its own, because lines are read one by one. Unless it is
 * revealed, its text is replaced here, so that nothing that follows can show it.
 */
function markSpoilers(text: string, reveal: boolean): string {
  let marked = "";
  let at = 0;
  for (const [start, end] of spoilers(text)) {
    const inside = text.slice(start, end);
    marked += text.slice(at, start - 2);
    // Markers around the lines of a code block would become part of the code.
    if (reveal && inside.includes("```")) marked += inside;
    else {
      const lines = inside.split("\n").map((line) => {
        const shown = line.trim();
        return shown && `||${reveal ? shown : "x".repeat(width(shown))}||`;
      });
      marked += lines.join("\n");
    }
    at = end + 2;
  }
  return marked + text.slice(at);
}

/** Read a message text into lines. */
export function markdown(source: string, options: MarkdownOptions): TextLine[] {
  const text = markSpoilers(source, options.reveal ?? false);
  const { glyphs } = options;
  const lines: TextLine[] = [];
  const bar: Span = { text: `${glyphs.wall} `, fg: "border" };
  /** `>>>` quotes everything after it. */
  let quoteAll: boolean = false;
  for (const segment of segments(text)) {
    if (segment.code) {
      const quote = quoteAll ? [bar] : [];
      segment.text.split("\n").forEach((line, index) => {
        const code = { language: index === 0 ? (segment.code?.language ?? null) : null };
        lines.push({ spans: [{ text: line }], first: quote, rest: quote, code });
      });
      continue;
    }
    for (const whole of segment.text.split("\n")) {
      let line = whole;
      let quoted: boolean = quoteAll;
      if (line.startsWith(">>> ")) {
        quoteAll = quoted = true;
        line = line.slice(4);
      } else if (line.startsWith("> ")) {
        quoted = true;
        line = line.slice(2);
      }
      const first: Span[] = quoted ? [bar] : [];
      const rest: Span[] = quoted ? [bar] : [];
      let style: Style = {};
      const block = /^(#{1,3} |-# |(\s*)[-*] )/.exec(line);
      if (block) {
        const [marker = ""] = block;
        line = line.slice(marker.length);
        if (marker.startsWith("#")) style = { bold: true };
        else if (marker.startsWith("-#")) style = { fg: "muted" };
        else {
          const indent = block[2] ?? "";
          first.push({ text: `${indent}${glyphs.bullet} ` });
          rest.push({ text: `${indent}  ` });
        }
      }
      const inline = new Inline(options);
      inline.read(line, style);
      lines.push({ spans: inline.spans, first, rest });
    }
  }
  return lines;
}

/** The text without its styles on one line, for previews. */
export function preview(text: string, options: MarkdownOptions): string {
  return markdown(text, options)
    .map(({ spans }) => plainText(spans))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
