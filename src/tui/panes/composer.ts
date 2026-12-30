/** The text box. What it holds lives in the session's drafts, one for each channel. */
import { t } from "../../core/i18n.ts";
import { fromNumber, readable } from "../../core/color.ts";
import type { ChannelItem } from "../../engine/generated/ChannelItem.ts";
import { truncate, width } from "../../core/text.ts";
import type { Color } from "../../render/line.ts";
import { clockTime, dayLabel, sameDay } from "../../render/time.ts";
import { duration, humanSize } from "../../render/files.ts";
import type { Candidate } from "../../session/completer.ts";
import type { DraftFile } from "../../session/drafts.ts";
import { encode } from "../../session/marks.ts";
import { MAX_MESSAGE, messageLength } from "../../session/session.ts";
import type { Canvas, Point, Rect } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { Key } from "../keymap/keys.ts";
import type { Host } from "../layer.ts";
import { channelIcon, channelLabel, paintEmoji, paintMarker, scrollTo } from "../parts.ts";

const MAX_ROWS = 10;
const MAX_CANDIDATES = 8;
const LIST_COLUMNS = 60;
const MAX_FILE_ROWS = 4;
const MAX_WAKE_MS = 60 * 60_000;
const MAX_ROWS_LOW = 3;
/** The length is shown from here on. */
const COUNT_FROM = 1800;

export class Composer {
  readonly #host: Host;
  readonly #focus: () => void;
  /** Show what can be done with the files. */
  readonly #showFiles: (at: Point) => void;
  readonly #input = new TextInput({ multiline: true });
  /** The marked line of the list above the box. */
  #cursor = 0;
  #top = 0;

  constructor(host: Host, focus: () => void, showFiles: (at: Point) => void) {
    this.#host = host;
    this.#focus = focus;
    this.#showFiles = showFiles;
  }

  /** The open channel, if the user may write there. */
  get #channel() {
    const { channel } = this.#host.session.view;
    return channel?.writable ? channel : null;
  }

  get isUsable(): boolean {
    return this.#channel !== null;
  }

  /** Show what belongs to the open channel. */
  #sync(): void {
    const { session } = this.#host;
    const { channel } = session.view;
    if (!channel) return;
    const { text, cursor, marks } = session.drafts.current(channel.id);
    if (text !== this.#input.text || cursor !== this.#input.cursor) this.#input.set(text, cursor);
    this.#input.marks = marks;
  }

  get isEmpty(): boolean {
    this.#sync();
    return this.#input.text === "";
  }

  key(key: Key): void {
    if (!this.isUsable) return;
    this.#sync();
    if (this.#input.key(key)) this.#save();
    if (key === ":") this.#host.session.completer.closeEmoji();
  }

  // ----- the list above the box --------------------------------------------------------------

  /** Whether something is offered for what stands before the cursor. */
  get isChoosing(): boolean {
    return this.#host.session.completer.candidates().length > 0;
  }

  /** Use a key for the list. Returns false when it is not open or the key means something else. */
  choose(key: Key): boolean {
    const { completer } = this.#host.session;
    const all = completer.candidates();
    if (all.length === 0) return false;
    switch (key) {
      case "enter":
      case "tab": {
        const chosen = all[Math.min(this.#cursor, all.length - 1)];
        if (chosen) this.#accept(chosen);
        return true;
      }
      case "up":
      case "shift+tab":
        this.#cursor = (this.#cursor + all.length - 1) % all.length;
        return true;
      case "down":
        this.#cursor = (this.#cursor + 1) % all.length;
        return true;
      case "escape":
        completer.dismiss();
        return true;
      default:
        // What is typed now changes the list, so its best line is marked again.
        this.#cursor = 0;
        return false;
    }
  }

  #accept(candidate: Candidate): void {
    this.#host.session.completer.accept(candidate);
    this.#cursor = 0;
  }

  /** Above `rect`, over the messages. */
  #paintList(canvas: Canvas, rect: Rect): void {
    const all = this.#host.session.completer.candidates();
    const rows = Math.min(MAX_CANDIDATES, all.length, rect.y - canvas.area.y - 2);
    if (rows < 1) return;
    this.#cursor = Math.min(this.#cursor, all.length - 1);
    this.#top = scrollTo(this.#top, this.#cursor, all.length, rows);
    const box = {
      x: rect.x,
      y: rect.y - rows - 2,
      w: Math.min(LIST_COLUMNS, rect.w),
      h: rows + 2,
    };
    canvas.fill(box, "surface");
    canvas.box(box, false, "border");
    const move = (by: number): void => {
      this.#cursor = Math.max(0, Math.min(all.length - 1, this.#cursor + by));
    };
    canvas.hit({ rect: box, click: () => {}, menu: () => {}, wheel: move });
    all.slice(this.#top, this.#top + rows).forEach((candidate, index) => {
      const row = { x: box.x + 1, y: box.y + 1 + index, w: box.w - 2, h: 1 };
      const isMarked = this.#top + index === this.#cursor;
      if (isMarked) paintMarker(canvas, row, true);
      else canvas.hover(row);
      this.#paintCandidate(canvas, row, candidate, isMarked);
      canvas.hit({ rect: row, click: () => this.#accept(candidate) });
    });
  }

  #paintCandidate(canvas: Canvas, row: Rect, candidate: Candidate, bold: boolean): void {
    const { glyphs } = this.#host;
    let x = row.x + 2;
    let name: string;
    let note = "";
    let color: Color = "text";
    switch (candidate.kind) {
      case "mention": {
        const { mention } = candidate;
        name = `@${mention.name}`;
        if (mention.color !== null) {
          color = readable(fromNumber(mention.color), canvas.theme.surface);
        }
        if (mention.kind === "user") note = mention.username ?? "";
        else if (mention.kind === "role") note = t("role");
        else note = mention.id === "here" ? t("everybody online") : t("everybody here");
        break;
      }
      case "channel":
        name = `${channelIcon(candidate.channel, glyphs)} ${candidate.channel.title}`;
        break;
      case "emoji":
        x += paintEmoji(canvas, this.#host, x, row.y, candidate.entry.emoji) + 1;
        ({ name, note } = candidate.entry);
        break;
    }
    const end = row.x + row.w - 1;
    note = truncate(note, Math.floor(row.w / 2));
    canvas.text(x, row.y, truncate(name, end - width(note) - 2 - x), color, { bold });
    canvas.textRight(end, row.y, note, "muted");
  }

  paste(text: string): void {
    if (!this.isUsable) return;
    this.#sync();
    this.#input.insert(text);
    this.#save();
  }

  #save(): void {
    this.#host.session.type(this.#input.text, this.#input.cursor);
  }

  /** The files of the draft; not while a message is edited. */
  get #files(): readonly DraftFile[] {
    const { drafts, view, attachments } = this.#host.session;
    return view.channel && !drafts.edit(view.channel.id) ? attachments.files : [];
  }

  /** What is being answered or edited. */
  get #banner(): string | null {
    const { session, settings, keys, glyphs } = this.#host;
    const { channel, history } = session.view;
    if (!channel) return null;
    const cancel = keys.keymap.hint("composer.cancel", "composer");
    const edit = session.drafts.edit(channel.id);
    if (edit) {
      const message = history.messages.find(({ id }) => id === edit.messageId);
      const time = message && clockTime(message.timestamp, settings.appearance.time_format);
      const text = time
        ? t("Editing your message from {time}", { time })
        : t("Editing your message");
      return `${glyphs.draft} ${text}   ${cancel} ${t("cancel, your draft comes back")}`;
    }
    const { reply } = session.drafts.draft(channel.id);
    if (!reply) return null;
    const text = t("Reply to {name}: {text}", { name: reply.author, text: reply.preview });
    return `${glyphs.reply} ${text}`;
  }

  /** The rows it needs, with its border. */
  heightFor(area: Rect, isLow: boolean): number {
    if (!this.#host.session.view.channel) return 0;
    this.#sync();
    const most = isLow ? MAX_ROWS_LOW : Math.min(MAX_ROWS, Math.floor(area.h * 0.4));
    const { rows } = this.#input.layout(area.w - 4);
    const files = Math.min(this.#files.length, isLow ? 1 : MAX_FILE_ROWS);
    return Math.min(rows.length, Math.max(1, most)) + 2 + (this.#banner ? 1 : 0) + files;
  }

  #paintFiles(canvas: Canvas, rect: Rect): void {
    const { attachments } = this.#host.session;
    const { glyphs } = canvas;
    const files = this.#files;
    canvas.hit({ rect, click: (x, y) => this.#showFiles({ x, y }) });
    files.slice(0, rect.h).forEach((file, index) => {
      const row = { ...rect, y: rect.y + index, h: 1 };
      canvas.hover(row, "background");
      const others = files.length - rect.h;
      const more =
        others > 0 && index === rect.h - 1 ? `  ${t("and {n} more", { n: others })}` : "";
      const icon = attachments.isSpoiler(file) ? glyphs.hidden : glyphs.file;
      const note = `  ${humanSize(file.size)}${more}`;
      const name = truncate(file.name, Math.max(1, rect.w - 6 - width(note)));
      let x = row.x + canvas.text(row.x, row.y, `${icon} `, "accent");
      x += canvas.text(x, row.y, name, "text");
      x += canvas.text(x, row.y, note, "muted") + 2;
      const cross = { x, y: row.y, w: 1, h: 1 };
      const isOver = canvas.isOver(cross);
      canvas.text(x, row.y, glyphs.remove, isOver ? "error" : "muted", { bold: isOver });
      canvas.hit({ rect: cross, click: () => attachments.remove(file) });
    });
  }

  paint(canvas: Canvas, rect: Rect, focused: boolean): void {
    const { session } = this.#host;
    const { channel } = session.view;
    if (!channel) return;
    canvas.hit({ rect, click: this.#focus });
    let { y, h } = rect;
    const banner = this.#banner;
    if (banner) {
      canvas.text(rect.x + 1, y, truncate(banner, rect.w - 2), "accent");
      y++;
      h--;
    }
    const files = Math.min(this.#files.length, MAX_FILE_ROWS, Math.max(0, h - 3));
    if (files > 0) {
      this.#paintFiles(canvas, { x: rect.x + 1, y, w: rect.w - 2, h: files });
      y += files;
      h -= files;
    }
    const box = { x: rect.x, y, w: rect.w, h };
    canvas.box(box, focused, focused ? "accent" : "border");
    const inner = { x: rect.x + 2, y: y + 1, w: rect.w - 4, h: h - 2 };
    if (!this.isUsable) {
      canvas.text(inner.x, inner.y, truncate(this.#reasonFor(channel), inner.w), "muted");
      return;
    }
    const hint = truncate(t("Message {target}", { target: channelLabel(channel) }), inner.w);
    this.#input.paint(canvas, inner, focused, hint, () => {
      this.#save();
      this.#focus();
    });
    if (focused) this.#paintList(canvas, rect);
    const length = messageLength(encode(session.drafts.current(channel.id)));
    let right = rect.x + rect.w - 2;
    if (length >= COUNT_FROM) {
      const text = ` ${length}/${MAX_MESSAGE} `;
      const color = length > MAX_MESSAGE ? "error" : "muted";
      right = canvas.textRight(right, y + h - 1, text, color, { bold: true });
    }
    if (channel.slowmode > 0) this.#paintSlowmode(canvas, right, y + h - 1, channel);
  }

  /** Why the user cannot write. */
  #reasonFor({ refusal, refusedUntil }: ChannelItem): string {
    const { settings, session } = this.#host;
    if (refusal === "locked") return t("This thread is locked.");
    if (refusal !== "timedOut" || refusedUntil === null) {
      return t("You don't have permission to write here.");
    }
    const now = Date.now();
    if (refusedUntil > now) this.#host.wake(Math.min(refusedUntil - now + 1, MAX_WAKE_MS));
    // Not while painting: it changes what is painted.
    else queueMicrotask(() => session.recheck());
    const time = clockTime(refusedUntil, settings.appearance.time_format);
    const until = sameDay(refusedUntil, now) ? time : `${dayLabel(refusedUntil, now)} ${time}`;
    return t("Timed out until {time}. You can still read.", { time: until });
  }

  /** How long to wait between two messages, or until the next one. */
  #paintSlowmode(canvas: Canvas, right: number, y: number, channel: ChannelItem): void {
    const left = (channel.nextMessageAt ?? 0) - Date.now();
    if (left > 0) this.#host.wake(left % 1000 || 1000);
    const text =
      left > 0
        ? t("slow mode, again in {time}", { time: duration(Math.ceil(left / 1000)) })
        : t("slow mode {time}", { time: duration(channel.slowmode) });
    canvas.textRight(right, y, ` ${text} `, left > 0 ? "mention" : "muted");
  }
}
