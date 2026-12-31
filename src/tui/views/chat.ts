/** The chat screen: its panes, who has the keyboard, and what the keys do. */
import { setting } from "../../core/config/settings.ts";
import { t } from "../../core/i18n.ts";
import type { ChannelItem } from "../../engine/generated/ChannelItem.ts";
import { markRead, muteChannel, muteServer } from "../attention.ts";
import type { Canvas, Point, Rect } from "../canvas.ts";
import type { ActionId } from "../keymap/actions.ts";
import { isTyped, type Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { type Layout, layoutFor, type Pane } from "../layout.ts";
import { Menu, type MenuItem } from "../menu.ts";
import { Channels } from "../panes/channels.ts";
import type { Panel } from "../panes/panel.ts";
import { MembersPane } from "../panes/members.ts";
import { Pins } from "../panes/pins.ts";
import { ThreadPane } from "../panes/thread.ts";
import { type Place, Servers } from "../panes/servers.ts";
import { badge, channelLabel, isForum, paintTitle } from "../parts.ts";
import { Conversation, type Part } from "./conversation.ts";
import { ProfileView } from "./profile.ts";
import { SearchView } from "./search.ts";
import { Welcome } from "./welcome.ts";

const ORDER: readonly Pane[] = ["servers", "channels", "messages", "composer", "panel"];

export class Chat implements Layer {
  readonly #host: Host;
  readonly #servers: Servers;
  readonly #channels: Channels;
  /** The open channel. */
  readonly #main: Conversation;
  readonly #welcome: Welcome;
  readonly #search: SearchView;
  focus: Pane = "messages";
  /** What stands beside the messages. */
  #panel: Panel | null = null;
  #zoomed = false;
  /** The channel that is on screen, to notice when it changes. */
  #channelId: string | null = null;
  #area: Rect = { x: 0, y: 0, w: 80, h: 23 };
  /** Told once that letters do not write here. */
  #toldToWrite = false;

  constructor(host: Host) {
    this.#host = host;
    this.#servers = new Servers(
      host,
      (place) => this.showServer(place),
      (id, at) => this.#showServerMenu(id, at),
    );
    this.#channels = new Channels(
      host,
      (item) => this.open(item),
      (item, at) => this.#showChannelMenu(item, at),
    );
    this.#main = new Conversation(host, host.session.main, {
      focus: (part) => this.#setFocus(part),
      openThread: (id) => this.#openThread(id),
      showProfile: (userId) => this.showProfile(userId),
    });
    this.#welcome = new Welcome(host);
    this.#search = new SearchView(host, this);
  }

  get #session() {
    return this.#host.session;
  }

  /** Forget the account that logged out. */
  reset(): void {
    this.#channels.reset();
    this.#servers.cursor = null;
    this.#channelId = null;
    this.#panel = null;
    this.focus = "messages";
  }

  /** Whether the newest message of the channel can be seen, if nothing lies over it. */
  get showsNewest(): boolean {
    return this.#layout.main !== null && this.#main.atBottom;
  }

  /** The same for the thread beside it. */
  get showsNewestBeside(): boolean {
    return this.#layout.panel !== null && (this.#panel?.conversation?.atBottom ?? false);
  }

  // ----- panes -------------------------------------------------------------------------------

  get #layout(): Layout {
    return layoutFor(
      this.#area,
      this.focus,
      this.#host.settings.layout,
      this.#zoomed,
      this.#panel !== null,
    );
  }

  /** Give a pane the keyboard; the layout then shows it. */
  #setFocus(pane: Pane): void {
    if (pane === "composer" && !this.#session.main.channel) {
      this.#host.notify(t("Open a channel first."), "info");
      return;
    }
    if (pane !== "channels") this.#channels.filter = null;
    if (pane === "servers" && this.focus !== "servers") this.#servers.cursor = this.#channels.place;
    this.focus = pane;
  }

  #cycle(direction: -1 | 1): void {
    const layout = this.#layout;
    const isThere: Record<Pane, boolean> = {
      servers: layout.servers !== null,
      channels: layout.channels !== null,
      messages: true,
      composer: this.#session.main.channel !== null,
      panel: this.#panel !== null,
    };
    const panes = ORDER.filter((pane) => isThere[pane]);
    const next = panes.at((panes.indexOf(this.focus) + direction) % panes.length);
    if (next) this.#setFocus(next);
  }

  showServer(place: Place): void {
    this.#servers.cursor = place;
    const { channel } = this.#session.main;
    this.#channels.show(place, channel && channel.guildId === place ? channel.id : null);
    this.#setFocus("channels");
  }

  /** Keep up when the session goes to another channel. */
  #keepUp(): void {
    const { main, side } = this.#session;
    const { channel } = main;
    // The thread was deleted, or cannot be seen any more.
    if (this.#panel?.kind === "thread" && !side.channel) this.#closePanel();
    if ((channel?.id ?? null) === this.#channelId) return;
    this.#channelId = channel?.id ?? null;
    if (this.#panel?.kind === "thread") this.#closePanel();
    if (channel) this.#channels.show(channel.guildId, channel.id);
    else {
      this.#panel = null;
      if (this.focus === "composer" || this.focus === "panel") this.focus = "messages";
    }
  }

  // ----- the panel beside the messages -------------------------------------------------------

  #closePanel(): void {
    this.#panel = null;
    this.#session.closeBeside();
    if (this.focus === "panel") this.#setFocus("messages");
  }

  /** Show a panel, give it the keyboard, or close the one that has it. */
  #togglePanel(kind: Panel["kind"], create: () => Panel): void {
    if (this.#panel?.kind === kind && this.focus === "panel") return this.#closePanel();
    if (!this.#session.main.channel) {
      return this.#host.notify(t("Open a channel first."), "info");
    }
    if (this.#panel?.kind !== kind) {
      this.#session.closeBeside();
      this.#panel = create();
    }
    this.#setFocus("panel");
  }

  #showSearch(): void {
    if (!this.#session.main.channel) {
      return this.#host.notify(t("Open a channel first."), "info");
    }
    this.#search.prepare();
    this.#host.push(this.#search);
  }

  #showPins(): void {
    this.#togglePanel(
      "pins",
      () =>
        new Pins(this.#host, {
          focus: () => this.#setFocus("panel"),
          close: () => this.#closePanel(),
          goTo: (message, reply) => this.goTo(message.channelId, message.id, reply),
          unpin: (message) => this.#main.askToPin(message),
        }),
    );
  }

  /** Show a thread beside the messages. */
  #openThread(threadId: string): void {
    const session = this.#session;
    if (threadId === session.main.channel?.id) return this.#setFocus("messages");
    if (!session.openBeside(threadId)) {
      return this.#host.notify(t("You don't have access to this channel."), "warning");
    }
    if (this.#panel?.kind !== "thread") {
      this.#panel = new ThreadPane(this.#host, session.side, {
        focus: () => this.#setFocus("panel"),
        enlarge: () => this.#enlargeThread(),
        openThread: (id) => this.#openThread(id),
        showProfile: (userId) => this.showProfile(userId),
      });
    }
    this.#setFocus("panel");
  }

  /** Show the thread beside the messages in place of them. */
  #enlargeThread(): void {
    const { side } = this.#session;
    const id = side.channel?.id;
    this.#closePanel();
    if (id !== undefined && this.#session.open(id)) this.#setFocus("messages");
  }

  /** Go to the thread beside the messages, close it, or open that of the marked message. */
  #toggleThread(): void {
    if (this.#panel?.kind === "thread") {
      if (this.focus === "panel") this.#closePanel();
      else this.#setFocus("panel");
      return;
    }
    const thread = this.#main.selected?.thread;
    if (thread) this.#openThread(thread.id);
    else this.#host.notify(t("The marked message has no thread."), "info");
  }

  #showMembers(): void {
    this.#togglePanel(
      "members",
      () =>
        new MembersPane(this.#host, {
          focus: () => this.#setFocus("panel"),
          close: () => this.#closePanel(),
          showProfile: (userId) => this.showProfile(userId),
          mention: (person) => this.#main.mention(person),
          write: (userId) => this.write(userId),
        }),
    );
  }

  /** Go to the conversation with somebody. Starting one is not possible yet. */
  write(userId: string): void {
    const conversation = this.#session.conversationWith(userId);
    if (conversation) this.open(conversation);
    else this.#host.notify(t("You have no conversation with them yet."), "info");
  }

  // ----- opening -----------------------------------------------------------------------------

  /** Open what the user picked from a list. */
  open(item: ChannelItem): void {
    if (!item.accessible) {
      this.#host.notify(t("You don't have access to this channel."), "warning");
    } else if (isForum(item.kind)) {
      this.#channels.show(item.guildId, item.id);
      this.#setFocus("channels");
    } else if (!item.readable) {
      this.#host.notify(t("Voice channels aren't supported yet."), "info");
    } else if (this.#session.open(item.id)) {
      this.#setFocus(this.#host.settings.navigation.open_focus);
    }
  }

  /** Open a channel at a message, and with `reply` start an answer. */
  goTo(channelId: string, messageId: string, reply: boolean): void {
    if (!this.#session.open(channelId)) {
      this.#host.notify(t("You don't have access to this channel."), "warning");
      return;
    }
    this.#main.goTo(messageId, reply);
  }

  #step(direction: -1 | 1): void {
    const { channel } = this.#session.main;
    const items = this.#channels.readable;
    const own = items.findIndex(({ id }) => id === channel?.id);
    // A thread is not in this list, but its channel is.
    const at = own >= 0 ? own : items.findIndex(({ id }) => id === channel?.parentId);
    const next = items[at + direction];
    if (next) this.#session.open(next.id);
  }

  /** What is marked in the list of channels, or the open channel. */
  get #concerned(): ChannelItem | null {
    if (this.focus === "channels") return this.#channels.marked;
    return this.#talk.conversation.room.channel;
  }

  #mute(): void {
    const item = this.#concerned;
    if (this.focus !== "servers") {
      if (item) muteChannel(this.#host, item);
      return;
    }
    const guild = this.#session.view.guilds.find(({ id }) => id === this.#servers.cursor);
    if (guild) muteServer(this.#host, guild);
    else this.#host.notify(t("Conversations are muted one by one."), "info");
  }

  #markRead(): void {
    if (this.focus === "servers") return this.#markServerRead();
    const item = this.#concerned;
    if (item) this.#markItemRead(item);
  }

  #markItemRead(item: ChannelItem): void {
    const { view } = this.#session;
    const isCategory = item.kind === "category";
    const inside = ({ parentId }: ChannelItem): boolean => parentId === item.id;
    markRead(this.#host, isCategory ? view.channels(item.guildId).filter(inside) : [item]);
  }

  /** The marked server, or the one of the open channel. */
  #markServerRead(): void {
    const { view, main } = this.#session;
    const places = {
      servers: this.#servers.cursor,
      channels: this.#channels.place,
      messages: main.channel ? main.channel.guildId : this.#channels.place,
      composer: this.#channels.place,
      panel: this.#channels.place,
    };
    markRead(this.#host, view.channels(places[this.focus]));
  }

  /** The conversation that keys act on, and which part of it has the keyboard. */
  get #talk(): { conversation: Conversation; part: Part | null } {
    const { focus } = this;
    const beside = focus === "panel" ? this.#panel : null;
    if (beside?.conversation) {
      return { conversation: beside.conversation, part: beside.part ?? "messages" };
    }
    const part = focus === "messages" || focus === "composer" ? focus : null;
    return { conversation: this.#main, part };
  }

  // ----- keys --------------------------------------------------------------------------------

  key(key: Key): void {
    this.#keepUp();
    const { keys } = this.#host;
    if (this.focus === "channels" && this.#channels.filter) return this.#filterKey(key);
    const { conversation, part } = this.#talk;
    if (part === "composer" && conversation.choose(key)) return;
    if (this.focus === "panel" && this.#panel?.key?.(key)) return;
    // Panels hold messages too, so the same keys work.
    const action = keys.read(key, part ?? (this.focus === "panel" ? "messages" : this.focus));
    if (action === "more") return;
    if (part === "composer" && conversation.type(key, action)) return;
    if (this.focus === "panel" && action !== null) {
      if (this.#panel?.run(action)) return;
      // Without a conversation there is no message to do it with.
      if (action.startsWith("message.") && part === null) return;
    }
    if (action !== null) this.#host.run(action);
    else if (isTyped(key) && [...key].length === 1 && !this.#toldToWrite) {
      this.#toldToWrite = true;
      const write = keys.keymap.hint("focus.composer", "messages");
      this.#host.notify(t("Press {key} to write a message.", { key: write }), "info");
    }
  }

  #filterKey(key: Key): void {
    const list = this.#channels;
    if (key === "escape") list.filter = null;
    else if (key === "enter") list.activate();
    else if (key === "down") list.move(1);
    else if (key === "up") list.move(-1);
    else {
      const action = this.#host.keys.keymap.find([key], "composer");
      // The keys that work everywhere work here too; the text box's own do not.
      if (action && action !== "more" && !action.startsWith("composer.")) this.#host.run(action);
      else list.filterKey(key);
    }
  }

  paste(text: string): void {
    if (this.focus === "channels" && this.#channels.filter) this.#channels.filter.insert(text);
    else if (this.focus !== "panel" || !this.#panel?.paste?.(text)) {
      this.#talk.conversation.paste(text);
    }
  }

  run(action: ActionId): void {
    const session = this.#session;
    switch (action) {
      case "channel.next_unread":
      case "channel.prev_unread":
        if (!session.openUnread(action === "channel.next_unread" ? 1 : -1)) {
          this.#host.notify(t("All caught up."), "info");
        }
        return;
      case "channel.next":
        return this.#step(1);
      case "channel.prev":
        return this.#step(-1);
      case "history.back":
        session.step(-1);
        return;
      case "history.forward":
        session.step(1);
        return;
      case "guild.next":
      case "guild.prev": {
        const direction = action === "guild.next" ? 1 : -1;
        return this.showServer(this.#servers.neighbour(this.#channels.place, direction));
      }
      case "guild.direct":
        return this.showServer(null);
      case "focus.next":
        return this.#cycle(1);
      case "focus.prev":
        return this.#cycle(-1);
      case "focus.servers":
        return this.#setFocus("servers");
      case "focus.channels":
        return this.#setFocus("channels");
      case "focus.messages":
        return this.#setFocus("messages");
      case "focus.composer":
        return this.#setFocus("composer");
      case "layout.zoom":
        this.#zoomed = !this.#zoomed;
        return;
      case "channels.filter":
        this.#setFocus("channels");
        return this.#channels.startFilter();
      case "app.search":
      case "message.search":
        return this.#showSearch();
      case "channel.pins":
        return this.#showPins();
      case "channel.members":
        return this.#showMembers();
      case "channel.thread":
        return this.#toggleThread();
      case "channel.mark_read":
        return this.#markRead();
      case "guild.mark_read":
        return this.#markServerRead();
      case "channel.mute":
        return this.#mute();
      case "item.back":
        return this.#back();
      default:
        if (/^(message|composer|attach)\./.test(action)) this.#talk.conversation.run(action);
        else this.#move(action);
    }
  }

  /** One step back; what was typed is never lost. */
  #back(): void {
    if (this.focus === "panel") return this.#closePanel();
    if (this.focus !== "messages") return this.#setFocus("messages");
    if (!this.#main.room.cancel() && !this.#layout.channels) this.#setFocus("channels");
  }

  /** The keys for moving, in the pane that has the keyboard. */
  #move(action: ActionId): void {
    if (this.focus === "panel" && action === "cursor.left") return this.#setFocus("messages");
    if (this.focus === "composer" || this.focus === "panel") return;
    if (this.focus === "messages") {
      if (action === "cursor.left") this.#setFocus("channels");
      else if (!this.#session.main.channel) this.#welcome.run(action);
      else if (action !== "cursor.right") this.#main.run(action);
      else if (this.#panel) this.#setFocus("panel");
      return;
    }
    const list = this.focus === "servers" ? this.#servers : this.#channels;
    const half = Math.max(1, Math.floor(list.height / 2));
    const page = Math.max(1, list.height - 1);
    switch (action) {
      case "cursor.down":
        return list.move(1);
      case "cursor.up":
        return list.move(-1);
      case "half.down":
        return list.move(half);
      case "half.up":
        return list.move(-half);
      case "page.down":
        return list.move(page);
      case "page.up":
        return list.move(-page);
      case "cursor.top":
        return list.move(-Infinity);
      case "cursor.bottom":
        return list.move(Infinity);
      case "cursor.left":
        if (this.focus === "channels" && !this.#channels.collapse()) this.#setFocus("servers");
        return;
      case "cursor.right":
      case "item.open":
        if (this.focus === "servers") this.showServer(this.#servers.cursor);
        else this.#channels.activate();
        return;
      default:
        return;
    }
  }

  showProfile(userId: string): void {
    this.#host.push(new ProfileView(this.#host, this.#session.person(userId), this));
  }

  #showChannelMenu(item: ChannelItem, at: Point): void {
    const host = this.#host;
    const isCategory = item.kind === "category";
    const person = item.kind === "dm" ? item.recipients[0] : undefined;
    const place = `${item.guildId ?? "@me"}/${item.id}`;
    const items: MenuItem[] = [
      ...(isCategory ? [] : [{ text: t("Open"), run: () => this.open(item) }]),
      { text: t("Mark as read"), run: () => this.#markItemRead(item) },
      ...(person ? [{ text: t("Profile"), run: () => this.showProfile(person.id) }] : []),
      { text: t("Mute…"), run: () => muteChannel(host, item) },
      ...(isCategory
        ? []
        : [
            {
              text: t("Copy the link to the channel"),
              run: () => host.copy(`https://discord.com/channels/${place}`),
            },
          ]),
    ];
    host.push(new Menu(host, isCategory ? item.title : channelLabel(item), items, at));
  }

  #showServerMenu(id: string, at: Point): void {
    const host = this.#host;
    const { view } = this.#session;
    const guild = view.guilds.find((other) => other.id === id);
    if (!guild) return;
    const items: MenuItem[] = [
      { text: t("Open"), run: () => this.showServer(id) },
      { text: t("Mark the server as read"), run: () => markRead(host, view.channels(id)) },
      { text: t("Mute…"), run: () => muteServer(host, guild) },
    ];
    host.push(new Menu(host, guild.name, items, at));
  }

  // ----- hints -------------------------------------------------------------------------------

  hints(): Hint[] {
    const { focus } = this;
    if (focus === "panel" && this.#panel) return this.#panel.hints();
    const { keymap } = this.#host.keys;
    const key = (action: ActionId, text: string): Hint => ({
      keys: keymap.hint(action, focus === "panel" ? "messages" : focus),
      text,
    });
    const { channel } = this.#session.main;
    const common = [key("channel.next_unread", t("next unread")), ...this.#host.commonHints()];
    if (focus === "channels" && this.#channels.filter) {
      return [
        { keys: "Enter", text: t("open") },
        { keys: "Up/Down", text: t("move") },
        { keys: "Esc", text: t("cancel") },
      ];
    }
    if (focus === "servers" || (focus === "messages" && !channel)) {
      return [key("item.open", t("open")), key("item.back", t("messages")), ...common];
    }
    if (focus === "channels") {
      return [
        key("item.open", t("open")),
        key("channels.filter", t("filter")),
        key("channel.mute", t("mute")),
        key("focus.servers", t("servers")),
        key("item.back", t("messages")),
        ...common,
      ];
    }
    const part = focus === "composer" ? "composer" : "messages";
    const own = this.#main.hints(part);
    if (part === "messages") own.push(key("focus.channels", t("channels")));
    return [...own, ...common];
  }

  // ----- painting ----------------------------------------------------------------------------

  paint(canvas: Canvas): void {
    this.#keepUp();
    this.#area = canvas.area;
    const layout = this.#layout;
    const { focus } = this;
    for (const wall of layout.walls) {
      for (let y = 0; y < this.#area.h; y++) {
        canvas.text(wall, this.#area.y + y, canvas.glyphs.wall, "border");
      }
    }
    if (layout.channels) this.#paintHandle(canvas, layout.channels);
    if (layout.servers) {
      this.#servers.paint(canvas, layout.servers, focus === "servers", this.#channels.place);
    }
    if (layout.channels) {
      this.#channels.paint(canvas, layout.channels, focus === "channels", layout.isLow);
    }
    if (this.#panel?.kind !== "members") this.#session.members.hide();
    const { panel } = layout;
    if (panel) canvas.clip(panel, () => this.#panel?.paint(canvas, panel, focus === "panel"));
    if (!layout.main) return;
    canvas.clip(layout.main, () => this.#paintMain(canvas, layout, layout.main!));
  }

  /** The line beside the channels can be moved. */
  #paintHandle(canvas: Canvas, channels: Rect): void {
    const { settings } = this.#host;
    const key = "layout.channel_list_width";
    const range = setting(key);
    if (range?.kind !== "range") return;
    const line = { x: channels.x + channels.w, y: channels.y, w: 1, h: channels.h };
    if (canvas.isOver(line)) {
      for (let y = 0; y < line.h; y++) {
        canvas.text(line.x, line.y + y, canvas.glyphs.wall, "accent", { bold: true });
      }
    }
    canvas.hit({
      rect: line,
      drag: (x) => {
        const wanted = Math.max(range.min, Math.min(range.max, x - channels.x));
        settings.layout.channel_list_width = wanted;
      },
      drop: () => void this.#host.change(key, settings.layout.channel_list_width),
    });
  }

  #paintMain(canvas: Canvas, layout: Layout, area: Rect): void {
    const { channel } = this.#session.main;
    const focused = this.focus === "messages";
    if (!channel) return this.#welcome.paint(canvas, area, focused);
    const guild = this.#session.view.guilds.find(({ id }) => id === channel.guildId);
    const isAlone = layout.channels === null;
    const about = isAlone && guild ? guild.name : layout.isLow ? "" : (channel.topic ?? "");
    const title = { about, right: isAlone ? this.#news(canvas) : "" };
    paintTitle(canvas, area, channelLabel(channel), focused, title);
    const { focus } = this;
    const part = focus === "messages" || focus === "composer" ? focus : null;
    this.#main.paint(canvas, { ...area, y: area.y + 1, h: area.h - 1 }, part, layout.isLow);
  }

  /** What waits in other channels, when their list is not on screen. */
  #news(canvas: Canvas): string {
    const { view, main } = this.#session;
    const others = view.unread.filter(({ id }) => id !== main.channel?.id);
    const mentions = others.reduce((sum, item) => sum + item.mentions, 0);
    const parts = mentions > 0 ? [badge(mentions)] : [];
    if (others.length > 0) parts.push(`${canvas.glyphs.unread}${others.length}`);
    return parts.join(" ");
  }
}
