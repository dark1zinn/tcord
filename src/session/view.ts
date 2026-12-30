/**
 * A small copy of the engine's data for drawing: read when needed, dropped or patched when a change
 * says so. It never decides anything.
 */
import type { Change } from "../engine/generated/Change.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { GuildItem } from "../engine/generated/GuildItem.ts";
import type { HistoryView } from "../engine/generated/HistoryView.ts";
import type { PinsView } from "../engine/generated/PinsView.ts";
import type { Presence } from "../engine/generated/Presence.ts";
import type { EnginePort } from "../engine/port.ts";

export class View {
  readonly #engine: EnginePort;
  #guilds: GuildItem[] | null = null;
  /** By server id; null holds the direct messages. */
  readonly #lists = new Map<string | null, ChannelItem[]>();
  #unread: ChannelItem[] | null = null;
  #mentions: HistoryView | null = null;
  #pins: { channelId: string; view: PinsView } | null = null;
  readonly #presences = new Map<string, Presence>();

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

  /** The pinned messages of a channel. */
  pins(channelId: string): PinsView {
    if (this.#pins?.channelId !== channelId) {
      this.#pins = { channelId, view: this.#engine.pins(channelId) };
    }
    return this.#pins.view;
  }

  /** Whether somebody is there, and what they do. */
  presence(userId: string): Presence {
    let presence = this.#presences.get(userId);
    if (!presence) this.#presences.set(userId, (presence = this.#engine.presence(userId)));
    return presence;
  }

  clear(): void {
    this.#guilds = null;
    this.#unread = null;
    this.#mentions = null;
    this.#lists.clear();
    this.#presences.clear();
    this.#pins = null;
  }

  apply(change: Change): void {
    switch (change.type) {
      case "reset":
        this.#guilds = null;
        this.#unread = null;
        this.#mentions = null;
        this.#pins = null;
        this.#lists.clear();
        this.#presences.clear();
        break;
      case "guilds":
        this.#guilds = null;
        break;
      case "channels":
        this.#lists.delete(change.guildId);
        this.#guilds = null;
        this.#unread = null;
        break;
      case "unread":
        this.#guilds = null;
        this.#unread = null;
        for (const id of change.channelIds) this.#refreshItem(id);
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
        break;
      default:
        break;
    }
  }

  /** Read one channel again wherever it is listed, instead of its whole server. */
  #refreshItem(channelId: string): void {
    const item = this.#engine.channel(channelId);
    if (!item) return;
    const list = this.#lists.get(item.guildId);
    if (item.guildId === null) this.#lists.delete(null); // the most recent one is on top
    const at = list?.findIndex(({ id }) => id === channelId) ?? -1;
    if (list && at >= 0) list[at] = item;
  }
}
