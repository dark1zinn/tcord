/**
 * A small copy of the engine's data for drawing: read when needed, dropped or patched when a change
 * says so. It never decides anything.
 */
import type { Change } from "../engine/generated/Change.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../engine/generated/ChatMessage.ts";
import type { GuildItem } from "../engine/generated/GuildItem.ts";
import type { HistoryView } from "../engine/generated/HistoryView.ts";
import type { PinsView } from "../engine/generated/PinsView.ts";
import type { Presence } from "../engine/generated/Presence.ts";
import type { TypingUser } from "../engine/generated/TypingUser.ts";
import type { EnginePort } from "../engine/port.ts";

const NO_HISTORY: HistoryView = {
  messages: [],
  hasMoreBefore: false,
  hasMoreAfter: false,
  loaded: false,
};
const NO_PINS: PinsView = { items: [], hasMore: false, loaded: false };

export class View {
  readonly #engine: EnginePort;
  #guilds: GuildItem[] | null = null;
  /** By server id; null holds the direct messages. */
  readonly #lists = new Map<string | null, ChannelItem[]>();
  #unread: ChannelItem[] | null = null;
  #mentions: HistoryView | null = null;
  #pins: PinsView | null = null;
  readonly #presences = new Map<string, Presence>();
  /** The channel on screen. */
  channel: ChannelItem | null = null;
  history: HistoryView = NO_HISTORY;
  typing: TypingUser[] = [];
  /**
   * The history is from before the engine started over. It stays on screen until the new one is
   * here.
   */
  stale = false;

  constructor(engine: EnginePort) {
    this.#engine = engine;
  }

  get guilds(): readonly GuildItem[] {
    return (this.#guilds ??= this.#engine.guilds());
  }

  /** The channels of a server in display order, or with null the direct messages. */
  channels(guildId: string | null): readonly ChannelItem[] {
    let list = this.#lists.get(guildId);
    if (!list) {
      list =
        guildId === null ? this.#engine.privateChannels() : this.#engine.guildChannels(guildId);
      this.#lists.set(guildId, list);
    }
    return list;
  }

  /** Everything unread in all servers. */
  get unread(): readonly ChannelItem[] {
    return (this.#unread ??= this.#engine.unreadChannels());
  }

  /** What mentioned the user in servers in the last days, oldest first. */
  get mentions(): HistoryView {
    return (this.#mentions ??= this.#engine.mentions());
  }

  /** The pinned messages of the channel on screen. */
  get pins(): PinsView {
    return (this.#pins ??= this.channel ? this.#engine.pins(this.channel.id) : NO_PINS);
  }

  /** Whether somebody is there, and what they do. */
  presence(userId: string): Presence {
    let presence = this.#presences.get(userId);
    if (!presence) this.#presences.set(userId, (presence = this.#engine.presence(userId)));
    return presence;
  }

  /** Put a channel on screen, or nothing. */
  show(channel: ChannelItem | null): void {
    this.channel = channel;
    this.#pins = null;
    this.stale = false;
    this.history = channel ? this.#engine.history(channel.id) : NO_HISTORY;
    this.typing = channel ? this.#engine.typingUsers(channel.id) : [];
  }

  clear(): void {
    this.#guilds = null;
    this.#unread = null;
    this.#mentions = null;
    this.#lists.clear();
    this.#presences.clear();
    this.show(null);
  }

  apply(change: Change): void {
    const open = this.channel;
    switch (change.type) {
      case "reset":
        this.#guilds = null;
        this.#unread = null;
        this.#mentions = null;
        this.#pins = null;
        this.#lists.clear();
        this.#presences.clear();
        this.#refreshChannel();
        this.stale = this.history.messages.length > 0;
        break;
      case "guilds":
        this.#guilds = null;
        break;
      case "channels":
        this.#lists.delete(change.guildId);
        this.#guilds = null;
        this.#unread = null;
        this.#refreshChannel();
        break;
      case "unread":
        this.#guilds = null;
        this.#unread = null;
        for (const id of change.channelIds) this.#refreshItem(id);
        break;
      case "messageUpserted":
        if (change.channelId === open?.id) this.#upsert(change.message, change.afterId);
        break;
      case "messageRemoved":
        if (change.channelId === open?.id) {
          const messages = this.history.messages.filter(({ id }) => id !== change.messageId);
          this.history = { ...this.history, messages };
        }
        break;
      case "history":
        if (change.channelId === open?.id) this.readHistory();
        break;
      case "mentions":
        this.#mentions = null;
        break;
      case "pins":
        this.#pins = null;
        break;
      case "presences":
        this.#presences.clear();
        break;
      case "members":
        // Names and colours are part of the messages.
        this.#mentions = null;
        this.#pins = null;
        if (change.guildId === open?.guildId && !this.stale) this.readHistory();
        break;
      case "typing":
        if (change.channelId === open?.id) this.typing = this.#engine.typingUsers(open.id);
        break;
      case "alert":
      case "found":
      case "connection":
      case "auth":
      case "sessionEnded":
        break;
    }
  }

  readHistory(): void {
    if (!this.channel) return;
    const history = this.#engine.history(this.channel.id);
    // The engine started over already, and the change that says so is still on its way.
    this.stale = !history.loaded && this.history.loaded;
    if (!this.stale) this.history = history;
  }

  #refreshChannel(): void {
    if (!this.channel) return;
    const item = this.#engine.channel(this.channel.id);
    this.channel = item?.accessible ? item : null;
  }

  /** Read one channel again wherever it is listed, instead of its whole server. */
  #refreshItem(channelId: string): void {
    const item = this.#engine.channel(channelId);
    if (!item) return;
    if (this.channel?.id === channelId) this.channel = item;
    const list = this.#lists.get(item.guildId);
    if (item.guildId === null) this.#lists.delete(null); // the most recent one is on top
    const at = list?.findIndex(({ id }) => id === channelId) ?? -1;
    if (list && at >= 0) list[at] = item;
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
}
