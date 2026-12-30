/** The chat screen: its panes, who has the keyboard, and what the keys do. */
import { setting } from "../../core/config/settings.ts";
import { t, tn } from "../../core/i18n.ts";
import { truncate, width } from "../../core/text.ts";
import type { ChannelItem } from "../../engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../../engine/generated/ChatMessage.ts";
import type { Target } from "../../render/line.ts";
import type { MarkdownOptions } from "../../render/markdown.ts";
import { hasControls, hasSpoilers, linksOf, plainOf, quoteOf } from "../../render/message.ts";
import { isOver } from "../../render/poll.ts";
import { duration } from "../../render/files.ts";
import { droppedFiles, MAX_FILES } from "../../session/attachments.ts";
import { describeError } from "../../session/errors.ts";
import { MAX_MESSAGE, messageLength } from "../../session/session.ts";
import { markRead, muteChannel, muteServer } from "../attention.ts";
import type { Canvas, Point, Rect } from "../canvas.ts";
import type { ActionId } from "../keymap/actions.ts";
import { isTyped, type Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { type Layout, layoutFor, type Pane } from "../layout.ts";
import { Confirm, Menu, type MenuItem } from "../menu.ts";
import { Channels } from "../panes/channels.ts";
import { Composer } from "../panes/composer.ts";
import { Messages, type Tool } from "../panes/messages.ts";
import type { Panel } from "../panes/panel.ts";
import { MembersPane } from "../panes/members.ts";
import { Pins } from "../panes/pins.ts";
import { type Place, Servers } from "../panes/servers.ts";
import { badge, channelLabel, isForum, paintTitle } from "../parts.ts";
import { EmojiPicker } from "./emoji.ts";
import { FilePicker } from "./files.ts";
import { ProfileView } from "./profile.ts";
import { SearchView } from "./search.ts";
import { Welcome } from "./welcome.ts";

/** A pasted text with this many lines is offered as a file. */
const LONG_LINES = 20;
/** Emoji offered beside a message under the mouse. */
const MAX_QUICK = 3;
const ORDER: readonly Pane[] = ["servers", "channels", "messages", "composer", "panel"];

export class Chat implements Layer {
  readonly #host: Host;
  readonly #servers: Servers;
  readonly #channels: Channels;
  readonly #messages: Messages;
  readonly #composer: Composer;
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
    this.#messages = new Messages(host, {
      focus: () => this.#setFocus("messages"),
      activate: (at) => this.#showActions(at),
      tools: (message) => this.#toolsFor(message),
      follow: (target, message) => this.#follow(target, message),
    });
    this.#composer = new Composer(
      host,
      () => this.#setFocus("composer"),
      (at) => this.#showFiles(at),
    );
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

  /** Whether the newest message can be seen, if nothing lies over it. */
  get showsNewest(): boolean {
    const isShown = this.#layout.main !== null;
    return isShown && this.#session.view.channel !== null && this.#messages.atBottom;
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
    if (pane === "composer" && !this.#session.view.channel) {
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
      composer: this.#session.view.channel !== null,
      panel: this.#panel !== null,
    };
    const panes = ORDER.filter((pane) => isThere[pane]);
    const next = panes.at((panes.indexOf(this.focus) + direction) % panes.length);
    if (next) this.#setFocus(next);
  }

  showServer(place: Place): void {
    this.#servers.cursor = place;
    const { channel } = this.#session.view;
    this.#channels.show(place, channel && channel.guildId === place ? channel.id : null);
    this.#setFocus("channels");
  }

  /** Keep up when the session goes to another channel. */
  #keepUp(): void {
    const { channel } = this.#session.view;
    if ((channel?.id ?? null) === this.#channelId) return;
    this.#channelId = channel?.id ?? null;
    if (channel) this.#channels.show(channel.guildId, channel.id);
    else {
      this.#panel = null;
      if (this.focus === "composer" || this.focus === "panel") this.focus = "messages";
    }
  }

  // ----- the panel beside the messages -------------------------------------------------------

  #closePanel(): void {
    this.#panel = null;
    if (this.focus === "panel") this.#setFocus("messages");
  }

  /** Show a panel, give it the keyboard, or close the one that has it. */
  #togglePanel(kind: Panel["kind"], create: () => Panel): void {
    if (this.#panel?.kind === kind && this.focus === "panel") return this.#closePanel();
    if (!this.#session.view.channel) {
      return this.#host.notify(t("Open a channel first."), "info");
    }
    if (this.#panel?.kind !== kind) this.#panel = create();
    this.#setFocus("panel");
  }

  #showSearch(): void {
    if (!this.#session.view.channel) {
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
          unpin: (message) => this.#askToPin(message),
        }),
    );
  }

  #showMembers(): void {
    this.#togglePanel(
      "members",
      () =>
        new MembersPane(this.#host, {
          focus: () => this.#setFocus("panel"),
          close: () => this.#closePanel(),
          showProfile: (userId) => this.showProfile(userId),
          mention: (person) => this.#mention(person),
          write: (userId) => this.write(userId),
        }),
    );
  }

  #mention(person: { id: string; name: string }): void {
    if (!this.#composer.isUsable) {
      return this.#host.notify(t("You don't have permission to write here."), "warning");
    }
    this.#session.completer.mention(person);
    this.#setFocus("composer");
  }

  /** Go to the conversation with somebody. Starting one is not possible yet. */
  write(userId: string): void {
    const conversation = this.#session.conversationWith(userId);
    if (conversation) this.open(conversation);
    else this.#host.notify(t("You have no conversation with them yet."), "info");
  }

  /** Everybody in the channel sees that something was pinned. */
  #askToPin(message: ChatMessage): void {
    if (!this.#session.view.channel?.pinnable) {
      return this.#host.notify(t("You don't have permission to do that."), "warning");
    }
    const { pinned } = message;
    const quote = quoteOf(message, this.#markdown(message)) || t("(no text)");
    this.#host.push(
      new Confirm(this.#host, {
        title: pinned ? t("Unpin this message?") : t("Pin this message?"),
        text: `${message.authorName}: ${truncate(quote, 200)}`,
        yes: pinned ? t("Unpin") : t("Pin"),
        run: () => this.#session.pin(message),
      }),
    );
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
    this.#setFocus("messages");
    this.#messages.seek(messageId, (message) => {
      if (reply) this.#reply(message);
      this.#host.redraw();
    });
  }

  #step(direction: -1 | 1): void {
    const { channel } = this.#session.view;
    const items = this.#channels.readable;
    const own = items.findIndex(({ id }) => id === channel?.id);
    // A thread is not in this list, but its channel is.
    const at = own >= 0 ? own : items.findIndex(({ id }) => id === channel?.parentId);
    const next = items[at + direction];
    if (next) this.#session.open(next.id);
  }

  /** What is marked in the list of channels, or the open channel. */
  get #concerned(): ChannelItem | null {
    return this.focus === "channels" ? this.#channels.marked : this.#session.view.channel;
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
    const { view } = this.#session;
    const places = {
      servers: this.#servers.cursor,
      channels: this.#channels.place,
      messages: view.channel ? view.channel.guildId : this.#channels.place,
      composer: this.#channels.place,
      panel: this.#channels.place,
    };
    markRead(this.#host, view.channels(places[this.focus]));
  }

  // ----- keys --------------------------------------------------------------------------------

  key(key: Key): void {
    this.#keepUp();
    const { keys } = this.#host;
    if (this.focus === "channels" && this.#channels.filter) return this.#filterKey(key);
    if (this.focus === "composer" && this.#composer.choose(key)) return;
    if (this.focus === "panel" && this.#panel?.key?.(key)) return;
    // Panels hold messages too, so the same keys work.
    const action = keys.read(key, this.focus === "panel" ? "messages" : this.focus);
    if (action === "more") return;
    if (this.focus === "panel" && action !== null) {
      if (this.#panel?.run(action) || action.startsWith("message.")) return;
    }
    if (this.focus === "composer") {
      const editsLast = action === "composer.edit_last" && this.#composer.isEmpty;
      if (action === null || (action === "composer.edit_last" && !editsLast)) {
        this.#composer.key(key);
        return;
      }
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
      if (this.focus !== "composer" && this.#composer.isUsable) this.#setFocus("composer");
      this.#pasteText(text);
    }
  }

  // ----- files -------------------------------------------------------------------------------

  /** Files dropped on the terminal arrive as their paths, and a long text may be meant as one. */
  #pasteText(text: string): void {
    const { attachments } = this.#session;
    const insert = (): void => this.#composer.paste(text);
    const files = droppedFiles(text);
    const isLong = messageLength(text) > MAX_MESSAGE || text.split("\n").length >= LONG_LINES;
    if ((files.length === 0 && !isLong) || attachments.refusal !== null) return insert();
    const send = {
      text: files.length > 0 ? t("Attach the file") : t("Send as a file"),
      run: () =>
        this.#attach(files.length > 0 ? attachments.add(files) : attachments.addText(text)),
    };
    const title = files.length > 0 ? t("A file") : t("A long text");
    this.#host.push(
      new Menu(this.#host, title, [send, { text: t("Insert the text"), run: insert }]),
    );
  }

  /** Follow an attempt to attach something. */
  #attach(work: Promise<void>): void {
    this.#setFocus("composer");
    work.catch((error: unknown) => {
      const text = describeError(error);
      if (text) this.#host.notify(text, "error");
      this.#host.redraw();
    });
  }

  async #pasteClipboard(): Promise<void> {
    const text = await this.#session.attachments.paste();
    if (text !== null) this.paste(text);
    this.#host.redraw();
  }

  /** Whether files can be added now; says why not. */
  #mayAttach(): boolean {
    const { refusal } = this.#session.attachments;
    if (refusal !== null) this.#host.notify(refusal, "warning");
    return refusal === null;
  }

  #chooseFile(): void {
    const { attachments } = this.#session;
    if (!this.#mayAttach()) return;
    const picker = new FilePicker(this.#host, (path) => this.#attach(attachments.add([path])));
    this.#host.push(picker);
  }

  #showFiles(at?: Point): void {
    const { attachments } = this.#session;
    if (attachments.files.length === 0) return this.#chooseFile();
    const items = attachments.files.flatMap((file): MenuItem[] => {
      const name = truncate(file.name, 40);
      return [
        { text: t("Remove {name}", { name }), run: () => attachments.remove(file) },
        {
          text: attachments.isSpoiler(file)
            ? t("Show {name} openly", { name })
            : t("Mark {name} as a spoiler", { name }),
          run: () => attachments.toggleSpoiler(file),
        },
      ];
    });
    items.push({ text: t("Attach another file"), run: () => this.#chooseFile() });
    this.#host.push(new Menu(this.#host, t("Files of the message"), items, at));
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
      case "attach.file":
        return this.#chooseFile();
      case "attach.paste":
        if (this.#mayAttach()) this.#attach(this.#pasteClipboard());
        return;
      case "attach.list":
        return this.#showFiles();
      case "composer.send":
        return this.#send();
      case "composer.newline":
        return this.#composer.paste("\n");
      case "composer.cancel":
        if (!session.cancel()) this.#setFocus("messages");
        return;
      case "composer.edit_last":
        return this.#editLast();
      case "channel.mark_read":
        return this.#markRead();
      case "guild.mark_read":
        return this.#markServerRead();
      case "channel.mute":
        return this.#mute();
      case "message.retry":
        return this.#retry();
      case "item.back":
        return this.#back();
      default:
        if (action.startsWith("message.")) this.#onMessage(action);
        else this.#move(action);
    }
  }

  /** One step back; what was typed is never lost. */
  #back(): void {
    if (this.focus === "panel") return this.#closePanel();
    if (this.focus !== "messages") return this.#setFocus("messages");
    if (!this.#session.cancel() && !this.#layout.channels) this.#setFocus("channels");
  }

  /** The keys for moving, in the pane that has the keyboard. */
  #move(action: ActionId): void {
    const pane = { servers: this.#servers, channels: this.#channels, messages: this.#messages };
    if (this.focus === "panel" && action === "cursor.left") return this.#setFocus("messages");
    if (this.focus === "composer" || this.focus === "panel") return;
    const list = pane[this.focus];
    const messages = this.focus === "messages" ? this.#messages : null;
    if (messages && !this.#session.view.channel) {
      if (action === "cursor.left") this.#setFocus("channels");
      else this.#welcome.run(action);
      return;
    }
    const half = Math.max(1, Math.floor(list.height / 2));
    const page = Math.max(1, list.height - 1);
    const by = (rows: number): void => (messages ? messages.scroll(rows) : list.move(rows));
    switch (action) {
      case "cursor.down":
        return list.move(1);
      case "cursor.up":
        return list.move(-1);
      case "half.down":
        return by(half);
      case "half.up":
        return by(-half);
      case "page.down":
        return by(page);
      case "page.up":
        return by(-page);
      case "cursor.top":
        return messages ? messages.toTop() : list.move(-Infinity);
      case "cursor.bottom":
        return messages ? messages.toBottom() : list.move(Infinity);
      case "cursor.left":
        if (this.focus === "channels" && !this.#channels.collapse()) this.#setFocus("servers");
        else if (messages) this.#setFocus("channels");
        return;
      case "cursor.right":
      case "item.open":
        if (this.focus === "servers") this.showServer(this.#servers.cursor);
        else if (this.focus === "channels") this.#channels.activate();
        else if (action === "cursor.right" && this.#panel) this.#setFocus("panel");
        else if (action === "item.open" && !this.#messages.reload()) this.#showActions();
        return;
      default:
        return;
    }
  }

  // ----- messages ----------------------------------------------------------------------------

  /** Everything that can be done with a message, and why some of it cannot. */
  #actionsFor(message: ChatMessage): MenuItem[] {
    const session = this.#session;
    const { channel } = session.view;
    const isMine = session.isMine(message);
    if (message.state !== "sent") {
      const blocked = message.state === "pending" ? t("It is being sent.") : null;
      if (message.uploaded !== null) {
        const stop = t("Stop sending");
        return [{ text: stop, action: "message.delete", run: () => session.remove(message) }];
      }
      return [
        {
          text: t("Try again"),
          action: "message.retry",
          blocked,
          run: () => session.retry(message),
        },
        {
          text: t("Discard"),
          action: "message.delete",
          blocked,
          run: () => session.remove(message),
        },
        this.#copyItem(message),
      ];
    }
    const { thread, referenced } = message;
    const links = linksOf(message, this.#markdown(message));
    const readOnly = channel?.writable ? null : t("You don't have permission to write here.");
    const items: MenuItem[] = [
      {
        text: t("Reply"),
        action: "message.reply",
        blocked: readOnly,
        run: () => this.#reply(message),
      },
      {
        text: t("Add a reaction"),
        action: "message.react",
        blocked:
          channel?.reactable || message.reactions.length > 0
            ? null
            : t("You don't have permission to do that."),
        run: () => this.#chooseReaction(message),
      },
      {
        text: t("Open the thread"),
        action: "message.thread",
        blocked: thread ? null : t("It has no thread."),
        run: () => this.#openThread(message),
      },
      this.#copyItem(message),
      {
        text: t("Copy the link to the message"),
        action: "message.copy_link",
        run: () => {
          const place = `${message.guildId ?? "@me"}/${message.channelId}/${message.id}`;
          this.#host.copy(`https://discord.com/channels/${place}`);
        },
      },
      {
        text: t("Profile of the author"),
        action: "message.profile",
        run: () => this.showProfile(message.author.id),
      },
      {
        text: t("Open a link or file"),
        action: "message.open",
        note: links.length > 1 ? String(links.length) : "",
        blocked: links.length > 0 ? null : t("It has no links or files."),
        run: () => this.#openLink(links),
      },
      {
        text: t("Go to the replied message"),
        action: "message.goto_reply",
        blocked: referenced ? null : t("It is not a reply."),
        run: () => {
          if (referenced) this.#messages.seek(referenced.id);
        },
      },
      {
        text: message.pinned ? t("Unpin") : t("Pin"),
        action: "message.pin",
        blocked: channel?.pinnable ? null : t("You don't have permission to do that."),
        run: () => this.#askToPin(message),
      },
      {
        text: t("Mark as unread from here"),
        action: "message.mark_unread",
        run: () => session.markUnread(message),
      },
      {
        text: t("Edit your message"),
        action: "message.edit",
        blocked: isMine ? null : t("You can only edit your own messages"),
        run: () => this.#edit(message),
      },
      {
        text: t("Delete your message"),
        action: "message.delete",
        blocked: isMine ? null : t("You can only delete your own messages"),
        run: () => this.#askToDelete(message),
      },
    ];
    const blocked = t("Tcord cannot do that yet.");
    if (message.poll && !isOver(message.poll, Date.now())) {
      items.push({ text: t("Vote"), blocked, run: () => {} });
    }
    if (hasControls(message)) {
      items.push({ text: t("Use its buttons and menus"), blocked, run: () => {} });
    }
    if (hasSpoilers(message)) {
      items.push({
        text: this.#messages.isRevealed(message) ? t("Hide spoilers") : t("Show spoilers"),
        run: () => this.#messages.toggleSpoilers(message),
      });
    }
    return items;
  }

  #copyItem(message: ChatMessage): MenuItem {
    const text = plainOf(message);
    return {
      text: t("Copy the text"),
      action: "message.copy",
      blocked: text ? null : t("It has no text."),
      run: () => this.#host.copy(text),
    };
  }

  #openThread({ thread }: ChatMessage): void {
    if (thread && this.#session.open(thread.id)) this.#setFocus("messages");
    else this.#host.notify(t("You don't have access to this channel."), "warning");
  }

  #showActions(at?: Point): void {
    const message = this.#messages.selected;
    if (!message) return;
    const title = t("Message from {name}", { name: message.authorName });
    this.#host.push(new Menu(this.#host, title, this.#actionsFor(message), at));
  }

  // ----- mouse -------------------------------------------------------------------------------

  /** The most useful actions for the message under the mouse, the emoji used last among them. */
  #toolsFor(message: ChatMessage): Tool[] {
    const { glyphs } = this.#host;
    const labels: [ActionId, string][] = [
      ["message.retry", t("try again")],
      ...(message.uploaded === null ? [] : [["message.delete", t("stop")] as [ActionId, string]]),
      ["message.react", `+ ${t("react")}`],
      ["message.reply", `${glyphs.reply} ${t("reply")}`],
      ["message.edit", `${glyphs.draft} ${t("edit")}`],
    ];
    const actions = this.#actionsFor(message);
    const tools = labels.flatMap(([id, text]): Tool[] => {
      const found = actions.find(({ action }) => action === id);
      return found && !found.blocked ? [{ text, run: found.run }] : [];
    });
    const quick = this.#session.view.channel?.reactable ? this.#session.recentEmoji : [];
    const emoji = quick.filter(({ id }) => id === null).slice(0, MAX_QUICK);
    return [
      ...(message.state === "sent" ? emoji : []).map((one) => ({
        text: one.name,
        run: () => this.#session.react(message, one),
      })),
      ...tools,
      {
        text: t("more"),
        run: () => {
          this.#messages.mark(message);
          this.#showActions();
        },
      },
    ];
  }

  #follow(target: Target, message: ChatMessage): void {
    switch (target.kind) {
      case "react":
        return this.#session.react(message, target.emoji);
      case "reveal":
        return this.#messages.toggleSpoilers(message);
      case "answered":
        if (message.referenced) this.#messages.seek(message.referenced.id);
        return;
      case "thread":
        return this.#openThread(message);
      case "person":
        return this.showProfile(target.userId);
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

  /** Run an action's key without the menu. */
  #onMessage(action: ActionId): void {
    if (this.#messages.reload()) return;
    const message = this.#messages.selected;
    const item = message && this.#actionsFor(message).find((other) => other.action === action);
    if (!item) return;
    if (item.blocked) this.#host.notify(item.blocked, "info");
    else item.run();
  }

  #retry(): void {
    if (this.#messages.reload()) return;
    const message = this.#messages.selected;
    if (message?.state === "failed") this.#session.retry(message);
  }

  #reply(message: ChatMessage): void {
    const { session } = this.#host;
    if (session.drafts.edit(message.channelId)) session.cancel();
    const preview = truncate(quoteOf(message, this.#markdown(message)), 200);
    const reply = { messageId: message.id, author: message.authorName, preview };
    session.drafts.reply(message.channelId, reply);
    this.#setFocus("composer");
  }

  /** Choose an emoji; one the user reacted with already is taken back. */
  #chooseReaction(message: ChatMessage): void {
    const session = this.#session;
    const picker = new EmojiPicker(this.#host, {
      title: t("Add a reaction"),
      first: message.reactions.map(({ emoji, count, me }) => ({
        emoji,
        note: me ? t("yours, takes it back") : tn("{n} person", "{n} people", count),
      })),
      groups: session.view.channel?.reactable ? session.emojis() : null,
      pick: (emoji) => session.react(message, emoji),
    });
    this.#host.push(picker);
  }

  #edit(message: ChatMessage): void {
    this.#session.edit(message);
    this.#setFocus("composer");
  }

  #editLast(): void {
    const session = this.#session;
    const last = session.view.history.messages.findLast(
      (message) => message.state === "sent" && session.isMine(message),
    );
    if (last) this.#edit(last);
  }

  #askToDelete(message: ChatMessage): void {
    const start = truncate(quoteOf(message, this.#markdown(message)), 50);
    this.#host.push(
      new Confirm(this.#host, {
        title: t("Delete this message?"),
        text: start || t("(no text)"),
        yes: t("Delete"),
        run: () => this.#session.remove(message),
      }),
    );
  }

  #markdown(message: ChatMessage): MarkdownOptions {
    const { glyphs, settings } = this.#host;
    const clock = settings.appearance.time_format;
    return { glyphs, clock, now: Date.now(), names: message.names };
  }

  #openLink(links: readonly string[]): void {
    const [first] = links;
    if (first === undefined) return;
    if (links.length === 1) return this.#host.openUrl(first);
    const items = links.map((link) => ({ text: link, run: () => this.#host.openUrl(link) }));
    this.#host.push(new Menu(this.#host, t("Open a link or file"), items));
  }

  // ----- sending -----------------------------------------------------------------------------

  #send(): void {
    const session = this.#session;
    const { channel, history } = session.view;
    if (!channel) return;
    const submit = (): void => {
      if (!session.drafts.edit(channel.id)) this.#messages.toBottom();
      session.submit();
    };
    switch (session.obstacle()) {
      case null:
        return submit();
      case "empty": {
        const edit = session.drafts.edit(channel.id);
        const message = history.messages.find(({ id }) => id === edit?.messageId);
        if (message) this.#askToDelete(message);
        return;
      }
      case "tooLong": {
        const text = t("Messages can be at most {limit} characters.", { limit: MAX_MESSAGE });
        return this.#host.notify(text, "warning");
      }
      case "tooManyFiles":
        return this.#host.notify(
          t("A message can have at most {limit} files.", { limit: MAX_FILES }),
          "warning",
        );
      case "slowmode": {
        const seconds = Math.ceil(((channel.nextMessageAt ?? 0) - Date.now()) / 1000);
        const time = duration(seconds);
        return this.#host.notify(t("Slow mode: you can write again in {time}.", { time }), "info");
      }
      case "command":
        return this.#host.push(
          new Confirm(this.#host, {
            title: t("Send as text?"),
            text: t("Tcord can't run slash commands. Everybody will see this as plain text."),
            yes: t("Send"),
            run: submit,
          }),
        );
      case "everyone":
        return this.#host.push(
          new Confirm(this.#host, {
            title: t("Notify everyone?"),
            text: t("This message mentions @everyone or @here, which can notify many people."),
            yes: t("Send"),
            run: submit,
          }),
        );
    }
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
    const { channel } = this.#session.view;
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
    if (focus === "composer" && this.#composer.isChoosing) {
      return [
        { keys: "Enter", text: t("insert") },
        { keys: "Up/Down", text: t("move") },
        { keys: "Esc", text: t("close") },
      ];
    }
    if (focus === "composer") {
      const editing = channel && this.#session.drafts.edit(channel.id);
      const cancels = editing || (channel && this.#session.drafts.draft(channel.id).reply);
      return [
        key("composer.send", editing ? t("save") : t("send")),
        key("composer.newline", t("new line")),
        key("composer.cancel", cancels ? t("cancel") : t("messages")),
        ...common,
      ];
    }
    if (channel && this.#session.loading(channel.id)?.failed) {
      return [key("message.retry", t("try again")), ...common];
    }
    return [
      key("item.open", t("actions")),
      key("message.reply", t("reply")),
      key("focus.composer", t("write")),
      key("focus.channels", t("channels")),
      ...common,
    ];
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
    const { channel } = this.#session.view;
    const focused = this.focus === "messages";
    if (!channel) return this.#welcome.paint(canvas, area, focused);
    const guild = this.#session.view.guilds.find(({ id }) => id === channel.guildId);
    const isAlone = layout.channels === null;
    const about = isAlone && guild ? guild.name : layout.isLow ? "" : (channel.topic ?? "");
    const title = { about, right: isAlone ? this.#news(canvas) : "" };
    paintTitle(canvas, area, channelLabel(channel), focused, title);
    const boxHeight = this.#composer.heightFor(area, layout.isLow);
    const status = this.#status();
    const statusRows = status || !layout.isLow ? 1 : 0;
    const box = { ...area, y: area.y + area.h - boxHeight, h: boxHeight };
    const list = { ...area, y: area.y + 1, h: area.h - 1 - boxHeight - statusRows };
    this.#messages.paint(canvas, list, focused);
    // Painting decides whether something was missed, so ask again.
    this.#paintStatus(canvas, { ...area, y: box.y - 1, h: 1 }, statusRows > 0);
    this.#composer.paint(canvas, box, this.focus === "composer");
  }

  /** What waits in other channels, when their list is not on screen. */
  #news(canvas: Canvas): string {
    const { unread, channel } = this.#session.view;
    const others = unread.filter(({ id }) => id !== channel?.id);
    const mentions = others.reduce((sum, item) => sum + item.mentions, 0);
    const parts = mentions > 0 ? [badge(mentions)] : [];
    if (others.length > 0) parts.push(`${canvas.glyphs.unread}${others.length}`);
    return parts.join(" ");
  }

  /** The line over the text box: the most important of what there is to say. */
  #status(): { text: string; color: "error" | "accent" | "muted" } | null {
    const { connection, view } = this.#session;
    const { glyphs, keys } = this.#host;
    if (connection.offline) {
      const left = Math.ceil(((connection.retryAt ?? 0) - Date.now()) / 1000);
      if (left > 0) this.#host.wake(1000);
      const next =
        left > 0 ? t("Reconnecting in {seconds}s…", { seconds: left }) : t("Reconnecting…");
      const text = `${glyphs.warning} ${t("OFFLINE")} ${glyphs.separator} ${next}`;
      return { text, color: "error" };
    }
    if (!this.#messages.atBottom) {
      const { missed } = this.#messages;
      const news = missed > 0 ? tn("{n} new", "{n} new", missed) : t("newer messages");
      const key = keys.keymap.hint("cursor.bottom", "messages");
      return { text: `${glyphs.down} ${news} ${glyphs.separator} ${key}`, color: "accent" };
    }
    const names = view.typing.map(({ name }) => name);
    const [first = "", second = ""] = names;
    if (names.length === 0) return null;
    const text =
      names.length === 1
        ? t("{a} is typing…", { a: first })
        : names.length === 2
          ? t("{a} and {b} are typing…", { a: first, b: second })
          : t("Several people are typing…");
    return { text, color: "muted" };
  }

  #paintStatus(canvas: Canvas, line: Rect, isShown: boolean): void {
    const status = this.#status();
    if (!status || !isShown) return;
    const text = ` ${truncate(status.text, line.w - 3)} `;
    canvas.fill({ ...line, w: width(text) + 1 }, "background");
    canvas.text(line.x + 1, line.y, text, status.color, { bold: status.color !== "muted" });
    if (status.color === "accent")
      canvas.hit({ rect: line, click: () => this.#messages.toBottom() });
  }
}
