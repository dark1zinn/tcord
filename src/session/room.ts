/** One conversation on screen: its messages, what was read of them, and what is written there. */
import type { Change } from "../engine/generated/Change.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../engine/generated/ChatMessage.ts";
import type { Emoji } from "../engine/generated/Emoji.ts";
import type { EmojiGroup } from "../engine/generated/EmojiGroup.ts";
import type { HistoryView } from "../engine/generated/HistoryView.ts";
import type { TypingUser } from "../engine/generated/TypingUser.ts";
import type { EnginePort, HistoryPage } from "../engine/port.ts";
import { Attachments, MAX_FILES } from "./attachments.ts";
import { Completer } from "./completer.ts";
import type { Drafts } from "./drafts.ts";
import type { Notify } from "./errors.ts";
import type { Load, Loads } from "./loads.ts";
import { encode } from "./marks.ts";
import type { View } from "./view.ts";

export const MAX_MESSAGE = 2000;
/** How long a message has to be visible to count as read. */
const READ_AFTER_MS = 1000;
/** Discord shows somebody as typing for ten seconds. */
const TYPING_EVERY_MS = 8000;

export const messageLength = (text: string): number => [...text].length;

/** Why a text cannot be sent as it is. The last two can be sent after asking. */
export type Obstacle = "empty" | "tooLong" | "tooManyFiles" | "slowmode" | "command" | "everyone";

const NO_HISTORY: HistoryView = {
  messages: [],
  hasMoreBefore: false,
  hasMoreAfter: false,
  loaded: false,
};

export interface RoomOptions {
  engine: EnginePort;
  view: View;
  drafts: Drafts;
  loads: Loads;
  /** The folder for pasted pictures and texts. */
  files: string;
  recentEmoji(): readonly Emoji[];
  usedEmoji(emoji: Emoji): void;
  /** Send the draft of a channel. */
  send(channelId: string): void;
  /** Save the message that is edited there. */
  saveEdit(channelId: string): void;
  notify: Notify;
  changed(): void;
  /** Something failed that the user should know. */
  tell(error: unknown): void;
  log(event: string): (error: unknown) => void;
}

export class Room {
  readonly #options: RoomOptions;
  readonly completer: Completer;
  readonly attachments: Attachments;
  /** Null while nothing is shown. */
  channel: ChannelItem | null = null;
  history: HistoryView = NO_HISTORY;
  typing: TypingUser[] = [];
  /**
   * The history is from before the engine started over. It stays on screen until the new one is
   * here.
   */
  stale = false;
  /**
   * The last message that was read when the channel was opened. A line below it says what is new,
   * and stays there until the channel is left.
   */
  newSince: string | null = null;
  /** Everything after the line was read, so the next news get a new line. */
  #caughtUp = true;
  /** The user marked the channel as unread, so seeing it does not change that. */
  #keepsUnread = false;
  #reading = false;
  #readTimer: Timer | undefined;
  #typingSentAt = 0;

  constructor(options: RoomOptions) {
    this.#options = options;
    const { engine, view, drafts, files, notify, changed, recentEmoji, usedEmoji } = options;
    const open = (): ChannelItem | null => this.channel;
    this.completer = new Completer({
      engine,
      view,
      open,
      drafts,
      recentEmoji,
      used: usedEmoji,
      changed,
    });
    this.attachments = new Attachments({ engine, open, drafts, folder: files, notify, changed });
  }

  /** Put a channel on screen, or nothing. */
  show(channel: ChannelItem | null): void {
    const { engine } = this.#options;
    this.channel = channel;
    this.stale = false;
    this.history = channel ? engine.history(channel.id) : NO_HISTORY;
    this.typing = channel ? engine.typingUsers(channel.id) : [];
    this.newSince = channel?.unread ? channel.lastReadId : null;
    this.#caughtUp = !channel?.unread;
    this.#keepsUnread = false;
    this.#typingSentAt = 0;
    if (channel && !this.history.loaded) void this.load();
    this.#watchReading();
  }

  /** Tcord ends. */
  stop(): void {
    clearTimeout(this.#readTimer);
    this.completer.forget();
  }

  // ----- changes -----------------------------------------------------------------------------

  apply(change: Change): void {
    const open = this.channel;
    if (open) this.#follow(change, open);
    if (change.type === "unread") this.#watchNews();
    this.#watchReading();
  }

  #follow(change: Change, open: ChannelItem): void {
    switch (change.type) {
      case "reset":
        this.completer.forget();
        this.#refresh();
        this.stale = this.history.messages.length > 0;
        break;
      case "channels":
        this.#refresh();
        break;
      case "unread":
        if (change.channelIds.includes(open.id)) this.#refresh();
        break;
      case "messageUpserted":
        if (change.channelId === open.id) this.#upsert(change.message, change.afterId);
        break;
      case "messageRemoved":
        if (change.channelId === open.id) {
          const messages = this.history.messages.filter(({ id }) => id !== change.messageId);
          this.history = { ...this.history, messages };
        }
        break;
      case "history":
        if (change.channelId === open.id) this.readHistory();
        break;
      case "members":
        // Names and colours are part of the messages.
        if (change.guildId === open.guildId && !this.stale) this.readHistory();
        break;
      case "typing":
        if (change.channelId === open.id) {
          this.typing = this.#options.engine.typingUsers(open.id);
        }
        break;
      default:
        break;
    }
  }

  readHistory(): void {
    if (!this.channel) return;
    const history = this.#options.engine.history(this.channel.id);
    // The engine started over already, and the change that says so is still on its way.
    this.stale = !history.loaded && this.history.loaded;
    if (!this.stale) this.history = history;
  }

  #refresh(): void {
    if (!this.channel) return;
    const item = this.#options.engine.channel(this.channel.id);
    this.channel = item?.accessible ? item : null;
  }

  #upsert(message: ChatMessage, afterId: string | null): void {
    // The page on its way has it too.
    if (this.stale) return;
    const messages = this.history.messages.filter(({ id }) => id !== message.id);
    const before = afterId === null ? -1 : messages.findIndex(({ id }) => id === afterId);
    // Without its neighbour the place is unknown, so read everything again.
    if (afterId !== null && before < 0) return this.readHistory();
    messages.splice(before + 1, 0, message);
    this.history = { ...this.history, messages };
  }

  /** Read again whether the user may write here. */
  recheck(): void {
    this.#refresh();
    this.#options.changed();
  }

  // ----- history -----------------------------------------------------------------------------

  /** The request for messages that is running or failed. */
  get loading(): Readonly<Load> | null {
    return this.channel && this.#options.loads.get(this.channel.id);
  }

  /** Fetch the newest messages, or another part of the channel. */
  async load(page: HistoryPage = "newest"): Promise<void> {
    if (this.channel) await this.#options.loads.run(this.channel.id, page);
  }

  /** Fetch older messages if there are any and nothing failed or is running. */
  loadOlder(): void {
    if (this.history.loaded && this.history.hasMoreBefore && !this.loading) void this.load("older");
  }

  /** The same for newer ones, after a jump into the past. */
  loadNewer(): void {
    if (this.history.loaded && this.history.hasMoreAfter && !this.loading) void this.load("newer");
  }

  /** Leave the past. */
  loadNewest(): void {
    if (this.history.hasMoreAfter) void this.load();
  }

  // ----- reading -----------------------------------------------------------------------------

  /** The user can see the newest message: the window has the keyboard and nothing covers it. */
  set reading(reading: boolean) {
    if (reading === this.#reading) return;
    this.#reading = reading;
    this.#watchReading();
  }

  /** A channel counts as read when its newest message was visible for a moment. */
  #watchReading(): void {
    const { channel, history, stale } = this;
    const waiting = channel !== null && (channel.unread || channel.mentions > 0);
    const isThere = history.loaded && !stale && !history.hasMoreAfter;
    if (!this.#reading || !waiting || !isThere || this.#keepsUnread) {
      clearTimeout(this.#readTimer);
      this.#readTimer = undefined;
      return;
    }
    this.#readTimer ??= setTimeout(() => {
      this.#readTimer = undefined;
      this.#markRead();
    }, READ_AFTER_MS);
  }

  /** News while the user looks elsewhere get a line of their own. */
  #watchNews(): void {
    if (!this.channel?.unread || !this.#caughtUp || this.#reading) return;
    this.newSince = this.channel.lastReadId;
    this.#caughtUp = false;
  }

  #markRead(): void {
    const { channel, history } = this;
    const newest = history.messages.findLast(({ state }) => state === "sent")?.id;
    const last = (history.hasMoreAfter ? null : newest) ?? channel?.lastMessageId;
    if (!channel || !last) return;
    this.caughtUp();
    const { engine, log } = this.#options;
    engine.markRead(channel.id, last).catch(log("mark read"));
  }

  /** Everything here was seen, or the user says so. */
  caughtUp(): void {
    this.#caughtUp = true;
    this.#keepsUnread = false;
  }

  /** The user wants to come back to this message and what follows. */
  markUnread(message: ChatMessage): void {
    this.newSince = String(BigInt(message.id) - 1n);
    this.#caughtUp = false;
    this.#keepsUnread = true;
    const { engine, tell } = this.#options;
    engine.markUnread(message.channelId, message.id).catch(tell);
  }

  // ----- writing -----------------------------------------------------------------------------

  /** The text box changed. */
  type(text: string, cursor: number): void {
    const { channel } = this;
    if (!channel) return;
    const { drafts, engine, log } = this.#options;
    const before = drafts.current(channel.id).text;
    drafts.type(channel.id, text, cursor);
    if (text === before || !text.trim() || drafts.edit(channel.id)) return;
    const now = Date.now();
    if (now - this.#typingSentAt < TYPING_EVERY_MS) return;
    this.#typingSentAt = now;
    engine.typing(channel.id).catch(log("typing"));
  }

  /** What stands in the way of sending the text in the box. */
  obstacle(): Obstacle | null {
    const { channel } = this;
    if (!channel) return "empty";
    const { drafts } = this.#options;
    const text = encode(drafts.current(channel.id));
    const files = drafts.edit(channel.id) ? [] : drafts.draft(channel.id).files;
    if (!text.trim() && files.length === 0) return "empty";
    if (messageLength(text) > MAX_MESSAGE) return "tooLong";
    if (drafts.edit(channel.id)) return null;
    if (files.length > MAX_FILES) return "tooManyFiles";
    if ((channel.nextMessageAt ?? 0) > Date.now()) return "slowmode";
    if (/^\/[\w-]+(\s|$)/.test(text)) return "command";
    return /@(everyone|here)\b/.test(text) ? "everyone" : null;
  }

  /** Send the draft, or save the edit. Whatever Discord does not take is not lost. */
  submit(): void {
    const { channel } = this;
    if (!channel) return;
    const { drafts, send, saveEdit } = this.#options;
    this.loadNewest();
    if (drafts.edit(channel.id)) return saveEdit(channel.id);
    this.#typingSentAt = 0;
    send(channel.id);
  }

  /** Take back the reply or the edit. Returns whether there was one. */
  cancel(): boolean {
    const { channel } = this;
    if (!channel) return false;
    const { drafts } = this.#options;
    if (drafts.edit(channel.id)) drafts.endEdit(channel.id);
    else if (drafts.draft(channel.id).reply) drafts.reply(channel.id, null);
    else return false;
    return true;
  }

  /** The servers' emoji the user may use here. */
  emojis(): EmojiGroup[] {
    return this.channel ? this.#options.engine.emojis(this.channel.id) : [];
  }
}
