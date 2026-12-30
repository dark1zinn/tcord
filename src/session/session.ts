/** The app's behaviour without a screen: what is open, what is typed, and what happens to it. */
import { t } from "../core/i18n.ts";
import type { Change } from "../engine/generated/Change.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../engine/generated/ChatMessage.ts";
import type { Emoji } from "../engine/generated/Emoji.ts";
import type { EmojiGroup } from "../engine/generated/EmojiGroup.ts";
import { EngineError, type EnginePort } from "../engine/port.ts";
import { type Alert, Alerts } from "./alerts.ts";
import { Attachments } from "./attachments.ts";
import { Completer } from "./completer.ts";
import { Connection } from "./connection.ts";
import { Drafts, type TextStore } from "./drafts.ts";
import { describeError, type Notify } from "./errors.ts";
import { decode, encode } from "./marks.ts";
import { Memory, sameEmoji } from "./memory.ts";
import { inOrder, Places } from "./places.ts";
import { View } from "./view.ts";

export interface SessionOptions {
  engine: EnginePort;
  drafts: TextStore;
  /** The folder for pasted pictures and texts. */
  files: string;
  /** The channel to open again next time. */
  state: TextStore;
  saveDrafts: boolean;
  remember: boolean;
  notify: Notify;
  /** The user should hear about these right away. */
  alert(alerts: Alert[]): void;
  /** The screen has to be drawn again. */
  changed(): void;
  /** Something failed that the user cannot do anything about. */
  log(event: string, error: unknown): void;
}

/** A request for messages of a channel that is running or failed. */
export interface Load {
  older: boolean;
  since: number;
  /** Null while it runs. */
  failed: string | null;
}

/** Why a text cannot be sent as it is. All but the first two can be sent after asking. */
export type Obstacle = "empty" | "tooLong" | "command" | "everyone";

export const MAX_MESSAGE = 2000;
const READ_AFTER_MS = 1000;
/** Channels remembered for the next run. */
const RECENT_KEPT = 20;
/** Discord shows somebody as typing for ten seconds. */
const TYPING_EVERY_MS = 8000;

export const messageLength = (text: string): number => [...text].length;

export class Session {
  readonly #options: SessionOptions;
  readonly #engine: EnginePort;
  readonly #unsubscribe: () => void;
  readonly connection: Connection;
  readonly view: View;
  readonly drafts: Drafts;
  readonly completer: Completer;
  readonly attachments: Attachments;
  readonly #memory: Memory;
  readonly #places = new Places();
  readonly #alerts: Alerts;
  /** The window has the keyboard, as far as the terminal says. */
  present = true;
  readonly #loads = new Map<string, Load>();
  /** The request for mentions that is running or failed. */
  mentionsLoad: Readonly<Load> | null = null;
  readonly #typingSent = new Map<string, number>();
  /** The channel from the last run was looked for. */
  #reopened = false;
  #reading = false;
  #readTimer: Timer | undefined;
  /**
   * The last message that was read when the channel was opened. A line below it says what is new,
   * and stays there until the channel is left.
   */
  newSince: string | null = null;
  /** Everything after the line was read, so the next news get a new line. */
  #caughtUp = true;
  /** The user marked the open channel as unread, so seeing it does not change that. */
  #keepsUnread = false;

  constructor(options: SessionOptions) {
    const { engine, notify, changed } = options;
    this.#options = options;
    this.#engine = engine;
    this.view = new View(engine);
    this.connection = new Connection(engine, options.remember, notify, changed);
    this.drafts = new Drafts(options.drafts, options.saveDrafts, (error) => {
      options.log("drafts", error);
    });
    this.#memory = new Memory(options.state, (error) => options.log("state", error));
    this.completer = new Completer({
      engine,
      view: this.view,
      drafts: this.drafts,
      recentEmoji: () => this.recentEmoji,
      used: (emoji) => this.#memory.used(emoji),
      changed,
    });
    this.attachments = new Attachments({
      engine,
      view: this.view,
      drafts: this.drafts,
      folder: options.files,
      notify,
      changed,
    });
    this.#alerts = new Alerts((alerts) => {
      const unseen = alerts.filter(({ channel }) => !this.#isWatched(channel.id));
      if (unseen.length > 0) options.alert(unseen);
    });
    this.#unsubscribe = engine.subscribe((changes) => {
      for (const change of changes) this.#apply(change);
      changed();
    });
  }

  start(): Promise<void> {
    return this.connection.start();
  }

  /** Save what is unsaved and end the connection. */
  async close(): Promise<void> {
    clearTimeout(this.#readTimer);
    this.completer.forget();
    this.#alerts.clear();
    this.#unsubscribe();
    this.#engine.close();
    await Promise.all([this.drafts.flush(), this.attachments.close()]);
  }

  #apply(change: Change): void {
    this.view.apply(change);
    switch (change.type) {
      case "reset":
        this.#startOver();
        break;
      case "auth":
        this.connection.update(change.snapshot);
        break;
      case "connection":
        this.connection.setStatus(change.status, change.retryIn, Date.now());
        break;
      case "sessionEnded":
        this.view.clear();
        this.#places.clear();
        this.#loads.clear();
        this.#alerts.clear();
        this.mentionsLoad = null;
        this.#reopened = false;
        break;
      case "unread":
        this.#watchNews();
        break;
      case "alert":
        this.#alerts.add(change);
        break;
      case "channels":
      case "guilds":
        if (this.#places.current !== undefined && !this.view.channel) this.#lost();
        break;
      default:
        break;
    }
    this.#watchReading();
  }

  /** The engine has a fresh copy of everything. */
  #startOver(): void {
    this.completer.forget();
    this.connection.update(this.#engine.auth());
    const me = this.#engine.me();
    if (!me) return;
    void this.drafts.load(me.id).then(() => {
      this.#options.changed();
      this.attachments.clean().catch(this.#log("clean files"));
    });
    if (!this.#reopened) void this.#recall(me.id);
    const open = this.view.channel;
    if (open) {
      this.#engine.open(open.id);
      void this.load(open.id);
    } else if (this.#places.current !== undefined) this.#lost();
  }

  /** The open channel was deleted or cannot be seen any more. */
  #lost(): void {
    const next = this.#places.step(-1, (id) => this.find(id) !== null);
    if (next === null) this.#places.clear();
    this.#show(next === null ? null : this.find(next));
    this.#options.notify(t("The channel you were in is no longer available."), "warning");
  }

  /** Continue where the last run ended. */
  async #recall(userId: string): Promise<void> {
    this.#reopened = true;
    await this.#memory.load(userId);
    const { channelId, recent } = this.#memory;
    this.#places.restore(recent);
    if (channelId !== null && !this.view.channel) this.open(channelId);
  }

  // ----- channels ----------------------------------------------------------------------------

  /** A channel whose messages can be shown. */
  find(channelId: string): ChannelItem | null {
    const item = this.#engine.channel(channelId);
    return item?.readable && item.accessible ? item : null;
  }

  /** Returns whether there is such a channel. */
  open(channelId: string): boolean {
    const item = this.find(channelId);
    if (!item) return false;
    if (item.id === this.view.channel?.id) return true;
    this.#places.visit(channelId);
    this.#show(item);
    this.#memory.opened(channelId, this.recent.slice(0, RECENT_KEPT));
    return true;
  }

  #show(item: ChannelItem | null): void {
    void this.drafts.flush();
    this.view.show(item);
    this.newSince = item?.unread ? item.lastReadId : null;
    this.#caughtUp = !item?.unread;
    this.#keepsUnread = false;
    this.#engine.open(item?.id ?? null);
    if (item && !this.view.history.loaded) void this.load(item.id);
    this.#watchReading();
    this.#options.changed();
  }

  /** Ids of the channels that were open before, the last one first. */
  get recent(): string[] {
    return this.#places.recent;
  }

  /** Go back (-1) or forward (1) to a channel that was open before. */
  step(direction: -1 | 1): boolean {
    const channelId = this.#places.step(direction, (id) => this.find(id) !== null);
    if (channelId === null) return false;
    this.#show(this.find(channelId));
    return true;
  }

  /** Open the next (1) or previous (-1) unread channel of any server. */
  openUnread(direction: -1 | 1): boolean {
    const open = this.view.channel;
    const waiting = inOrder(this.view.unread, open?.guildId ?? null);
    const at = waiting.findIndex(({ id }) => id === open?.id);
    const others = [...waiting.slice(at + 1), ...waiting.slice(0, Math.max(at, 0))];
    const next = others.at(direction === 1 ? 0 : -1);
    return next !== undefined && this.open(next.id);
  }

  // ----- history -----------------------------------------------------------------------------

  loading(channelId: string): Readonly<Load> | null {
    return this.#loads.get(channelId) ?? null;
  }

  /** Fetch the newest messages, or with `older` the ones before those on screen. */
  async load(channelId: string, older = false): Promise<void> {
    const running = this.#loads.get(channelId);
    if (running && running.failed === null && running.older === older) return;
    const load: Load = { older, since: Date.now(), failed: null };
    this.#loads.set(channelId, load);
    this.#options.changed();
    const isCurrent = (): boolean => this.#loads.get(channelId) === load;
    try {
      await this.#engine.loadHistory(channelId, older);
      // The change that says so may come later; without this the channel would look empty.
      if (channelId === this.view.channel?.id) this.view.readHistory();
      if (isCurrent()) this.#loads.delete(channelId);
    } catch (error) {
      if (!isCurrent()) return;
      const failed = describeError(error);
      if (failed === null) this.#loads.delete(channelId);
      else this.#loads.set(channelId, { ...load, failed });
    }
    this.#options.changed();
  }

  /** Fetch the newest mentions, or with `older` the ones before those. */
  async loadMentions(older = false): Promise<void> {
    if (this.mentionsLoad && this.mentionsLoad.failed === null) return;
    const load: Load = { older, since: Date.now(), failed: null };
    this.mentionsLoad = load;
    let failed: string | null = null;
    try {
      await this.#engine.loadMentions(older);
    } catch (error) {
      failed = describeError(error);
    }
    if (this.mentionsLoad !== load) return;
    // The change that says so may come later; without this it would be loaded again.
    this.view.apply({ type: "mentions" });
    this.mentionsLoad = failed === null ? null : { ...load, failed };
    this.#options.changed();
  }

  /** Fetch older messages if there are any and nothing failed or is running. */
  loadOlder(): void {
    const { channel, history } = this.view;
    if (!channel || !history.loaded || !history.hasMoreBefore) return;
    if (!this.#loads.has(channel.id)) void this.load(channel.id, true);
  }

  async loadThreads(channelId: string, archived: boolean, offset: number): Promise<number | null> {
    try {
      const page = await this.#engine.loadThreads(channelId, archived, offset);
      return page.hasMore ? page.nextOffset : null;
    } catch (error) {
      this.#tell(error);
      return null;
    }
  }

  // ----- reading -----------------------------------------------------------------------------

  /** The user sees what arrives there. */
  #isWatched(channelId: string): boolean {
    return this.present && this.view.channel?.id === channelId;
  }

  /** The user can see the newest message: the window has the keyboard and nothing covers it. */
  set reading(reading: boolean) {
    if (reading === this.#reading) return;
    this.#reading = reading;
    this.#watchReading();
  }

  get #newest(): string | null {
    return this.view.history.messages.findLast(({ state }) => state === "sent")?.id ?? null;
  }

  /** A channel counts as read when its newest message was visible for a moment. */
  #watchReading(): void {
    const { channel, history, stale } = this.view;
    const waiting = channel !== null && (channel.unread || channel.mentions > 0);
    if (!this.#reading || !waiting || !history.loaded || stale || this.#keepsUnread) {
      clearTimeout(this.#readTimer);
      this.#readTimer = undefined;
      return;
    }
    this.#readTimer ??= setTimeout(() => {
      this.#readTimer = undefined;
      this.markRead();
    }, READ_AFTER_MS);
  }

  /** News for the open channel while the user looks elsewhere get a line of their own. */
  #watchNews(): void {
    const { channel } = this.view;
    if (!channel?.unread || !this.#caughtUp || this.#reading) return;
    this.newSince = channel.lastReadId;
    this.#caughtUp = false;
  }

  markRead(): void {
    const { channel } = this.view;
    const newest = this.#newest ?? channel?.lastMessageId;
    if (!channel || !newest) return;
    this.#caughtUp = true;
    this.#keepsUnread = false;
    this.#engine.markRead(channel.id, newest).catch(this.#log("mark read"));
  }

  /** Everything in these channels was seen. */
  markAllRead(channelIds: string[]): void {
    if (this.view.channel && channelIds.includes(this.view.channel.id)) {
      this.#caughtUp = true;
      this.#keepsUnread = false;
    }
    this.#engine.markAllRead(channelIds).catch((error: unknown) => this.#tell(error));
  }

  /** The user wants to come back to this message of the open channel and what follows. */
  markUnread(message: ChatMessage): void {
    this.newSince = String(BigInt(message.id) - 1n);
    this.#caughtUp = false;
    this.#keepsUnread = true;
    this.#engine
      .markUnread(message.channelId, message.id)
      .catch((error: unknown) => this.#tell(error));
  }

  /**
   * Mute a server or channel for some seconds, or with `Infinity` until the user ends it. Null ends
   * it. Returns whether that worked.
   */
  async mute(kind: "server" | "channel", id: string, seconds: number | null): Promise<boolean> {
    try {
      if (kind === "server") await this.#engine.muteGuild(id, seconds);
      else await this.#engine.muteChannel(id, seconds);
      return true;
    } catch (error) {
      this.#tell(error);
      return false;
    }
  }

  // ----- writing -----------------------------------------------------------------------------

  /** For failures the user need not know about. */
  #log(event: string): (error: unknown) => void {
    return (error) => {
      const ended = error instanceof EngineError && error.code === "cancelled";
      if (!ended) this.#options.log(event, error);
    };
  }

  #tell(error: unknown): void {
    const text = describeError(error);
    if (text !== null) this.#options.notify(text, "error");
  }

  /** The text box changed. */
  type(text: string, cursor: number): void {
    const { channel } = this.view;
    if (!channel) return;
    const before = this.drafts.current(channel.id).text;
    this.drafts.type(channel.id, text, cursor);
    if (text === before || !text.trim() || this.drafts.edit(channel.id)) return;
    const now = Date.now();
    if (now - (this.#typingSent.get(channel.id) ?? 0) < TYPING_EVERY_MS) return;
    this.#typingSent.set(channel.id, now);
    this.#engine.typing(channel.id).catch(this.#log("typing"));
  }

  /** What stands in the way of sending the text in the box. */
  obstacle(): Obstacle | null {
    const { channel } = this.view;
    if (!channel) return "empty";
    const text = encode(this.drafts.current(channel.id));
    const files = this.drafts.edit(channel.id) ? [] : this.drafts.draft(channel.id).files;
    if (!text.trim() && files.length === 0) return "empty";
    if (messageLength(text) > MAX_MESSAGE) return "tooLong";
    if (this.drafts.edit(channel.id)) return null;
    if (/^\/[\w-]+(\s|$)/.test(text)) return "command";
    return /@(everyone|here)\b/.test(text) ? "everyone" : null;
  }

  /** Send the draft, or save the edit. Whatever Discord does not take is not lost. */
  submit(): void {
    const { channel } = this.view;
    if (!channel) return;
    if (this.drafts.edit(channel.id)) void this.#saveEdit(channel.id);
    else void this.#send(channel.id);
  }

  async #send(channelId: string): Promise<void> {
    const draft = this.drafts.draft(channelId);
    const text = draft.text.trim() ? encode(draft) : "";
    const files = draft.files.map(({ path, name, temporary }) => ({ path, name, temporary }));
    this.drafts.sent(channelId);
    this.#typingSent.delete(channelId);
    try {
      await this.#engine.send(channelId, text, draft.reply?.messageId, files);
    } catch (error) {
      // Usually the message stays in the history, marked as failed. If it never got there, for
      // example because the message replied to is gone, the text goes back into the box.
      const kept = this.#engine
        .history(channelId)
        .messages.some(({ state, content }) => state !== "sent" && content === text);
      if (!kept) {
        const gone = error instanceof EngineError && error.code === "notFound";
        this.drafts.restore(channelId, gone ? { ...draft, reply: null } : draft);
      }
      this.#tell(error);
      this.#options.changed();
    }
  }

  async #saveEdit(channelId: string): Promise<void> {
    const edit = this.drafts.edit(channelId);
    if (!edit) return;
    this.drafts.endEdit(channelId);
    const text = encode(edit);
    if (text === edit.original) return;
    try {
      await this.#engine.edit(channelId, edit.messageId, text);
    } catch (error) {
      if (this.drafts.edit(channelId)) {
        // Another edit began: keep this text as part of the draft.
        this.drafts.restore(channelId, { ...edit, reply: null, files: [] });
      } else this.drafts.startEdit(channelId, edit.messageId, edit.original, edit);
      this.#tell(error);
      this.#options.changed();
    }
  }

  /** Put a message into the text box to change it. */
  edit({ channelId, id, content, names }: ChatMessage): void {
    this.drafts.startEdit(channelId, id, content, decode(content, names));
  }

  isMine(message: ChatMessage): boolean {
    return message.author.id === this.connection.auth.user?.id;
  }

  /** Take back the reply or the edit. Returns whether there was one. */
  cancel(): boolean {
    const { channel } = this.view;
    if (!channel) return false;
    if (this.drafts.edit(channel.id)) this.drafts.endEdit(channel.id);
    else if (this.drafts.draft(channel.id).reply) this.drafts.reply(channel.id, null);
    else return false;
    return true;
  }

  /** The emoji used last. */
  get recentEmoji(): readonly Emoji[] {
    return this.#memory.emoji;
  }

  /** React to a message, or take that back. */
  react(message: ChatMessage, emoji: Emoji): void {
    const known = message.reactions.find((other) => sameEmoji(other.emoji, emoji));
    const added = !known?.me;
    if (added) this.#memory.used(emoji);
    this.#engine
      .react(message.channelId, message.id, emoji, added)
      .catch((error: unknown) => this.#tell(error));
  }

  /** The servers' emoji the user may use in the open channel. */
  emojis(): EmojiGroup[] {
    const { channel } = this.view;
    return channel ? this.#engine.emojis(channel.id) : [];
  }

  retry(message: ChatMessage): void {
    this.#engine.retry(message.id).catch((error: unknown) => this.#tell(error));
  }

  /** Delete a message, or drop one that was not sent. An upload that runs stops first. */
  remove(message: ChatMessage): void {
    if (this.drafts.edit(message.channelId)?.messageId === message.id) {
      this.drafts.endEdit(message.channelId);
    }
    if (message.state !== "sent") this.#engine.discard(message.id);
    else {
      this.#engine
        .delete(message.channelId, message.id)
        .catch((error: unknown) => this.#tell(error));
    }
  }

  async logout(): Promise<void> {
    await Promise.all([this.drafts.clear(), this.#memory.clear(), this.attachments.clear()]).catch(
      this.#log("logout"),
    );
    await this.connection.logout();
  }
}
