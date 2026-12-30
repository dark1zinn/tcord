/** A message as rows of styled text. Its parts are in files.ts and embed.ts. */
import { fromNumber, readable } from "../core/color.ts";
import { t, tn } from "../core/i18n.ts";
import { truncate, width } from "../core/text.ts";
import type { Attachment } from "../engine/generated/Attachment.ts";
import type { ChatMessage } from "../engine/generated/ChatMessage.ts";
import type { Embed } from "../engine/generated/Embed.ts";
import type { Poll } from "../engine/generated/Poll.ts";
import type { Snapshot } from "../engine/generated/Snapshot.ts";
import type { Sticker } from "../engine/generated/Sticker.ts";
import * as cdn from "./cdn.ts";
import {
  componentRows,
  flat,
  isHidden,
  isInteractive,
  linksIn,
  textOf,
  textsIn,
} from "./component.ts";
import { embedPicture, embedRows } from "./embed.ts";
import { fileRows, isSpoiler } from "./files.ts";
import { type Line, type Picture, type Row, type Span, wrap } from "./line.ts";
import {
  CUSTOM_EMOJI,
  hasSpoiler,
  markdown,
  type MarkdownOptions,
  preview,
  type TextLine,
} from "./markdown.ts";
import {
  isNotice,
  isWritten,
  noticeRows,
  startOfThread,
  THREAD_STARTER,
  withoutPacked,
} from "./notice.ts";
import { indented, type MessageOptions, Page, pictureRows, textRow } from "./page.ts";
import { pollRows, pollText, reactionRows } from "./poll.ts";
import { clockTime, dayLabel, sameDay } from "./time.ts";

/** Messages of one author this close together share a header. */
const GROUP_MS = 7 * 60_000;
/** Longer lines are hard to read. */
const MAX_TEXT = 100;
const AVATAR = { cols: 4, rows: 2 };
const LARGE_EMOJI = { cols: 4, rows: 2 };
const MAX_LARGE_EMOJI = 27;
const STICKER = { cols: 16, rows: 8 };
const REPLY = 19;
/** Flags of a message: only this user sees it, and the app has not answered yet. */
const EPHEMERAL = 1 << 6;
const LOADING = 1 << 7;
/** The components are the whole message, and show its files where they belong. */
const COMPONENTS_V2 = 1 << 15;

/** Whether it follows the message before without a space and a header. So do notices in a row. */
export function isGrouped(previous: ChatMessage | undefined, message: ChatMessage): boolean {
  if (!previous || !sameDay(message.timestamp, previous.timestamp)) return false;
  if (isNotice(message) && isNotice(previous)) return true;
  return (
    previous.author.id === message.author.id &&
    isWritten(message) &&
    isWritten(previous) &&
    message.kind !== REPLY &&
    message.referenced === null &&
    message.timestamp - previous.timestamp <= GROUP_MS
  );
}

class Renderer {
  readonly #message: ChatMessage;
  readonly #options: MessageOptions;
  readonly #page: Page;

  constructor(message: ChatMessage, options: MessageOptions) {
    this.#message = message;
    this.#options = options;
    const column = this.#avatarColumn ? AVATAR.cols + 1 : 0;
    this.#page = new Page(options, Math.min(MAX_TEXT, options.width - column), message.names);
  }

  get #avatarColumn(): boolean {
    return this.#options.avatars && this.#options.density === "cozy";
  }

  get #width(): number {
    return this.#page.width;
  }

  render(grouped: boolean): Row[] {
    const compact = this.#options.density === "compact";
    const notice = noticeRows(this.#message, this.#page, this.#time());
    const rows = notice ?? (compact ? this.#compact() : this.#cozy(grouped));
    const { poll, reactions } = this.#message;
    rows.push(
      ...this.#attached(),
      ...(poll ? pollRows(poll, this.#page) : []),
      ...this.#thread(),
      ...reactionRows(reactions, this.#page),
      ...this.#state(),
    );
    if (rows.length === 0) rows.push(textRow());
    return this.#avatarColumn ? this.#withAvatar(rows, grouped || notice !== null) : rows;
  }

  /** Everything below the text. */
  #attached(): Row[] {
    const { stickers, embeds, components, snapshots } = this.#message;
    return [
      ...stickers.flatMap((sticker) => this.#sticker(sticker)),
      ...filesOf(this.#message).flatMap((file) => fileRows(file, this.#page)),
      ...withoutPacked(embeds).flatMap((embed) => this.#embed(embed)),
      ...componentRows(components, this.#page),
      ...snapshots.flatMap((snapshot) => this.#forward(snapshot)),
    ];
  }

  #embed(embed: Embed): Row[] {
    const rows = embedRows(embed, this.#page);
    // A picture that is not drawn is named by the link in the text, if there is one.
    if (rows.length > 0 || this.#message.content.trim() || !embed.url) return rows;
    return wrap(
      [{ text: embed.url, fg: "link", underline: true, link: embed.url }],
      this.#width,
    ).map((spans) => ({ spans }));
  }

  /** What was forwarded, with a bar beside it. */
  #forward(snapshot: Snapshot): Row[] {
    const { glyphs, clock, now } = this.#options;
    const { origin, names } = this.#message;
    const channel = names.find(({ kind, id }) => kind === "channel" && id === origin?.channelId);
    const from = channel
      ? t("Forwarded from {place}", { place: `#${channel.name}` })
      : t("Forwarded");
    const { timestamp } = snapshot;
    const time =
      timestamp === null ? "" : `${dayLabel(timestamp, now)} ${clockTime(timestamp, clock)}`;
    const title = [`${glyphs.forward} ${from}`, time].filter(Boolean).join(` ${glyphs.separator} `);
    const inside = new Renderer(copyOf(this.#message, snapshot), {
      ...this.#options,
      width: this.#width - 2,
      density: "cozy",
      avatars: false,
    });
    return [
      textRow({ text: truncate(title, this.#width), fg: "muted" }),
      ...indented([...inside.#text(), ...inside.#attached()], {
        text: `${glyphs.wall} `,
        fg: "border",
      }),
    ];
  }

  // ----- header ------------------------------------------------------------------------------

  #author(): Span {
    const { authorName: text, authorColor, author } = this.#message;
    const fg = authorColor
      ? readable(fromNumber(authorColor), this.#options.background)
      : ("text" as const);
    return { text, fg, bold: true, target: { kind: "person", userId: author.id } };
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
      ...this.#page.layout([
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
    const moved = indented(rows, { text: " ".repeat(AVATAR.cols + 1) });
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
      return [textRow(mark, { text: t("The original message is not available."), fg: "muted" })];
    }
    const { author } = referenced;
    const known = names.find((name) => name.kind === "user" && name.id === author.id);
    const name = known?.name ?? author.globalName ?? author.username;
    const content = quoteOf(referenced, this.#page.markdown);
    const text = truncate(`${name}: ${content || t("(no text)")}`, this.#width - 2);
    return [textRow(mark, { text, fg: "muted", target: { kind: "answered" } })];
  }

  /** The GIF below shows what the link in the text points to. */
  get #isGifLink(): boolean {
    const { content, embeds } = this.#message;
    const link = content.trim();
    return embeds.some(
      (embed) =>
        embed.kind === "gifv" && embed.url === link && embedPicture(embed, this.#page) !== null,
    );
  }

  #lines(): TextLine[] {
    const { content, editedTimestamp, kind, flags } = this.#message;
    const { glyphs } = this.#options;
    const lines =
      content.trim() && !this.#isGifLink && !this.#largeEmoji()
        ? markdown(content, this.#page.markdown)
        : [];
    const say = (text: string): void => {
      lines.push({ spans: [{ text, fg: "muted" }], first: [], rest: [] });
    };
    if (!isWritten(this.#message)) {
      const text = t("[a kind of message Tcord does not know yet: {kind}]", { kind });
      say(`${glyphs.warning} ${text}`);
    } else if (flags & LOADING && this.#isEmpty) say(t("The app is working on an answer…"));
    if (editedTimestamp !== null) {
      const edited: Span = { text: ` ${t("(edited)")}`, fg: "muted" };
      const last = lines.at(-1);
      if (last && !last.code) lines[lines.length - 1] = { ...last, spans: [...last.spans, edited] };
      else lines.push({ spans: [{ ...edited, text: edited.text.trim() }], first: [], rest: [] });
    }
    if (lines.length === 0 && this.#isEmpty) {
      say(`${glyphs.warning} ${t("[this message has something Tcord cannot show yet]")}`);
    }
    return lines;
  }

  get #isEmpty(): boolean {
    const { content, stickers, embeds, components, snapshots, thread, poll } = this.#message;
    const parts = [stickers, filesOf(this.#message), embeds, components, snapshots].some(
      (list) => list.length > 0,
    );
    return !content.trim() && !parts && !thread && !poll;
  }

  #text(): Row[] {
    return this.#largeEmoji() ?? this.#page.layout(this.#lines());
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
    if (!pictures.every(({ url }) => this.#page.canDraw(url))) return null;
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
    if (remote && this.#page.canDraw(remote.url)) {
      return pictureRows({ ...remote, ...STICKER, fit: "contain" });
    }
    const text = truncate(t("[sticker: {name}]", { name: item.name }), this.#width);
    return [textRow({ text, fg: "muted" })];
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
        {
          text: `${glyphs.thread} ${name}`,
          fg: "accent",
          bold: true,
          target: { kind: "thread" },
        },
        { text: end, fg: "muted" },
      ),
    ];
  }

  #state(): Row[] {
    const { state, uploaded, timestamp, flags } = this.#message;
    const { glyphs, now, clock, retryHint, waitsUntil } = this.#options;
    if (state === "failed") {
      if (waitsUntil !== null) {
        const time = clockTime(waitsUntil, clock);
        const waits = t("Waiting for the connection. It is sent by itself until {time}.", { time });
        const line = [{ text: `${glyphs.waiting} ${waits}`, fg: "muted" as const }];
        return wrap(line, this.#width).map((spans) => ({ spans }));
      }
      const text = `${glyphs.warning} ${t("Not sent.")} ${retryHint}`;
      return wrap([{ text, fg: "error", bold: true }], this.#width).map((spans) => ({ spans }));
    }
    if (uploaded !== null) {
      return [
        textRow({ text: t("sending files… {percent}%", { percent: uploaded }), fg: "muted" }),
      ];
    }
    // Usually it is gone before anybody could read it.
    if (state === "pending" && now - timestamp > 1000) {
      return [textRow({ text: t("sending…"), fg: "muted" })];
    }
    return flags & EPHEMERAL ? [textRow({ text: t("Only you can see this."), fg: "muted" })] : [];
  }
}

export const renderMessage = (
  message: ChatMessage,
  grouped: boolean,
  options: MessageOptions,
): Row[] => new Renderer(startOfThread(message), options).render(grouped);

/** What a forward carries, as a message of its own. */
const copyOf = (message: ChatMessage, snapshot: Snapshot): ChatMessage => ({
  ...message,
  ...snapshot,
  timestamp: snapshot.timestamp ?? message.timestamp,
  editedTimestamp: null,
  kind: 0,
  referenced: null,
  origin: null,
  snapshots: [],
  thread: null,
  poll: null,
  reactions: [],
  state: "sent",
});

type Content = Pick<Snapshot, "content" | "flags" | "embeds" | "attachments" | "components"> & {
  snapshots?: readonly Snapshot[];
  poll?: Poll | null;
  kind?: number;
  referenced?: Content | null;
};

/** The message and what it carries. The first message of a thread stands for another one. */
const layers = (message: Content): Content[] => [
  message,
  ...(message.snapshots ?? []),
  ...(message.kind === THREAD_STARTER && message.referenced ? layers(message.referenced) : []),
];

const filesOf = ({ flags, attachments }: Pick<Content, "flags" | "attachments">): Attachment[] =>
  flags & COMPONENTS_V2 ? [] : attachments;

const embedTexts = ({ title, description, fields }: Embed): string[] => [
  title ?? "",
  description ?? "",
  ...fields.flatMap(({ name, value }) => [name, value]),
];

/** The text to copy: what was written, else what is in embeds and files. */
export const plainOf = (message: Content, hide = false): string =>
  layers(message)
    .flatMap(({ content, embeds, components, attachments, poll }) =>
      content.trim()
        ? [content]
        : [
            ...(poll ? [pollText(poll)] : []),
            ...embeds.flatMap(embedTexts),
            ...textsIn(components, hide),
            ...attachments.map(({ filename }) => filename),
          ],
    )
    .filter((text) => text.trim() !== "")
    .join("\n");

/** The message in one line, to quote it. What is hidden stays hidden. */
export function quoteOf(message: Content, options: MarkdownOptions): string {
  // Pictures of emoji have no place in it. Nothing is cut before the marks of spoilers are read.
  const { emoji: _, ...plain } = options;
  return preview(plainOf(message, !options.reveal), plain);
}

/** Whether something is hidden until the reader asks for it. */
export const hasSpoilers = (message: Content): boolean =>
  layers(message).some(
    ({ content, embeds, components, attachments }) =>
      attachments.some(isSpoiler) ||
      flat(components).some(isHidden) ||
      [content, ...embeds.flatMap(embedTexts), ...flat(components).map(textOf)].some(hasSpoiler),
  );

/** Whether it has buttons or menus that Tcord cannot use. */
export const hasControls = (message: Content): boolean =>
  layers(message).some(({ components }) => flat(components).some(isInteractive));

/** Every link of a message, once each: in its texts, its files and its embeds. */
export function linksOf(message: Content, options: MarkdownOptions): string[] {
  const inText = (text: string): string[] =>
    markdown(text, options).flatMap(({ spans, code }) =>
      code ? [] : spans.flatMap(({ link }) => link ?? []),
    );
  const links = layers(message).flatMap(({ content, embeds, components, attachments }) => [
    ...inText(content),
    ...attachments.map(({ url }) => url),
    ...embeds.flatMap((embed) => [
      embed.url ?? "",
      ...embedTexts(embed).flatMap(inText),
      ...(embed.kind === "rich" ? [embed.image?.url ?? ""] : []),
    ]),
    ...flat(components).flatMap((one) => [...inText(textOf(one)), ...linksIn(one)]),
  ]);
  return [...new Set(links)].filter((url) => url !== "");
}
