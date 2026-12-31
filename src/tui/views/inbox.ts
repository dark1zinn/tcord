/** Everything that waits for the user in one place: mentions, unread channels and threads. */
import { t, tn } from "../../core/i18n.ts";
import { truncate, width } from "../../core/text.ts";
import type { ChannelItem } from "../../engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../../engine/generated/ChatMessage.ts";
import { quoteOf } from "../../render/message.ts";
import { clockTime, dayLabel, sameDay, timeOf } from "../../render/time.ts";
import { hasNews, inOrder, isNewer } from "../../session/places.ts";
import { markRead, muteChannel } from "../attention.ts";
import type { Canvas, Rect } from "../canvas.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { channelLabel, isThread, paintBadge, paintMarker, paintTitle, scrollTo } from "../parts.ts";

const TABS = ["mentions", "unread", "threads"] as const;
type Tab = (typeof TABS)[number];

/** A channel with news, or one message in it. */
type Entry =
  | { id: string; channelId: string; message: ChatMessage }
  | { id: string; channelId: string; item: ChannelItem };

/** Where the inbox sends the user. */
export interface Destination {
  open(item: ChannelItem): void;
  /** Open a channel at a message, and with `reply` start an answer. */
  goTo(channelId: string, messageId: string, reply: boolean): void;
}

export class Inbox implements Layer {
  readonly #host: Host;
  readonly #destination: Destination;
  #tab: Tab = "mentions";
  /** The marked entry, and where it was in case it disappears. */
  #cursor: string | null = null;
  #cursorAt = 0;
  #top = 0;
  /** Entries on one screen. */
  #page = 1;

  constructor(host: Host, destination: Destination) {
    this.#host = host;
    this.#destination = destination;
    // Start where something is.
    this.#tab = TABS.find((tab) => this.#news(tab).length > 0) ?? "mentions";
  }

  /** Channels with news that belong to a tab, the most urgent first. */
  #news(tab: Tab): ChannelItem[] {
    const { view, main } = this.#host.session;
    const { unread } = view;
    const { channel } = main;
    const tabOf = (item: ChannelItem): Tab => {
      if (item.guildId === null) return "mentions";
      return isThread(item.kind) ? "threads" : "unread";
    };
    return inOrder(unread, channel?.guildId ?? null).filter((item) => tabOf(item) === tab);
  }

  get #entries(): Entry[] {
    const news = this.#news(this.#tab).map((item) => ({ id: item.id, channelId: item.id, item }));
    if (this.#tab !== "mentions") return news;
    const { messages } = this.#host.session.view.mentions;
    const mentions = messages
      .toReversed()
      .map((message) => ({ id: message.id, channelId: message.channelId, message }));
    return [...news, ...mentions];
  }

  #at(entries: readonly Entry[]): number {
    const at = entries.findIndex(({ id }) => id === this.#cursor);
    return at >= 0 ? at : Math.max(0, Math.min(this.#cursorAt, entries.length - 1));
  }

  get #marked(): Entry | undefined {
    const entries = this.#entries;
    return entries[this.#at(entries)];
  }

  // ----- keys --------------------------------------------------------------------------------

  key(key: Key): void {
    const { session } = this.#host;
    const marked = this.#marked;
    const item = marked && session.find(marked.channelId);
    switch (this.#host.keys.read(key, "messages")) {
      case "cursor.down":
        return this.#move(1);
      case "cursor.up":
        return this.#move(-1);
      case "cursor.top":
        return this.#move(-Infinity);
      case "cursor.bottom":
        return this.#move(Infinity);
      case "half.down":
      case "page.down":
        return this.#move(this.#page);
      case "half.up":
      case "page.up":
        return this.#move(-this.#page);
      case "cursor.right":
      case "focus.next":
        return this.#turn(1);
      case "cursor.left":
      case "focus.prev":
        return this.#turn(-1);
      case "item.open":
        return this.#open(marked, false);
      case "message.reply":
        return this.#open(marked, true);
      case "channel.mark_read":
        if (item) markRead(this.#host, [item]);
        return;
      case "guild.mark_read":
        return this.#markTab();
      case "channel.mute":
        if (item) muteChannel(this.#host, item);
        return;
      case "message.retry":
        if (session.listLoad("mentions")?.failed) void session.loadList("mentions");
        return;
      case "item.back":
      case "app.inbox":
        return this.#host.remove(this);
      default:
        return;
    }
  }

  #move(by: number): void {
    const entries = this.#entries;
    const at = Math.max(0, Math.min(entries.length - 1, this.#at(entries) + by));
    this.#cursor = entries[at]?.id ?? null;
  }

  #show(tab: Tab): void {
    this.#tab = tab;
    this.#cursor = null;
    this.#cursorAt = 0;
    this.#top = 0;
  }

  #turn(direction: -1 | 1): void {
    const next = TABS.at((TABS.indexOf(this.#tab) + direction) % TABS.length);
    if (next) this.#show(next);
  }

  #open(entry: Entry | undefined, reply: boolean): void {
    if (!entry) return;
    this.#host.remove(this);
    if ("item" in entry) this.#destination.open(entry.item);
    else this.#destination.goTo(entry.channelId, entry.message.id, reply);
  }

  /** All channels that the tab is about. */
  #markTab(): void {
    const { session } = this.#host;
    const channelIds = new Set(this.#entries.map(({ channelId }) => channelId));
    const items = [...channelIds].map((id) => session.find(id)).filter((item) => item !== null);
    markRead(this.#host, items);
  }

  hints(): Hint[] {
    const { keymap } = this.#host.keys;
    const isMessage = this.#tab === "mentions";
    return [
      { keys: "Enter", text: t("open") },
      { keys: "Tab", text: t("next tab") },
      { keys: keymap.hint("channel.mark_read", "messages"), text: t("mark as read") },
      { keys: keymap.hint("guild.mark_read", "messages"), text: t("mark all as read") },
      ...(isMessage ? [{ keys: keymap.hint("message.reply", "messages"), text: t("reply") }] : []),
      { keys: "Esc", text: t("close") },
    ];
  }

  // ----- painting ----------------------------------------------------------------------------

  paint(canvas: Canvas): void {
    const { area } = canvas;
    const { session } = this.#host;
    canvas.hit({ rect: area, click: () => {}, wheel: (direction) => this.#move(direction) });
    canvas.fill(area, "surface");
    paintTitle(canvas, area, t("Inbox"), true);
    this.#paintTabs(canvas, { ...area, y: area.y + 1, h: 1 });
    canvas.rule(area.x, area.y + 2, area.w, canvas.glyphs.line, "border");
    const list = { ...area, y: area.y + 3, h: area.h - 3 };
    const { mentions } = session.view;
    const isMentions = this.#tab === "mentions";
    // Also after the engine started over.
    if (isMentions && !mentions.loaded && !session.listLoad("mentions")) {
      queueMicrotask(() => void session.loadList("mentions"));
    }
    const entries = this.#entries;
    if (entries.length === 0) return this.#paintNothing(canvas, list);
    const size = isMentions ? 3 : 1;
    this.#page = Math.max(1, Math.floor(list.h / size));
    const at = this.#at(entries);
    this.#cursorAt = at;
    this.#cursor = entries[at]?.id ?? null;
    this.#top = scrollTo(this.#top, at, entries.length, this.#page);
    const isNearEnd = this.#top + 2 * this.#page > entries.length;
    if (isMentions && mentions.hasMoreBefore && isNearEnd && !session.listLoad("mentions")) {
      queueMicrotask(() => void session.loadList("mentions", "older"));
    }
    canvas.clip(list, () => {
      entries.slice(this.#top, this.#top + this.#page).forEach((entry, index) => {
        const rect = { ...list, y: list.y + index * size, h: Math.min(size, 2) };
        if (this.#top + index === at) paintMarker(canvas, rect, true);
        else canvas.hover(rect);
        this.#paintEntry(canvas, rect, entry);
        canvas.hit({ rect, click: () => this.#open(entry, false) });
      });
    });
  }

  #paintTabs(canvas: Canvas, line: Rect): void {
    const { unread } = this.#host.session.view;
    const mentions = unread.reduce((sum, item) => sum + item.mentions, 0);
    const tabs: Record<Tab, string> = {
      mentions: `${t("Mentions")} ${mentions || ""}`,
      unread: `${t("Unread")} ${this.#news("unread").length || ""}`,
      threads: `${t("Threads")} ${this.#news("threads").length || ""}`,
    };
    let x = line.x + 2;
    for (const tab of TABS) {
      const isOpen = tab === this.#tab;
      const name = tabs[tab].trim();
      const text = isOpen ? `[ ${name} ]` : `  ${name}  `;
      const w = canvas.text(x, line.y, text, isOpen ? "accent" : "muted", { bold: isOpen });
      canvas.hit({ rect: { x, y: line.y, w, h: 1 }, click: () => this.#show(tab) });
      x += w + 1;
    }
  }

  #paintNothing(canvas: Canvas, list: Rect): void {
    const { session } = this.#host;
    const { view } = session;
    const isMentions = this.#tab === "mentions";
    const [x, y] = [list.x + 3, list.y + 1];
    if (isMentions && session.listLoad("mentions")?.failed) return this.#paintFailure(canvas, x, y);
    const isLoading = isMentions && !view.mentions.loaded;
    const nothing: Record<Tab, string> = {
      mentions: t("Nobody mentioned you in the last 7 days."),
      unread: t("All channels are read."),
      threads: t("All threads you follow are read."),
    };
    canvas.text(x, y, isLoading ? t("Loading…") : nothing[this.#tab], "muted");
  }

  #paintFailure(canvas: Canvas, x: number, y: number): void {
    const reason = this.#host.session.listLoad("mentions")?.failed ?? "";
    const key = this.#host.keys.keymap.hint("message.retry", "messages");
    const text = t("Could not load messages: {reason} {key} tries again.", { reason, key });
    canvas.text(x, y, `${canvas.glyphs.warning} ${text}`, "error");
  }

  #paintEntry(canvas: Canvas, rect: Rect, entry: Entry): void {
    const { session, glyphs, settings } = this.#host;
    const isMessage = "message" in entry;
    const item = isMessage ? session.find(entry.channelId) : entry.item;
    const guild = session.view.guilds.find(({ id }) => id === item?.guildId);
    const label = item ? channelLabel(item) : t("no longer available");
    const isUnread = isMessage
      ? item !== null && isNewer(entry.message.id, item.lastReadId ?? "0")
      : hasNews(entry.item);
    const { x, y, w } = rect;
    if (isMessage && isUnread) canvas.text(x + 1, y, "@", "mention", { bold: true });
    else if (!isMessage) paintBadge(canvas, x + 1, y, entry.item);
    const at = isMessage ? entry.message.timestamp : timeOf(entry.item.lastMessageId);
    const now = Date.now();
    const when = sameDay(at, now)
      ? clockTime(at, settings.appearance.time_format)
      : dayLabel(at, now);
    const right = canvas.textRight(x + w - 2, y, when, "muted") - 2;
    const place = guild?.name ?? t("direct message");
    const name = isMessage ? entry.message.authorName : label;
    const where = isMessage ? `${label} ${glyphs.separator} ${place}` : place;
    const left = x + 5;
    const shown = truncate(name, Math.floor((right - left) / 2));
    canvas.text(left, y, shown, isUnread ? "text" : "muted", { bold: isUnread });
    const column = Math.max(left + width(shown) + 2, left + Math.min(24, Math.floor(w / 3)));
    canvas.text(column, y, truncate(where, right - column), "muted");
    if (rect.h < 2) return;
    const text = isMessage ? this.#quote(entry.message) : newMessages(entry.item);
    canvas.text(left, y + 1, truncate(text, w - 7), isUnread ? "text" : "muted");
  }

  #quote(message: ChatMessage): string {
    const { glyphs, settings } = this.#host;
    const clock = settings.appearance.time_format;
    const options = { glyphs, clock, now: Date.now(), names: message.names };
    return quoteOf(message, options) || t("(no text)");
  }
}

const newMessages = ({ mentions }: ChannelItem): string =>
  mentions > 0 ? tn("{n} new message", "{n} new messages", mentions) : t("new messages");
