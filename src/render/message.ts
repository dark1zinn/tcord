/** A message as rows of styled text: one function for each part of it. */
import { type Hex, readable } from "../core/color.ts";
import type { Glyphs } from "../core/glyphs.ts";
import { t, tn } from "../core/i18n.ts";
import { truncate, width } from "../core/text.ts";
import type { Attachment } from "../engine/generated/Attachment.ts";
import type { ChatMessage } from "../engine/generated/ChatMessage.ts";
import type { Embed } from "../engine/generated/Embed.ts";
import type { NameRef } from "../engine/generated/NameRef.ts";
import type { Sticker } from "../engine/generated/Sticker.ts";
import * as cdn from "./cdn.ts";
import { fromNumber } from "../core/color.ts";
import { type Line, lineWidth, type Picture, type Row, type Span, wrap } from "./line.ts";
import {
  CUSTOM_EMOJI,
  markdown,
  type MarkdownOptions,
  preview,
  type TextLine,
} from "./markdown.ts";
import { type Clock, clockTime, sameDay } from "./time.ts";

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
  /** What to do about a message that was not sent. */
  retryHint: string;
}

/** Messages of one author this close together share a header. */
const GROUP_MS = 7 * 60_000;
/** Longer lines are hard to read. */
const MAX_TEXT = 100;
const AVATAR = { cols: 4, rows: 2 };
const INLINE_EMOJI = { cols: 2, rows: 1 };
const LARGE_EMOJI = { cols: 4, rows: 2 };
const MAX_LARGE_EMOJI = 27;
const STICKER = { cols: 16, rows: 8 };
const ATTACHMENT = { cols: 60, rows: 20 };
const EMBED_PICTURE = { cols: 24, rows: 8 };
const EMBED_LINES = 6;
/** Discord's type numbers for ordinary messages: normal, reply, slash command, context menu. */
const ORDINARY = new Set([0, 19, 20, 23]);
const REPLY = 19;

export const isGrouped = (previous: ChatMessage | undefined, message: ChatMessage): boolean =>
  previous !== undefined &&
  previous.author.id === message.author.id &&
  message.kind !== REPLY &&
  message.referenced === null &&
  ORDINARY.has(previous.kind) &&
  message.timestamp - previous.timestamp <= GROUP_MS &&
  sameDay(message.timestamp, previous.timestamp);

export function humanSize(bytes: number): string {
  let value = bytes;
  for (const unit of ["B", "KB", "MB"]) {
    if (value < 1024) return `${unit === "B" ? value : value.toFixed(1)} ${unit}`;
    value /= 1024;
  }
  return `${value.toFixed(1)} GB`;
}

/** The cells for a picture of `w`×`h` pixels in a box, without making it larger than it is. */
function fitCells(
  w: number,
  h: number,
  box: { cols: number; rows: number },
  cell: MessageOptions["cell"],
): { cols: number; rows: number } {
  const scale = Math.min(
    1,
    (box.cols * cell.width) / Math.max(1, w),
    (box.rows * cell.height) / Math.max(1, h),
  );
  return {
    cols: Math.min(box.cols, Math.max(1, Math.round((w * scale) / cell.width))),
    rows: Math.min(box.rows, Math.max(1, Math.round((h * scale) / cell.height))),
  };
}

const pictureRows = (picture: Picture): Row[] =>
  Array.from({ length: picture.rows }, (_, row) => ({
    spans: [],
    pictures: [{ picture, row, x: 0 }],
  }));

const textRow = (...spans: Span[]): Row => ({ spans });

class Renderer {
  readonly #message: ChatMessage;
  readonly #options: MessageOptions;
  /** Cells for the text. */
  readonly #width: number;

  constructor(message: ChatMessage, options: MessageOptions) {
    this.#message = message;
    this.#options = options;
    const column = this.#avatarColumn ? AVATAR.cols + 1 : 0;
    this.#width = Math.max(1, Math.min(MAX_TEXT, options.width - column));
  }

  get #avatarColumn(): boolean {
    return this.#options.avatars && this.#options.density === "cozy";
  }

  #markdown(names: readonly NameRef[] = this.#message.names): MarkdownOptions {
    const { glyphs, clock, now, reveal, background } = this.#options;
    return {
      glyphs,
      clock,
      now,
      names,
      reveal,
      roleInk: (color) => readable(fromNumber(color), background),
      emoji: (id, animated) => this.#inlineEmoji(id, animated),
    };
  }

  #canDraw(url: string): boolean {
    return this.#options.pictures && !this.#options.broken(url);
  }

  #inlineEmoji(id: string, animated: boolean): Span | null {
    const remote = cdn.emoji(id, animated, 2 * this.#options.cell.width);
    if (!this.#options.inline || !this.#canDraw(remote.url)) return null;
    const picture: Picture = { ...remote, ...INLINE_EMOJI, fit: "contain" };
    return { text: " ".repeat(INLINE_EMOJI.cols), picture };
  }

  render(grouped: boolean): Row[] {
    const compact = this.#options.density === "compact";
    const rows = compact ? this.#compact() : this.#cozy(grouped);
    rows.push(
      ...this.#message.stickers.flatMap((sticker) => this.#sticker(sticker)),
      ...this.#message.attachments.flatMap((attachment) => this.#attachment(attachment)),
      ...this.#message.embeds.flatMap((embed) => this.#embed(embed)),
      ...this.#thread(),
      ...this.#state(),
    );
    if (rows.length === 0) rows.push(textRow());
    return this.#avatarColumn ? this.#withAvatar(rows, grouped) : rows;
  }

  // ----- header ------------------------------------------------------------------------------

  #author(): Span {
    const { authorName: text, authorColor } = this.#message;
    const fg = authorColor
      ? readable(fromNumber(authorColor), this.#options.background)
      : ("text" as const);
    return { text, fg, bold: true };
  }

  #time(): string {
    const { timestamps, clock } = this.#options;
    return timestamps ? clockTime(this.#message.timestamp, clock) : "";
  }

  #cozy(grouped: boolean): Row[] {
    if (grouped) return this.#text();
    const time = this.#time();
    const author = this.#author();
    const room = this.#width - (time ? width(time) + 2 : 0);
    const header: Span[] = [{ ...author, text: truncate(author.text, Math.max(1, room)) }];
    if (time) header.push({ text: `  ${time}`, fg: "muted" });
    return [textRow(...header), ...this.#reply(), ...this.#text()];
  }

  /** Everything on the author's line. */
  #compact(): Row[] {
    const time = this.#time();
    const author = this.#author();
    const name = truncate(author.text, Math.max(8, Math.floor(this.#width / 3)));
    const first: Span[] = [{ ...author, text: name }, { text: " " }];
    if (time) first.unshift({ text: `${time} `, fg: "muted" });
    const rest: Line = [{ text: "  " }];
    const [start, ...lines] = this.#lines();
    const opening: TextLine = start?.code
      ? { spans: [], first, rest }
      : { spans: start?.spans ?? [], first: [...first, ...(start?.first ?? [])], rest };
    const others = start?.code ? [start, ...lines] : lines;
    return [
      ...this.#reply(),
      ...this.#layout([
        opening,
        ...others.map((line) => ({
          ...line,
          first: [...rest, ...line.first],
          rest: [...rest, ...line.rest],
        })),
      ]),
    ];
  }

  #withAvatar(rows: Row[], grouped: boolean): Row[] {
    const indent = AVATAR.cols + 1;
    const moved = rows.map((row): Row => ({
      ...row,
      spans: [{ text: " ".repeat(indent) }, ...row.spans],
      ...(row.pictures && {
        pictures: row.pictures.map((part) => ({ ...part, x: part.x + indent })),
      }),
    }));
    if (grouped) return moved;
    while (moved.length < AVATAR.rows) moved.push(textRow());
    const { author, member, guildId } = this.#message;
    const { cell } = this.#options;
    const pixels = Math.max(AVATAR.cols * cell.width, AVATAR.rows * cell.height);
    const picture: Picture = {
      ...cdn.avatar(author, member, guildId, pixels),
      ...AVATAR,
      fit: "cover",
      ...(author.avatarDecoration && { decoration: cdn.avatarDecoration(author.avatarDecoration) }),
    };
    for (let row = 0; row < AVATAR.rows; row++) {
      const under = moved[row];
      if (under) under.pictures = [{ picture, row, x: 0 }, ...(under.pictures ?? [])];
    }
    return moved;
  }

  // ----- text --------------------------------------------------------------------------------

  #reply(): Row[] {
    const { referenced, kind, names } = this.#message;
    const mark: Span = { text: `${this.#options.glyphs.reply} `, fg: "border" };
    if (!referenced) {
      if (kind !== REPLY) return [];
      return [textRow(mark, { text: t("The original message was deleted."), fg: "muted" })];
    }
    const { author } = referenced;
    const known = names.find((name) => name.kind === "user" && name.id === author.id);
    const name = known?.name ?? author.globalName ?? author.username;
    const options = this.#markdown();
    delete options.emoji;
    const content = preview(referenced.content.slice(0, 400), options);
    const text = truncate(`${name}: ${content || t("(no text)")}`, this.#width - 2);
    return [textRow(mark, { text, fg: "muted" })];
  }

  /** The GIF below shows what the link in the text points to. */
  get #isGifLink(): boolean {
    const { content, embeds } = this.#message;
    const link = content.trim();
    return embeds.some(
      (embed) => embed.kind === "gifv" && embed.url === link && this.#embedPicture(embed) !== null,
    );
  }

  #lines(): TextLine[] {
    const { content, editedTimestamp, kind } = this.#message;
    const { glyphs } = this.#options;
    const lines =
      content.trim() && !this.#isGifLink && !this.#largeEmoji()
        ? markdown(content, this.#markdown())
        : [];
    if (!ORDINARY.has(kind) && !content.trim()) {
      const text = t("[a notice Tcord cannot show yet]");
      lines.push({ spans: [{ text, fg: "muted" }], first: [], rest: [] });
    }
    if (editedTimestamp !== null) {
      const edited: Span = { text: ` ${t("(edited)")}`, fg: "muted" };
      const last = lines.at(-1);
      if (last && !last.code) lines[lines.length - 1] = { ...last, spans: [...last.spans, edited] };
      else lines.push({ spans: [{ ...edited, text: edited.text.trim() }], first: [], rest: [] });
    }
    if (lines.length === 0 && this.#isEmpty) {
      const text = `${glyphs.warning} ${t("[a kind of message Tcord cannot show yet]")}`;
      lines.push({ spans: [{ text, fg: "muted" }], first: [], rest: [] });
    }
    return lines;
  }

  get #isEmpty(): boolean {
    const { content, stickers, attachments, embeds, thread } = this.#message;
    const parts = [stickers, attachments, embeds].some((list) => list.length > 0);
    return !content.trim() && !parts && !thread;
  }

  #text(): Row[] {
    return this.#largeEmoji() ?? this.#layout(this.#lines());
  }

  /** Wrap lines, with their bars and bullets on every row. */
  #layout(lines: readonly TextLine[], max = this.#width): Row[] {
    return lines.flatMap(({ spans, first, rest, code }): Row[] => {
      const room = max - lineWidth(rest);
      if (!code) {
        return wrap(spans, room, max - lineWidth(first)).map((line, index) => ({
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

  /** A message of nothing but custom emoji shows them larger. */
  #largeEmoji(): Row[] | null {
    const content = this.#message.content.trim();
    const found = [...content.matchAll(CUSTOM_EMOJI)];
    if (found.length === 0 || found.length > MAX_LARGE_EMOJI) return null;
    if (content.replace(CUSTOM_EMOJI, "").trim()) return null;
    const pixels = LARGE_EMOJI.rows * this.#options.cell.height;
    const pictures = found.map(([, animated, , id = ""]): Picture => ({
      ...cdn.emoji(id, animated === "a", pixels),
      ...LARGE_EMOJI,
      fit: "contain",
    }));
    if (!pictures.every(({ url }) => this.#canDraw(url))) return null;
    const inRow = Math.max(1, Math.floor((this.#width + 1) / (LARGE_EMOJI.cols + 1)));
    const rows: Row[] = [];
    for (let start = 0; start < pictures.length; start += inRow) {
      const group = pictures.slice(start, start + inRow);
      for (let row = 0; row < LARGE_EMOJI.rows; row++) {
        const parts = group.map((picture, index) => ({
          picture,
          row,
          x: index * (LARGE_EMOJI.cols + 1),
        }));
        rows.push({ spans: [], pictures: parts });
      }
    }
    return rows;
  }

  // ----- what is attached --------------------------------------------------------------------

  #sticker(item: Sticker): Row[] {
    const { cell } = this.#options;
    const remote = cdn.sticker(item, STICKER.rows * cell.height);
    if (remote && this.#canDraw(remote.url)) {
      return pictureRows({ ...remote, ...STICKER, fit: "contain" });
    }
    const text = truncate(t("[sticker: {name}]", { name: item.name }), this.#width);
    return [textRow({ text, fg: "muted" })];
  }

  #attachment(item: Attachment): Row[] {
    const { glyphs, cell } = this.#options;
    const isPicture = /^image\/(png|jpeg|gif|webp)$/.test(item.contentType ?? "");
    if (isPicture && item.width && item.height) {
      const box = { ...ATTACHMENT, cols: Math.min(ATTACHMENT.cols, this.#width) };
      const size = fitCells(item.width, item.height, box, cell);
      const remote = cdn.attachment(item, size.cols * cell.width, size.rows * cell.height);
      if (this.#canDraw(remote.url)) return pictureRows({ ...remote, ...size, fit: "contain" });
    }
    const icon = isPicture ? glyphs.image : glyphs.file;
    const size = ` (${humanSize(item.size)})`;
    const name: Span = {
      text: truncate(item.filename, Math.max(1, this.#width - 2 - width(size))),
      fg: "link",
      underline: true,
      ...(item.url && { link: item.url }),
    };
    return [textRow({ text: `${icon} `, fg: "muted" }, name, { text: size, fg: "muted" })];
  }

  #embedPicture(embed: Embed): Picture | null {
    const media =
      embed.kind === "gifv" ? (embed.thumbnail ?? embed.image) : (embed.image ?? embed.thumbnail);
    if (!media) return null;
    const remote = cdn.embedMedia(media);
    if (!this.#canDraw(remote.url)) return null;
    const large = embed.kind === "gifv" || embed.kind === "image";
    const box = large ? ATTACHMENT : EMBED_PICTURE;
    const size = fitCells(
      media.width ?? 400,
      media.height ?? 300,
      { ...box, cols: Math.min(box.cols, this.#width) },
      this.#options.cell,
    );
    return { ...remote, ...size, fit: "contain" };
  }

  #embed(embed: Embed): Row[] {
    const picture = this.#embedPicture(embed);
    const bar: Span = { text: `${this.#options.glyphs.wall} `, fg: "border" };
    const lines: TextLine[] = [];
    const link: Partial<Span> = embed.url
      ? { fg: "link", underline: true, link: embed.url }
      : { fg: "text" };
    // Their link is in the text already.
    const isMedia = embed.kind === "gifv" || embed.kind === "image";
    if (embed.title && !isMedia) {
      lines.push({ spans: [{ ...link, text: embed.title, bold: true }], first: [], rest: [] });
    }
    if (embed.description && !isMedia) {
      lines.push(...markdown(embed.description.slice(0, 2000), this.#markdown()));
    }
    let rows = this.#layout(lines, this.#width - 2);
    if (rows.length > EMBED_LINES) {
      rows = [...rows.slice(0, EMBED_LINES), textRow({ text: "…", fg: "muted" })];
    }
    const text = rows.map((row): Row => ({ ...row, spans: [bar, ...row.spans] }));
    return picture ? [...text, ...pictureRows(picture)] : text;
  }

  #thread(): Row[] {
    const { thread } = this.#message;
    if (!thread) return [];
    const { glyphs } = this.#options;
    const count = thread.messageCount ?? 0;
    const end = ` ${glyphs.separator} ${tn("{n} message", "{n} messages", count)}`;
    const room = Math.max(1, this.#width - 2 - width(end));
    const name = truncate(thread.name ?? t("Thread"), room);
    return [
      textRow(
        { text: `${glyphs.thread} ${name}`, fg: "accent", bold: true },
        { text: end, fg: "muted" },
      ),
    ];
  }

  #state(): Row[] {
    const { state, timestamp } = this.#message;
    const { glyphs, now, retryHint } = this.#options;
    if (state === "failed") {
      const text = `${glyphs.warning} ${t("Not sent.")} ${retryHint}`;
      return wrap([{ text, fg: "error", bold: true }], this.#width).map((spans) => ({ spans }));
    }
    // Usually it is gone before anybody could read it.
    if (state === "pending" && now - timestamp > 1000) {
      return [textRow({ text: t("sending…"), fg: "muted" })];
    }
    return [];
  }
}

export const renderMessage = (
  message: ChatMessage,
  grouped: boolean,
  options: MessageOptions,
): Row[] => new Renderer(message, options).render(grouped);

/** Every link of a message, once each: in its text, its files and its embeds. */
export function linksOf(message: ChatMessage, options: MarkdownOptions): string[] {
  const inText = markdown(message.content, options).flatMap(({ spans, code }) =>
    code ? [] : spans.flatMap(({ link }) => link ?? []),
  );
  const files = message.attachments.map(({ url }) => url);
  const embeds = message.embeds.map(({ url }) => url ?? "");
  return [...new Set([...inText, ...files, ...embeds])].filter((url) => url !== "");
}
