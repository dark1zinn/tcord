/** The app's behaviour without a screen: what is open, what is typed, and what happens to it. */
import { t } from "../core/i18n.ts";
import { truncate } from "../core/text.ts";
import type { Change } from "../engine/generated/Change.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../engine/generated/ChatMessage.ts";
import type { Emoji } from "../engine/generated/Emoji.ts";
import { EngineError, type EnginePort } from "../engine/port.ts";
import { type Alert, Alerts } from "./alerts.ts";
import { Connection } from "./connection.ts";
import { type Draft, Drafts, type TextStore } from "./drafts.ts";
import { describeError, type Notify } from "./errors.ts";
import { type Load, Loads } from "./loads.ts";
import { decode, encode } from "./marks.ts";
import { Members } from "./members.ts";
import { Memory, sameEmoji } from "./memory.ts";
import { isOffline, Outbox, type ResendPolicy } from "./outbox.ts";
import { Person } from "./person.ts";
import { inOrder, Places } from "./places.ts";
import { Room } from "./room.ts";
import { Search } from "./search.ts";
import { View } from "./view.ts";

export interface SessionOptions {
  engine: EnginePort;
  drafts: TextStore;
  /** The folder for pasted pictures and texts. */
  files: string;
  /** The channel to open again next time. */
  state: TextStore;
  saveDrafts: boolean;
  /** Keep a copy of messages for searching. */
  keepMessages: boolean;
  /** What happens with messages written while offline. */
  resend(): ResendPolicy;
  remember: boolean;
  notify: Notify;
  /** The user should hear about these right away. */
  alert(alerts: Alert[]): void;
  /** The screen has to be drawn again. */
  changed(): void;
  /** Something failed that the user cannot do anything about. */
  log(event: string, error: unknown): void;
}

/** Lists of messages that are fetched page by page. */
export type List = "mentions" | "pins";

/** When Tcord ends, messages on their way get this long to arrive. */
const LAST_SENDING_MS = 2000;
/** Without an answer of an app for so long, the user is told that Tcord waits. */
const APP_IS_LATE_MS = 800;
/** Channels remembered for the next run. */
const RECENT_KEPT = 20;

export class Session {
  readonly #options: SessionOptions;
  readonly #engine: EnginePort;
  readonly #unsubscribe: () => void;
  readonly connection: Connection;
  readonly view: View;
  readonly drafts: Drafts;
  /** The open channel. */
  readonly main: Room;
  /** A thread beside it. */
  readonly side: Room;
  readonly outbox: Outbox;
  readonly search: Search;
  readonly members: Members;
  /** Messages on their way. */
  readonly #sending = new Set<Promise<void>>();
  /** What Discord did not get, by channel, as known last: the engine forgets it with the session. */
  #unsent: [string, Draft][] = [];
  readonly #memory: Memory;
  readonly #places = new Places();
  readonly #alerts: Alerts;
  /** The window has the keyboard, as far as the terminal says. */
  present = true;
  readonly #loads: Loads;
  /** Requests for lists outside of a channel, running or failed. */
  readonly #lists = new Map<List, Load>();
  /** Messages whose app was asked for something and did not answer yet. */
  readonly #asked = new Set<string>();
  /** The user is logging out. */
  #isLeaving = false;
  /** The channel from the last run was looked for. */
  #reopened = false;

  constructor(options: SessionOptions) {
    const { engine, notify, changed } = options;
    this.#options = options;
    this.#engine = engine;
    this.view = new View(engine);
    this.connection = new Connection(engine, options.remember, notify, changed);
    this.drafts = new Drafts(
      options.drafts,
      options.saveDrafts,
      () => this.#readUnsent(),
      (error) => options.log("drafts", error),
    );
    this.outbox = new Outbox({
      retry: (nonce) => {
        const sending = engine.retry(nonce);
        this.#follow(sending.catch(() => {}));
        return sending;
      },
      policy: options.resend,
      isConnected: () => this.connection.status === "connected",
      notify,
      failed: (error) => this.#tell(error),
      changed: () => {
        this.drafts.touch();
        changed();
      },
    });
    this.#memory = new Memory(options.state, (error) => options.log("state", error));
    this.#loads = new Loads({
      engine,
      arrived: (channelId) => {
        for (const room of this.#rooms) if (room.channel?.id === channelId) room.readHistory();
      },
      changed,
    });
    const room = (): Room =>
      new Room({
        engine,
        view: this.view,
        drafts: this.drafts,
        loads: this.#loads,
        files: options.files,
        recentEmoji: () => this.recentEmoji,
        usedEmoji: (emoji) => this.#memory.used(emoji),
        send: (channelId) => this.#follow(this.#send(channelId)),
        saveEdit: (channelId) => void this.#saveEdit(channelId),
        notify,
        changed,
        tell: (error) => this.#tell(error),
        log: (event) => this.#log(event),
      });
    this.main = room();
    this.side = room();
    this.members = new Members(engine);
    this.search = new Search({
      engine,
      view: this.view,
      main: this.main,
      me: () => this.connection.auth.user?.id ?? null,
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

  get #rooms(): readonly Room[] {
    return [this.main, this.side];
  }

  start(): Promise<void> {
    this.#engine.keepMessages(this.#options.keepMessages);
    return this.connection.start();
  }

  /** The user changed whether there is a copy of messages for searching. */
  keepMessages(keep: boolean): void {
    this.#engine.keepMessages(keep);
  }

  /** Save what is unsaved and end the connection. */
  async close(): Promise<void> {
    for (const room of this.#rooms) room.stop();
    this.search.stop();
    this.#alerts.clear();
    this.outbox.clear();
    if (this.#sending.size > 0) {
      await Promise.race([Promise.all(this.#sending), Bun.sleep(LAST_SENDING_MS)]);
    }
    // What is still not sent comes back as a draft.
    this.drafts.touch();
    const saved = this.drafts.flush();
    this.#unsubscribe();
    this.#engine.close();
    await Promise.all([saved, this.main.attachments.close()]);
  }

  /** Messages that would be lost if Tcord ended now, as drafts. */
  #readUnsent(): [string, Draft][] {
    this.#unsent = this.#engine.unsent().map(({ message, files }) => {
      const { channelId, content, names, referenced, attachments } = message;
      const typed = decode(content, names);
      const reply = referenced && {
        messageId: referenced.id,
        author: referenced.author.globalName ?? referenced.author.username,
        preview: truncate(referenced.content.replaceAll("\n", " "), 200),
      };
      const sized = files.map((file, index) => ({ ...file, size: attachments[index]?.size ?? 0 }));
      return [channelId, { ...typed, cursor: typed.text.length, reply, files: sized }];
    });
    return this.#unsent;
  }

  /** Whether something was written that Discord did not get. */
  get hasUnsent(): boolean {
    return this.#engine.unsent().length > 0;
  }

  #apply(change: Change): void {
    this.view.apply(change);
    for (const room of this.#rooms) room.apply(change);
    switch (change.type) {
      case "reset":
        this.#startOver();
        break;
      case "auth":
        this.connection.update(change.snapshot);
        break;
      case "connection":
        this.connection.setStatus(change.status, change.retryIn, Date.now());
        if (change.status === "connected") this.outbox.connected();
        break;
      case "sessionEnded":
        // Discord ended it, not the user: what was not sent is still theirs.
        if (!this.#isLeaving) {
          for (const [channelId, lost] of this.#unsent.toReversed()) {
            this.drafts.restore(channelId, lost);
          }
        }
        this.#unsent = [];
        this.#isLeaving = false;
        this.outbox.clear();
        this.search.clear();
        this.members.hide();
        this.view.clear();
        for (const room of this.#rooms) room.show(null);
        this.#places.clear();
        this.#loads.clear();
        this.#alerts.clear();
        this.#lists.clear();
        this.#reopened = false;
        break;
      case "found":
        this.search.changed();
        break;
      case "memberList":
        this.members.changed();
        break;
      case "members":
        this.search.refresh();
        this.members.changed();
        break;
      case "presences":
        this.members.changed();
        break;
      case "alert":
        this.#alerts.add(change);
        break;
      case "channels":
      case "guilds":
        if (this.#places.current !== undefined && !this.main.channel) this.#lost();
        break;
      default:
        break;
    }
  }

  /** The engine has a fresh copy of everything. */
  #startOver(): void {
    this.members.changed();
    this.connection.update(this.#engine.auth());
    const me = this.#engine.me();
    if (!me) return;
    this.#isLeaving = false;
    void this.drafts.load(me.id).then(() => {
      this.#options.changed();
      this.main.attachments.clean().catch(this.#log("clean files"));
    });
    if (!this.#reopened) void this.#recall(me.id);
    this.#tellOpen();
    for (const room of this.#rooms) void room.load();
    if (this.main.channel) return;
    if (this.#places.current !== undefined) this.#lost();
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
    if (channelId !== null && !this.main.channel) this.open(channelId);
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
    if (item.id === this.main.channel?.id) return true;
    this.#places.visit(channelId);
    this.#show(item);
    this.#memory.opened(channelId, this.recent.slice(0, RECENT_KEPT));
    return true;
  }

  #show(item: ChannelItem | null): void {
    void this.drafts.flush();
    this.#lists.delete("pins");
    this.main.show(item);
    this.#tellOpen();
    this.#options.changed();
  }

  /** Show a thread beside the open channel. Returns whether there is such a thread. */
  openBeside(channelId: string): boolean {
    const item = this.find(channelId);
    if (!item) return false;
    if (item.id === this.side.channel?.id) return true;
    this.#showBeside(item);
    return true;
  }

  closeBeside(): void {
    if (this.side.channel) this.#showBeside(null);
  }

  #showBeside(item: ChannelItem | null): void {
    void this.drafts.flush();
    this.side.show(item);
    this.#tellOpen();
    this.#options.changed();
  }

  /** The engine keeps the messages of what is on screen. */
  #tellOpen(): void {
    this.#engine.open(this.#rooms.flatMap(({ channel }) => channel?.id ?? []));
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
    const open = this.main.channel;
    const waiting = inOrder(this.view.unread, open?.guildId ?? null);
    const at = waiting.findIndex(({ id }) => id === open?.id);
    const others = [...waiting.slice(at + 1), ...waiting.slice(0, Math.max(at, 0))];
    const next = others.at(direction === 1 ? 0 : -1);
    return next !== undefined && this.open(next.id);
  }

  /** The direct messages with somebody, if there are any. */
  conversationWith(userId: string): ChannelItem | null {
    const isTheirs = ({ kind, recipients }: ChannelItem): boolean =>
      kind === "dm" && recipients[0]?.id === userId;
    return this.view.channels(null).find(isTheirs) ?? null;
  }

  /** Look somebody up, as they are in the server on screen. */
  person(userId: string): Person {
    return new Person(userId, this.main.channel?.guildId ?? null, {
      engine: this.#engine,
      view: this.view,
      me: this.connection.auth.user?.id ?? null,
      changed: this.#options.changed,
    });
  }

  // ----- history -----------------------------------------------------------------------------

  /** The request for a list that is running or failed. */
  listLoad(list: List): Readonly<Load> | null {
    return this.#lists.get(list) ?? null;
  }

  /** Fetch the first page of a list, or the next one. */
  async loadList(list: List, page: "newest" | "older" = "newest"): Promise<void> {
    const { channel } = this.main;
    if (this.#lists.get(list)?.failed === null || (list === "pins" && !channel)) return;
    const load: Load = { page, since: Date.now(), failed: null };
    this.#lists.set(list, load);
    let failed: string | null = null;
    try {
      const isOlder = page === "older";
      if (list === "mentions") await this.#engine.loadMentions(isOlder);
      else await this.#engine.loadPins(channel!.id, isOlder);
    } catch (error) {
      failed = describeError(error);
    }
    if (this.#lists.get(list) !== load) return;
    // The change that says so may come later; without this it would be loaded again.
    this.view.apply(
      list === "mentions" ? { type: list } : { type: list, channelId: channel?.id ?? "" },
    );
    if (failed === null) this.#lists.delete(list);
    else this.#lists.set(list, { ...load, failed });
    this.#options.changed();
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
    return this.present && this.#rooms.some(({ channel }) => channel?.id === channelId);
  }

  /** Everything in these channels was seen. */
  markAllRead(channelIds: string[]): void {
    for (const room of this.#rooms) {
      if (room.channel && channelIds.includes(room.channel.id)) room.caughtUp();
    }
    this.#engine.markAllRead(channelIds).catch((error: unknown) => this.#tell(error));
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

  /** Remember that something is on its way until it is settled, and save what that changes. */
  #follow(sending: Promise<void>): void {
    this.#sending.add(sending);
    void sending.finally(() => {
      this.#sending.delete(sending);
      this.drafts.touch();
    });
  }

  async #send(channelId: string): Promise<void> {
    const draft = this.drafts.draft(channelId);
    const text = draft.text.trim() ? encode(draft) : "";
    const files = draft.files.map(({ path, name, temporary }) => ({ path, name, temporary }));
    this.drafts.sent(channelId);
    try {
      await this.#engine.send(channelId, text, draft.reply?.messageId, files);
    } catch (error) {
      // Usually the message stays in the history, marked as failed. If it never got there, for
      // example because the message replied to is gone, the text goes back into the box.
      const kept = this.#engine
        .unsent()
        .findLast(
          ({ message }) =>
            message.channelId === channelId &&
            message.state === "failed" &&
            message.content === text,
        );
      if (!kept) {
        const gone = error instanceof EngineError && error.code === "notFound";
        this.drafts.restore(channelId, gone ? { ...draft, reply: null } : draft);
      }
      this.#failed(kept?.message ?? null, error);
    }
  }

  /** Say why a message was not sent, or have it sent once there is a connection. */
  #failed(message: ChatMessage | null, error: unknown): void {
    if (message && isOffline(error)) this.outbox.add(message);
    // The message itself says that it waits.
    if (!message || this.outbox.waitsUntil(message.id) === null) this.#tell(error);
    this.#options.changed();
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

  /** The emoji used last. */
  get recentEmoji(): readonly Emoji[] {
    return this.#memory.emoji;
  }

  /** Pin a message, or take it off. */
  pin(message: ChatMessage): void {
    this.#engine
      .pin(message.channelId, message.id, !message.pinned)
      .catch((error: unknown) => this.#tell(error));
  }

  /** Vote in the poll of a message; no answers take the vote back. */
  vote(message: ChatMessage, answers: readonly number[]): void {
    this.#engine
      .vote(message.channelId, message.id, answers)
      .catch((error: unknown) => this.#tell(error));
  }

  /** Use a button of an app, or choose `values` in one of its menus. */
  interact(message: ChatMessage, customId: string, values: readonly string[]): void {
    const { notify } = this.#options;
    if (this.#asked.has(message.id)) {
      return notify(t("Still waiting for the app…"), "info");
    }
    this.#asked.add(message.id);
    const late = setTimeout(() => notify(t("Waiting for the app…"), "info"), APP_IS_LATE_MS);
    this.#engine
      .interact(message.channelId, message.id, customId, values)
      .catch((error: unknown) => this.#tell(error))
      .finally(() => {
        clearTimeout(late);
        this.#asked.delete(message.id);
      });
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

  retry(message: ChatMessage): void {
    const sending = this.#engine.retry(message.id).then(
      () => this.outbox.forget(message.id),
      (error: unknown) => this.#failed(message, error),
    );
    this.#follow(sending);
  }

  /** Delete a message, or drop one that was not sent. An upload that runs stops first. */
  remove(message: ChatMessage): void {
    if (this.drafts.edit(message.channelId)?.messageId === message.id) {
      this.drafts.endEdit(message.channelId);
    }
    if (message.state !== "sent") {
      this.outbox.forget(message.id);
      this.#engine.discard(message.id);
      this.drafts.touch();
    } else {
      this.#engine
        .delete(message.channelId, message.id)
        .catch((error: unknown) => this.#tell(error));
    }
  }

  async logout(): Promise<void> {
    this.#isLeaving = true;
    await Promise.all([
      this.drafts.clear(),
      this.#memory.clear(),
      this.main.attachments.clear(),
    ]).catch(this.#log("logout"));
    await this.connection.logout();
  }
}
