/** The messages of a channel with the text box below, and everything one can do there. */
import { t, tn } from "../../core/i18n.ts";
import { truncate, width } from "../../core/text.ts";
import type { ChatMessage } from "../../engine/generated/ChatMessage.ts";
import { duration } from "../../render/files.ts";
import { controlsOf } from "../../render/component.ts";
import type { Target } from "../../render/line.ts";
import type { MarkdownOptions } from "../../render/markdown.ts";
import { hasSpoilers, linksOf, plainOf, quoteOf } from "../../render/message.ts";
import { isOver } from "../../render/poll.ts";
import { droppedFiles, MAX_FILES } from "../../session/attachments.ts";
import { describeError } from "../../session/errors.ts";
import { MAX_MESSAGE, messageLength, type Room } from "../../session/room.ts";
import type { Canvas, Point, Rect } from "../canvas.ts";
import type { ActionId } from "../keymap/actions.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host } from "../layer.ts";
import { Confirm, Menu, type MenuItem } from "../menu.ts";
import { Composer } from "../panes/composer.ts";
import { Messages, type Tool } from "../panes/messages.ts";
import { useControl, useControls, vote } from "./controls.ts";
import { EmojiPicker } from "./emoji.ts";
import { FilePicker } from "./files.ts";

/** A pasted text with this many lines is offered as a file. */
const LONG_LINES = 20;
/** Emoji offered beside a message under the mouse. */
const MAX_QUICK = 3;

/** Where the keyboard can be. */
export type Part = "messages" | "composer";

export interface ConversationOwner {
  /** Give a part of this conversation the keyboard. */
  focus(part: Part): void;
  openThread(threadId: string): void;
  showProfile(userId: string): void;
}

export class Conversation {
  readonly #host: Host;
  readonly room: Room;
  readonly #owner: ConversationOwner;
  readonly #messages: Messages;
  readonly #composer: Composer;

  constructor(host: Host, room: Room, owner: ConversationOwner) {
    this.#host = host;
    this.room = room;
    this.#owner = owner;
    this.#messages = new Messages(host, room, {
      focus: () => owner.focus("messages"),
      activate: (at) => this.#showActions(at),
      tools: (message) => this.#toolsFor(message),
      follow: (target, message) => this.#follow(target, message),
    });
    this.#composer = new Composer(
      host,
      room,
      () => owner.focus("composer"),
      (at) => this.#showFiles(at),
    );
  }

  get #session() {
    return this.#host.session;
  }

  /** Whether the newest message can be seen, if nothing lies over it. */
  get atBottom(): boolean {
    return this.room.channel !== null && this.#messages.atBottom;
  }

  /** The user may write here. */
  get isWritable(): boolean {
    return this.#composer.isUsable;
  }

  get selected(): ChatMessage | null {
    return this.#messages.selected;
  }

  /** Show a message wherever in the history it is, and with `reply` start an answer. */
  goTo(messageId: string, reply: boolean): void {
    this.#owner.focus("messages");
    this.#messages.seek(messageId, (message) => {
      if (reply) this.#reply(message);
      this.#host.redraw();
    });
  }

  mention(person: { id: string; name: string }): void {
    if (!this.isWritable) {
      return this.#host.notify(t("You don't have permission to write here."), "warning");
    }
    this.room.completer.mention(person);
    this.#owner.focus("composer");
  }

  // ----- keys --------------------------------------------------------------------------------

  /** A key for the list of names or emoji above the text box. Returns whether it is open. */
  choose(key: Key): boolean {
    return this.#composer.choose(key);
  }

  /** A key pressed in the text box, with what it means there. Returns whether it was text. */
  type(key: Key, action: ActionId | null): boolean {
    const editsLast = action === "composer.edit_last" && this.#composer.isEmpty;
    if (action !== null && (action !== "composer.edit_last" || editsLast)) return false;
    this.#composer.key(key);
    return true;
  }

  paste(text: string): void {
    if (this.isWritable) this.#owner.focus("composer");
    this.#pasteText(text);
  }

  /** Returns false for what has nothing to do with a conversation. */
  run(action: ActionId): boolean {
    switch (action) {
      case "attach.file":
        this.#chooseFile();
        return true;
      case "attach.paste":
        if (this.#mayAttach()) this.#attach(this.#pasteClipboard());
        return true;
      case "attach.list":
        this.#showFiles();
        return true;
      case "composer.send":
        this.#send();
        return true;
      case "composer.newline":
        this.#composer.paste("\n");
        return true;
      case "composer.cancel":
        if (!this.room.cancel()) this.#owner.focus("messages");
        return true;
      case "composer.edit_last":
        this.#editLast();
        return true;
      case "message.retry":
        this.#retry();
        return true;
      case "item.open":
        if (!this.#messages.reload()) this.#showActions();
        return true;
      default:
        if (action.startsWith("message.") && action !== "message.search") this.#onMessage(action);
        else return this.#move(action);
        return true;
    }
  }

  #move(action: ActionId): boolean {
    const messages = this.#messages;
    const half = Math.max(1, Math.floor(messages.height / 2));
    const page = Math.max(1, messages.height - 1);
    switch (action) {
      case "cursor.down":
        messages.move(1);
        return true;
      case "cursor.up":
        messages.move(-1);
        return true;
      case "half.down":
        messages.scroll(half);
        return true;
      case "half.up":
        messages.scroll(-half);
        return true;
      case "page.down":
        messages.scroll(page);
        return true;
      case "page.up":
        messages.scroll(-page);
        return true;
      case "cursor.top":
        messages.toTop();
        return true;
      case "cursor.bottom":
        messages.toBottom();
        return true;
      default:
        return false;
    }
  }

  /** What the keys do now, the most important first. */
  hints(part: Part): Hint[] {
    const { keymap } = this.#host.keys;
    const key = (action: ActionId, text: string): Hint => ({
      keys: keymap.hint(action, part),
      text,
    });
    if (part === "composer") {
      if (this.#composer.isChoosing) {
        return [
          { keys: "Enter", text: t("insert") },
          { keys: "Up/Down", text: t("move") },
          { keys: "Esc", text: t("close") },
        ];
      }
      const { drafts } = this.#session;
      const { channel } = this.room;
      const editing = channel && drafts.edit(channel.id);
      const cancels = editing || (channel && drafts.draft(channel.id).reply);
      return [
        key("composer.send", editing ? t("save") : t("send")),
        key("composer.newline", t("new line")),
        key("composer.cancel", cancels ? t("cancel") : t("messages")),
      ];
    }
    if (this.room.loading?.failed) return [key("message.retry", t("try again"))];
    return [
      key("item.open", t("actions")),
      key("message.reply", t("reply")),
      key("focus.composer", t("write")),
    ];
  }

  // ----- files and messages ------------------------------------------------------------------

  /** Everybody in the channel sees that something was pinned. */
  askToPin(message: ChatMessage): void {
    if (!this.room.channel?.pinnable) {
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

  /** Files dropped on the terminal arrive as their paths, and a long text may be meant as one. */
  #pasteText(text: string): void {
    const { attachments } = this.room;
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
    this.#owner.focus("composer");
    work.catch((error: unknown) => {
      const text = describeError(error);
      if (text) this.#host.notify(text, "error");
      this.#host.redraw();
    });
  }

  async #pasteClipboard(): Promise<void> {
    const text = await this.room.attachments.paste();
    if (text !== null) this.paste(text);
    this.#host.redraw();
  }

  /** Whether files can be added now; says why not. */
  #mayAttach(): boolean {
    const { refusal } = this.room.attachments;
    if (refusal !== null) this.#host.notify(refusal, "warning");
    return refusal === null;
  }

  #chooseFile(): void {
    const { attachments } = this.room;
    if (!this.#mayAttach()) return;
    const picker = new FilePicker(this.#host, (path) => this.#attach(attachments.add([path])));
    this.#host.push(picker);
  }

  #showFiles(at?: Point): void {
    const { attachments } = this.room;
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

  /** Everything that can be done with a message, and why some of it cannot. */
  #actionsFor(message: ChatMessage): MenuItem[] {
    const session = this.#session;
    const { channel } = this.room;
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
        run: () => this.#owner.showProfile(message.author.id),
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
        run: () => this.askToPin(message),
      },
      {
        text: t("Mark as unread from here"),
        action: "message.mark_unread",
        run: () => this.room.markUnread(message),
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
    const action = "message.use";
    const hasPoll = message.poll !== null && !isOver(message.poll, Date.now());
    if (hasPoll) items.push({ text: t("Vote"), action, run: () => vote(this.#host, message) });
    if (controlsOf(message.components).length > 0) {
      items.push({
        text: t("Use its buttons and menus"),
        ...(!hasPoll && { action }),
        run: () => useControls(this.#host, this.room, message),
      });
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
    if (thread) this.#owner.openThread(thread.id);
  }

  #showActions(at?: Point): void {
    const message = this.#messages.selected;
    if (!message) return;
    const title = t("Message from {name}", { name: message.authorName });
    this.#host.push(new Menu(this.#host, title, this.#actionsFor(message), at));
  }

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
    const quick = this.room.channel?.reactable ? this.#session.recentEmoji : [];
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
      case "vote":
        return vote(this.#host, message, target.answerId);
      case "control":
        return useControl(this.#host, this.room, message, target.customId);
      case "person":
        return this.#owner.showProfile(target.userId);
    }
  }

  /** Run an action's key without the menu. */
  #onMessage(action: ActionId): void {
    if (this.#messages.reload()) return;
    const message = this.#messages.selected;
    const item = message && this.#actionsFor(message).find((other) => other.action === action);
    if (!item) {
      if (action === "message.use") {
        this.#host.notify(t("It has no poll, buttons or menus."), "info");
      }
      return;
    }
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
    if (session.drafts.edit(message.channelId)) this.room.cancel();
    const preview = truncate(quoteOf(message, this.#markdown(message)), 200);
    const reply = { messageId: message.id, author: message.authorName, preview };
    session.drafts.reply(message.channelId, reply);
    this.#owner.focus("composer");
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
      groups: this.room.channel?.reactable ? this.room.emojis() : null,
      pick: (emoji) => session.react(message, emoji),
    });
    this.#host.push(picker);
  }

  #edit(message: ChatMessage): void {
    this.#session.edit(message);
    this.#owner.focus("composer");
  }

  #editLast(): void {
    const session = this.#session;
    const last = this.room.history.messages.findLast(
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
    const { channel, history } = this.room;
    if (!channel) return;
    const submit = (): void => {
      if (!session.drafts.edit(channel.id)) this.#messages.toBottom();
      this.room.submit();
    };
    switch (this.room.obstacle()) {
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

  // ----- painting ----------------------------------------------------------------------------

  /** Everything below the title. `focused` is the part with the keyboard. */
  paint(canvas: Canvas, area: Rect, focused: Part | null, isLow: boolean): void {
    const boxHeight = this.#composer.heightFor(area, isLow);
    const statusRows = this.#status() || !isLow ? 1 : 0;
    const box = { ...area, y: area.y + area.h - boxHeight, h: boxHeight };
    const list = { ...area, h: area.h - boxHeight - statusRows };
    this.#messages.paint(canvas, list, focused === "messages");
    // Painting decides whether something was missed, so ask again.
    this.#paintStatus(canvas, { ...area, y: box.y - 1, h: 1 }, statusRows > 0);
    this.#composer.paint(canvas, box, focused === "composer");
  }

  /** The line over the text box: the most important of what there is to say. */
  #status(): { text: string; color: "error" | "accent" | "muted" } | null {
    const { connection } = this.#host.session;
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
    const names = this.room.typing.map(({ name }) => name);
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
