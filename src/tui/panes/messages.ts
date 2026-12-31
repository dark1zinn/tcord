/** The messages of the open channel: what is on screen, what is marked, and scrolling. */
import { type Hex, mix } from "../../core/color.ts";
import { t, tn } from "../../core/i18n.ts";
import { truncate, width, wrapWords } from "../../core/text.ts";
import type { ChatMessage } from "../../engine/generated/ChatMessage.ts";
import type { Row, Target } from "../../render/line.ts";
import { isGrouped, renderMessage } from "../../render/message.ts";
import type { MessageOptions } from "../../render/page.ts";
import { isOver } from "../../render/poll.ts";
import { clockTime, dayLabel, sameDay } from "../../render/time.ts";
import { isNewer } from "../../session/places.ts";
import type { Load } from "../../session/session.ts";
import type { Canvas, Point, Rect } from "../canvas.ts";
import type { Host } from "../layer.ts";
import { channelLabel, paintMarker } from "../parts.ts";

/** A line above a message. */
type Lead = { kind: "blank" } | { kind: "day"; text: string } | { kind: "new"; text: string };

/** A message with its place in the list, counted in rows from the top. */
interface Block {
  message: ChatMessage;
  lead: Lead[];
  rows: readonly Row[];
  start: number;
  end: number;
}

/** Left of the text: the marker, `@` for mentions, and a space. */
const INDENT = 3;
/** Above the first message: where the history begins, or how loading goes. */
const HEAD_ROWS = 2;
const SKELETON_AFTER_MS = 300;

type Found = (message: ChatMessage) => void;

/** Something to do with the message under the mouse. */
export interface Tool {
  text: string;
  run(): void;
}

/** What the messages ask of the screen they are on. */
export interface MessagesOwner {
  focus(): void;
  /** Show everything that can be done with the marked message, beside `at` if the mouse asks. */
  activate(at?: Point): void;
  /** The most useful of that, for the message under the mouse. */
  tools(message: ChatMessage): Tool[];
  /** A part of a message was clicked. */
  follow(target: Target, message: ChatMessage): void;
}

export class Messages {
  readonly #host: Host;
  readonly #owner: MessagesOwner;
  #channelId: string | null = null;
  /** The first screenful of this channel was shown. */
  #arrived = false;
  /** The marked message; null is whatever is newest. */
  #cursor: string | null = null;
  /** The newest message stays in view. */
  #pinned = true;
  /** Otherwise the top row, counted from the start of a message. */
  #anchor: { id: string; offset: number } | null = null;
  /** The newest message when the user scrolled up. */
  #left: string | null = null;
  /** As painted last. */
  #blocks: Block[] = [];
  #top = 0;
  #height = 1;
  /** A message to go to as soon as it is loaded. */
  #sought: { channelId: string; id: string; asked: boolean; found: Found } | null = null;
  readonly #revealed = new Set<string>();
  readonly #cache = new WeakMap<ChatMessage, { key: string; rows: Row[] }>();
  /** Animations run from the moment their message was marked. */
  #playing: { id: string; since: number } | null = null;

  constructor(host: Host, owner: MessagesOwner) {
    this.#host = host;
    this.#owner = owner;
  }

  // ----- what is marked ----------------------------------------------------------------------

  get #at(): number {
    const at = this.#blocks.findIndex(({ message }) => message.id === this.#cursor);
    return at < 0 ? this.#blocks.length - 1 : at;
  }

  get selected(): ChatMessage | null {
    return this.#blocks[this.#at]?.message ?? null;
  }

  #select(at: number): void {
    const block = this.#blocks[at];
    this.#cursor = at === this.#blocks.length - 1 ? null : (block?.message.id ?? null);
  }

  /** Go to a message of the open channel, wherever in its history that is. */
  seek(messageId: string, found: Found = () => {}): void {
    const channelId = this.#host.session.view.channel?.id;
    if (channelId) this.#sought = { channelId, id: messageId, asked: false, found };
  }

  /** One step towards the message that is sought. What it changes happens after painting. */
  #search(): void {
    const { session, notify } = this.#host;
    const { channel, history, stale } = session.view;
    const sought = this.#sought;
    if (!sought || !channel || !history.loaded || stale) return;
    if (sought.channelId !== channel.id) {
      this.#sought = null;
      return;
    }
    if (this.#goTo(sought.id)) {
      this.#sought = null;
      const message = this.selected;
      if (message) queueMicrotask(() => sought.found(message));
      return;
    }
    const load = session.loading(channel.id);
    if (load && load.failed === null) return;
    if (load || sought.asked) {
      this.#sought = null;
      // The list itself says why loading failed.
      if (!load) queueMicrotask(() => notify(t("That message is no longer there."), "info"));
      return;
    }
    queueMicrotask(() => {
      // Several frames may be drawn before this runs.
      if (sought.asked) return;
      sought.asked = true;
      void session.load(channel.id, { around: sought.id });
    });
  }

  /** Mark a message and show it. Returns false when it is not loaded. */
  #goTo(messageId: string): boolean {
    const at = this.#blocks.findIndex(({ message }) => message.id === messageId);
    const block = this.#blocks[at];
    if (!block) return false;
    this.#select(at);
    if (block.start < this.#top || block.end > this.#top + this.#height) {
      this.#scrollTo(block.start - Math.floor(this.#height / 3));
    }
    return true;
  }

  mark(message: ChatMessage): void {
    this.#select(this.#blocks.findIndex((block) => block.message.id === message.id));
  }

  isRevealed(message: ChatMessage): boolean {
    return this.#revealed.has(message.id);
  }

  toggleSpoilers(message: ChatMessage): void {
    if (!this.#revealed.delete(message.id)) this.#revealed.add(message.id);
  }

  // ----- scrolling ---------------------------------------------------------------------------

  get height(): number {
    return this.#height;
  }

  /** The newest message is in view. */
  get atBottom(): boolean {
    return this.#pinned && !this.#host.session.view.history.hasMoreAfter;
  }

  /** Messages that arrived below what is on screen. */
  get missed(): number {
    const left = this.#left;
    if (this.#pinned || left === null) return 0;
    return this.#blocks.filter(
      ({ message }) => message.state === "sent" && isNewer(message.id, left),
    ).length;
  }

  get #total(): number {
    return this.#blocks.at(-1)?.end ?? 0;
  }

  #scrollTo(row: number): void {
    const lowest = Math.max(0, this.#total - this.#height);
    this.#top = Math.max(0, Math.min(row, lowest));
    // Newer messages than those there keep it from being the bottom.
    if (this.#top >= lowest && !this.#host.session.view.history.hasMoreAfter) {
      this.#pinned = true;
      this.#anchor = null;
      return;
    }
    if (this.#pinned) {
      this.#left =
        this.#blocks.findLast(({ message }) => message.state === "sent")?.message.id ?? null;
    }
    this.#pinned = false;
    const block = this.#blocks.find(({ end }) => end > this.#top);
    this.#anchor = (block && { id: block.message.id, offset: this.#top - block.start }) || null;
  }

  toBottom(): void {
    this.#host.session.loadNewest();
    this.#cursor = null;
    this.#pinned = true;
    this.#anchor = null;
  }

  toTop(): void {
    this.#select(0);
    this.#scrollTo(0);
  }

  /** Mark the next message, or first show the rest of one that does not fit on the screen. */
  move(by: number): void {
    const direction = Math.sign(by);
    const at = this.#at;
    const block = this.#blocks[at];
    if (!block) return;
    const half = Math.ceil(this.#height / 2);
    const bottom = this.#top + this.#height;
    if (direction > 0 && block.end > bottom) {
      return this.#scrollTo(Math.min(block.end - this.#height, this.#top + half));
    }
    if (direction < 0 && block.start < this.#top) {
      return this.#scrollTo(Math.max(block.start, this.#top - half));
    }
    const next = this.#blocks[at + direction];
    if (!next) {
      if (direction < 0) this.#scrollTo(0);
      return;
    }
    this.#select(at + direction);
    const isTall = next.end - next.start > this.#height;
    if (next.start < this.#top) this.#scrollTo(isTall ? next.end - this.#height : next.start);
    else if (next.end > bottom) this.#scrollTo(isTall ? next.start : next.end - this.#height);
  }

  /** Scroll by rows; the marker stays on the screen. */
  scroll(rows: number): void {
    const block = this.#blocks[this.#at];
    if (!block) return;
    this.#scrollTo(this.#top + rows);
    const bottom = this.#top + this.#height;
    if (block.start >= this.#top && block.end <= bottom) return;
    const whole = this.#blocks.filter(({ start, end }) => start >= this.#top && end <= bottom);
    const nearest = block.start < this.#top ? whole[0] : whole.at(-1);
    if (nearest) this.#select(this.#blocks.indexOf(nearest));
    else if (block.end <= this.#top || block.start >= bottom) {
      // One message fills the screen.
      this.#select(this.#blocks.findIndex(({ end }) => end > this.#top));
    }
  }

  // ----- layout ------------------------------------------------------------------------------

  #options(canvas: Canvas, columns: number): MessageOptions {
    const { settings, pictures, keys } = this.#host;
    const { appearance } = settings;
    const { protocol } = pictures;
    const key = (id: "message.retry" | "message.delete"): string =>
      keys.keymap.hint(id, "messages");
    return {
      width: columns,
      glyphs: canvas.glyphs,
      density: appearance.message_density,
      timestamps: appearance.show_timestamps,
      clock: appearance.time_format,
      now: Date.now(),
      background: canvas.theme.background,
      // A few half blocks do not make a face.
      avatars: appearance.show_avatars && protocol === "kitty",
      pictures: appearance.show_images && protocol !== "off",
      inline: appearance.show_images && protocol === "kitty",
      cell: pictures.cell,
      broken: pictures.broken,
      reveal: false,
      waitsUntil: null,
      me: this.#host.session.connection.auth.user?.id ?? null,
      retryHint: t("{retry} tries again, {discard} discards it.", {
        retry: key("message.retry"),
        discard: key("message.delete"),
      }),
    };
  }

  #rowsOf(message: ChatMessage, grouped: boolean, options: MessageOptions, base: string): Row[] {
    const { state, timestamp, content, poll } = message;
    const reveal = this.#revealed.has(message.id);
    const isLate = state === "pending" && options.now - timestamp > 1000;
    if (state === "pending" && !isLate) this.#host.wake(1001 - (options.now - timestamp));
    // "5 minutes ago" changes without anybody doing something.
    const minute = content.includes("<t:") ? Math.floor(options.now / 60_000) : 0;
    const isOpen = poll !== null && !isOver(poll, options.now);
    const waitsUntil = state === "failed" ? this.#host.session.outbox.waitsUntil(message.id) : null;
    const key = `${base} ${grouped} ${reveal} ${isLate} ${minute} ${isOpen} ${waitsUntil}`;
    const known = this.#cache.get(message);
    if (known?.key === key) return known.rows;
    const rows = renderMessage(message, grouped, { ...options, reveal, waitsUntil });
    this.#cache.set(message, { key, rows });
    return rows;
  }

  #layout(canvas: Canvas, columns: number): void {
    const { session, settings, pictures } = this.#host;
    const { history } = session.view;
    const options = this.#options(canvas, columns);
    const { glyphs, now, clock } = options;
    const base = JSON.stringify([
      { ...options, glyphs: glyphs.text + glyphs.box, now: 0 },
      pictures.revision,
    ]);
    const { newSince } = session;
    const isCozy = settings.appearance.message_density === "cozy";
    const news =
      newSince === null
        ? []
        : history.messages.filter(({ id, state }) => state === "sent" && isNewer(id, newSince));
    const lastRead = history.messages.find(({ id }) => id === newSince);
    let start = HEAD_ROWS;
    this.#blocks = history.messages.map((message, index, all) => {
      const previous = all[index - 1];
      const lead: Lead[] = [];
      if (!previous || !sameDay(previous.timestamp, message.timestamp)) {
        lead.push({ kind: "day", text: dayLabel(message.timestamp, now) });
      }
      if (message === news[0]) {
        const text = lastRead
          ? tn("{n} new since {time}", "{n} new since {time}", news.length, {
              time: clockTime(lastRead.timestamp, clock),
            })
          : tn("{n} new", "{n} new", news.length);
        lead.push({ kind: "new", text });
      }
      const grouped = lead.length === 0 && isGrouped(previous, message);
      if (previous && !grouped && isCozy) lead.unshift({ kind: "blank" });
      const rows = this.#rowsOf(message, grouped, options, base);
      const block = { message, lead, rows, start, end: start + lead.length + rows.length };
      start = block.end;
      return block;
    });
  }

  /** Where the first screenful begins: at the news, if they are more than a screen. */
  #arrive(): void {
    this.#arrived = true;
    this.toBottom();
    const at = this.#blocks.findIndex(({ lead }) => lead.some(({ kind }) => kind === "new"));
    const block = this.#blocks[at];
    if (!block || block.start >= this.#total - this.#height) return;
    this.#select(at);
    this.#scrollTo(block.start);
  }

  /** The top row for the messages there are now. */
  #place(): void {
    const anchor = this.#anchor;
    const block = anchor && this.#blocks.find(({ message }) => message.id === anchor.id);
    if (this.#pinned || !block) this.#scrollTo(Infinity);
    else this.#scrollTo(block.start + anchor.offset);
    // News must not push the marked message off the screen.
    const marked = this.#cursor !== null && this.#blocks[this.#at];
    if (this.#pinned && marked && marked.start < this.#top) this.#scrollTo(marked.start);
  }

  // ----- painting ----------------------------------------------------------------------------

  paint(canvas: Canvas, rect: Rect, focused: boolean): void {
    const { session } = this.#host;
    const { channel, history } = session.view;
    if (!channel) return;
    if (channel.id !== this.#channelId) {
      this.#channelId = channel.id;
      this.#arrived = false;
      this.#revealed.clear();
      this.toBottom();
    }
    this.#height = rect.h;
    this.#layout(canvas, rect.w - INDENT - 1);
    const load = session.loading(channel.id);
    if (this.#blocks.length === 0) {
      this.#top = 0;
      this.#paintNothing(canvas, rect, channelLabel(channel), load);
      return;
    }
    // A message sent before the history came is no reason to stay at the top.
    if (!this.#arrived && history.loaded) this.#arrive();
    this.#search();
    this.#place();
    if (this.#top < 10 && (!this.#pinned || this.#total < rect.h)) {
      // Not while painting: it changes what is painted.
      queueMicrotask(() => session.loadOlder());
    }
    if (this.#total - this.#top - rect.h < 10) queueMicrotask(() => session.loadNewer());
    // Few messages sit above the text box, not at the top.
    const gap = Math.max(0, rect.h - this.#total);
    canvas.clip(rect, () => {
      canvas.hit({ rect, wheel: (direction) => this.scroll(3 * direction) });
      this.#paintHead(canvas, rect, rect.y + gap - this.#top, channelLabel(channel), load);
      const at = this.#at;
      this.#blocks.forEach((block, index) => {
        if (block.end <= this.#top || block.start >= this.#top + rect.h) return;
        const y = rect.y + gap + block.start - this.#top;
        this.#paintBlock(canvas, { ...rect, y }, block, index === at, focused);
      });
    });
  }

  #paintHead(
    canvas: Canvas,
    rect: Rect,
    y: number,
    label: string,
    load: Pick<Load, "page" | "failed"> | null,
  ): void {
    const { history } = this.#host.session.view;
    const x = rect.x + INDENT;
    if (load?.failed) {
      const retry = this.#host.keys.keymap.hint("message.retry", "messages");
      const text = t("Could not load messages: {reason} {key} tries again.", {
        reason: load.failed,
        key: retry,
      });
      canvas.text(x, y, `${canvas.glyphs.warning} ${text}`, "error");
    } else if (history.hasMoreBefore) {
      if (load?.page === "older") canvas.text(x, y, t("Loading older messages…"), "muted");
    } else {
      canvas.text(x, y, t("This is the beginning of {channel}", { channel: label }), "muted", {
        bold: true,
      });
    }
  }

  /** Loading, failed and empty never look the same. */
  #paintNothing(
    canvas: Canvas,
    rect: Rect,
    label: string,
    load: { since: number; failed: string | null } | null,
  ): void {
    const { history } = this.#host.session.view;
    const x = rect.x + INDENT;
    const room = rect.w - INDENT - 1;
    const lines = (from: number, text: string, color: "text" | "muted"): number => {
      const wrapped = wrapWords(text, room);
      wrapped.forEach((line, index) => canvas.text(x, from + index, line, color));
      return from + wrapped.length;
    };
    canvas.clip(rect, () => {
      let y = rect.y + 1;
      if (load?.failed) {
        const title = `${canvas.glyphs.warning} ${t("Could not load messages")}`;
        canvas.text(x, y, title, "error", { bold: true });
        y = lines(y + 2, load.failed, "text");
        y = lines(y, t("Your draft is safe."), "muted") + 1;
        const button = `[ ${t("Try again")} ]`;
        canvas.text(x, y, button, "accent", { bold: true });
        canvas.hit({
          rect: { x, y, w: width(button), h: 1 },
          click: () => void this.reload(),
        });
        return;
      }
      if (history.loaded) {
        canvas.text(x, y, t("This is the beginning of {channel}", { channel: label }), "text", {
          bold: true,
        });
        lines(y + 2, t("No messages yet. Write the first one below."), "muted");
        return;
      }
      const waited = load ? Date.now() - load.since : 0;
      if (waited < SKELETON_AFTER_MS) {
        this.#host.wake(SKELETON_AFTER_MS - waited);
        return;
      }
      const { loading } = canvas.glyphs;
      for (const size of [27, 17]) {
        canvas.text(x, y, `${loading.repeat(7)}  ${loading.repeat(4)}`, "border");
        canvas.text(x, y + 1, loading.repeat(Math.min(size, room)), "border");
        y += 3;
      }
      canvas.text(x, y, t("Loading messages…"), "muted");
    });
  }

  /** After a failure. Returns false when nothing failed. */
  reload(): boolean {
    const { session } = this.#host;
    const { channel } = session.view;
    const load = channel && session.loading(channel.id);
    if (!load?.failed) return false;
    void session.load(channel!.id, load.page);
    return true;
  }

  #paintBlock(canvas: Canvas, rect: Rect, block: Block, marked: boolean, focused: boolean): void {
    const { x, w } = rect;
    const { message, lead, rows } = block;
    let { y } = rect;
    for (const line of lead) {
      if (line.kind !== "blank") {
        const color = line.kind === "new" ? "mention" : "border";
        canvas.rule(x + 1, y, w - 2, canvas.glyphs.line, color);
        const text = ` ${truncate(line.text, w - 8)} `;
        canvas.text(x + 3, y, text, line.kind === "new" ? "mention" : "muted", { bold: true });
      }
      y++;
    }
    const area = { x, y, w, h: rows.length };
    const isOver = canvas.isOver(area);
    if (message.mentionsMe) {
      const { background, mention } = canvas.theme;
      const tint: Hex = mix(background, mention, 0.12);
      canvas.fill(area, tint);
    }
    canvas.hover(area, "background");
    if (marked) paintMarker(canvas, area, focused);
    if (message.mentionsMe) canvas.text(x + 1, y, "@", "mention", { bold: true });
    const mark = (): void => {
      this.#select(this.#blocks.indexOf(block));
      this.#owner.focus();
    };
    canvas.hit({
      rect: area,
      click: () => (marked && focused ? this.#owner.activate() : mark()),
      menu: (at) => {
        mark();
        this.#owner.activate(at);
      },
    });
    const playing = this.#playingFor(message, marked && focused);
    const base = message.state === "pending" ? "muted" : "text";
    rows.forEach((row, index) => {
      const at = y + index;
      if (at < rect.y - rows.length || !canvas.visible(x, at, 1)) return;
      const left = x + INDENT;
      if (row.fill) canvas.fill({ x: left, y: at, w: w - INDENT - 1, h: 1 }, row.fill);
      canvas.line(left, at, row.spans, base);
      const { pictures } = this.#host;
      for (const part of row.pictures ?? []) {
        pictures.draw(canvas, part.picture, part.row, left + part.x, at, playing);
        const { link, cols } = part.picture;
        if (link) this.#paintLink(canvas, { x: left + part.x, y: at, w: cols, h: 1 }, link);
      }
      let column = left;
      for (const span of row.spans) {
        if (span.picture) pictures.draw(canvas, span.picture, 0, column, at, playing);
        const { link, target } = span;
        const part = { x: column, y: at, w: width(span.text), h: 1 };
        if (link) this.#paintLink(canvas, part, link);
        else if (target) {
          canvas.hit({ rect: part, click: () => this.#owner.follow(target, message) });
        }
        column += part.w;
      }
    });
    if (isOver) this.#paintTools(canvas, area, message);
  }

  /** The address is shown before the click: the text can say something else. */
  #paintLink(canvas: Canvas, rect: Rect, link: string): void {
    if (canvas.isOver(rect)) canvas.tip = link;
    canvas.hit({ rect, click: () => this.#host.openUrl(link) });
  }

  /** On the right of the message under the mouse. */
  #paintTools(canvas: Canvas, area: Rect, message: ChatMessage): void {
    const tools = this.#owner.tools(message);
    const sizeOf = (list: readonly Tool[]): number =>
      list.reduce((sum, { text }) => sum + width(text) + 2, 0);
    // The last ones matter most.
    while (tools.length > 1 && sizeOf(tools) > 0.6 * area.w) tools.shift();
    const size = sizeOf(tools);
    // A long message can begin above the screen.
    const y = Math.max(area.y, canvas.area.y);
    let x = area.x + area.w - 1 - size;
    canvas.fill({ x, y, w: size, h: 1 }, "surface");
    for (const { text, run } of tools) {
      const rect = { x, y, w: width(text) + 2, h: 1 };
      const isOver = canvas.isOver(rect);
      if (isOver) canvas.fill(rect, "selection");
      canvas.text(x + 1, y, text, isOver ? "text" : "accent", { bold: isOver });
      canvas.hit({ rect, click: run });
      x += rect.w;
    }
  }

  /** How long the animations of a message have been running; null when they stand still. */
  #playingFor(message: ChatMessage, marked: boolean): number | null {
    const { animate_media, reduced_motion } = this.#host.settings.appearance;
    if (!marked || !animate_media || reduced_motion) return null;
    if (this.#playing?.id !== message.id) this.#playing = { id: message.id, since: Date.now() };
    return Date.now() - this.#playing.since;
  }
}
