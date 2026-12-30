/** Finding messages in a server or conversation. */
import { t, tn } from "../../core/i18n.ts";
import { fold, truncate, width, wrapWords } from "../../core/text.ts";
import type { ChatMessage } from "../../engine/generated/ChatMessage.ts";
import type { SearchOrder } from "../../engine/generated/SearchOrder.ts";
import { filterAt, FILTERS, HAS } from "../../session/query.ts";
import type { Canvas, Rect } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { FoundList } from "../panes/found.ts";
import { channelLabel, paintTitle } from "../parts.ts";

/** Where the search sends the user. */
export interface Destination {
  goTo(channelId: string, messageId: string, reply: boolean): void;
}

const MAX_SUGGESTIONS = 8;

/** Kept while Tcord runs, so that the results are there again after looking at one. */
export class SearchView implements Layer {
  readonly #host: Host;
  readonly #destination: Destination;
  readonly #input = new TextInput();
  readonly #list: FoundList;
  /** The keyboard is in the results, not in the text. */
  #isInList = false;
  /** The suggestion that Tab writes. */
  #suggested = 0;

  constructor(host: Host, destination: Destination) {
    this.#host = host;
    this.#destination = destination;
    this.#list = new FoundList(host);
  }

  get #search() {
    return this.#host.session.search;
  }

  /** Before it is shown: results of another server are gone. */
  prepare(): void {
    const { channel } = this.#host.session.main;
    if (channel) this.#search.enter(channel);
    this.#input.set(this.#search.text);
    this.#isInList = this.#search.found.messages.length > 0;
    if (!this.#isInList) this.#list.reset();
  }

  // ----- suggestions -------------------------------------------------------------------------

  /** What can stand after the filter that is being typed. */
  #suggestions(): string[] {
    const at = filterAt(this.#input.text, this.#input.cursor);
    const { view, main } = this.#host.session;
    const { channel, completer } = main;
    if (!at || !channel) return [];
    const typed = fold(at.typed.replace(/^[@#]/, ""));
    const fits = (name: string): boolean => fold(name).startsWith(typed) && fold(name) !== typed;
    switch (at.filter) {
      case "from":
      case "mentions": {
        const names = completer.people(typed).map(({ name }) => name);
        return [...(fits("me") ? ["me"] : []), ...names].slice(0, MAX_SUGGESTIONS);
      }
      case "in":
        return (channel.guildId === null ? [] : view.channels(channel.guildId))
          .filter(({ kind, title }) => kind !== "category" && fits(title))
          .map(({ title }) => title)
          .slice(0, MAX_SUGGESTIONS);
      case "has":
        return Object.keys(HAS).filter(fits);
      case "before":
      case "after":
      case "on":
        return ["today", "yesterday"].filter(fits);
      case "pinned":
        return ["true", "false"].filter(fits);
    }
  }

  #complete(value: string): void {
    const at = filterAt(this.#input.text, this.#input.cursor);
    if (!at) return;
    const { text, cursor } = this.#input;
    const written = `${/\s/.test(value) ? `"${value}"` : value} `;
    this.#input.set(
      text.slice(0, at.start) + written + text.slice(cursor),
      at.start + written.length,
    );
    this.#suggested = 0;
  }

  // ----- keys --------------------------------------------------------------------------------

  key(key: Key): void {
    if (this.#isInList) this.#listKey(key);
    else this.#inputKey(key);
  }

  #inputKey(key: Key): void {
    const suggestions = this.#suggestions();
    switch (key) {
      case "escape":
        return this.#close();
      case "enter":
        this.#list.reset();
        void this.#search.start(this.#input.text).then(() => {
          // Whoever goes on typing keeps the text.
          this.#isInList ||= this.#search.found.messages.length > 0;
          this.#host.redraw();
        });
        return;
      case "tab": {
        const value = suggestions[this.#suggested % Math.max(1, suggestions.length)];
        if (value !== undefined) this.#complete(value);
        else this.#isInList = this.#search.found.messages.length > 0;
        return;
      }
      case "down":
        if (suggestions.length > 0) this.#suggested = (this.#suggested + 1) % suggestions.length;
        else this.#isInList = this.#search.found.messages.length > 0;
        return;
      case "up":
        if (suggestions.length > 0) {
          this.#suggested = (this.#suggested + suggestions.length - 1) % suggestions.length;
        }
        return;
      default:
        this.#suggested = 0;
        this.#input.key(key);
    }
  }

  #listKey(key: Key): void {
    const action = this.#host.keys.read(key, "messages");
    if (action !== null && action !== "more" && this.#list.run(action)) return;
    const { marked } = this.#list;
    switch (action) {
      case "item.open":
      case "message.reply":
        if (marked) this.#open(marked, action === "message.reply");
        return;
      case "focus.next":
      case "focus.prev":
      case "focus.composer":
      case "message.search":
      case "app.search":
        this.#isInList = false;
        return;
      case "item.back":
        return this.#close();
      default:
        if (key === "O") this.#search.turnOrder();
    }
  }

  paste(text: string): void {
    this.#isInList = false;
    this.#input.insert(text);
  }

  #open(message: ChatMessage, reply: boolean): void {
    this.#host.remove(this);
    this.#destination.goTo(message.channelId, message.id, reply);
  }

  #close(): void {
    this.#search.stop();
    this.#host.remove(this);
  }

  hints(): Hint[] {
    const close = { keys: "Esc", text: t("close") };
    if (this.#isInList) {
      return [
        { keys: "Enter", text: t("open") },
        { keys: "O", text: t("order") },
        { keys: "Tab", text: t("change the search") },
        close,
      ];
    }
    return [
      { keys: "Enter", text: t("search") },
      ...(this.#suggestions().length > 0 ? [{ keys: "Tab", text: t("complete") }] : []),
      close,
    ];
  }

  // ----- painting ----------------------------------------------------------------------------

  /** The server or conversation that is searched. */
  get #place(): string {
    const { view, main } = this.#host.session;
    const { channel } = main;
    if (!channel) return "";
    const guild = view.guilds.find(({ id }) => id === channel.guildId);
    return t("in {place}", { place: guild?.name ?? channelLabel(channel) });
  }

  paint(canvas: Canvas): void {
    const { area } = canvas;
    const { x, y, w } = area;
    canvas.fill(area, "surface");
    canvas.hit({ rect: area, click: () => {} });
    paintTitle(canvas, area, t("Search"), true, { about: "", right: this.#place });
    canvas.text(x + 2, y + 1, ">", this.#isInList ? "muted" : "accent", { bold: true });
    const line = { x: x + 4, y: y + 1, w: w - 6, h: 1 };
    this.#input.paint(canvas, line, !this.#isInList, t("words, or filters such as from:"), () => {
      this.#isInList = false;
    });
    this.#paintHelp(canvas, { x: x + 4, y: y + 2, w: w - 6, h: 1 });
    canvas.rule(x, y + 3, w, canvas.glyphs.line, "border");
    this.#paintResults(canvas, { ...area, y: y + 5, h: area.h - 7 });
    this.#paintState(canvas, { x: x + 2, y: y + area.h - 1, w: w - 4, h: 1 });
  }

  /** Below the text: what fits the filter being typed, or which filters there are. */
  #paintHelp(canvas: Canvas, line: Rect): void {
    const suggestions = this.#isInList ? [] : this.#suggestions();
    let { x } = line;
    const end = line.x + line.w;
    if (suggestions.length === 0) {
      const text = `${t("Filters")}  ${FILTERS.map((name) => `${name}:`).join("  ")}`;
      canvas.text(x, line.y, truncate(text, line.w), "muted");
      return;
    }
    suggestions.forEach((name, index) => {
      const rect = { x, y: line.y, w: width(name) + 2, h: 1 };
      if (rect.x + rect.w > end) return;
      const isNext = index === this.#suggested;
      if (isNext) canvas.fill(rect, "selection");
      else canvas.hover(rect);
      canvas.text(x + 1, line.y, name, isNext ? "text" : "accent", { bold: isNext });
      canvas.hit({ rect, click: () => this.#complete(name) });
      x += rect.w + 1;
    });
  }

  #paintResults(canvas: Canvas, rect: Rect): void {
    const search = this.#search;
    const { messages, hasMore } = search.found;
    if (messages.length > 0) {
      if (hasMore && this.#list.isNearEnd) queueMicrotask(() => void search.more());
      this.#list.paint(canvas, rect, messages, {
        focused: this.#isInList,
        withChannel: true,
        open: (message) => this.#open(message, false),
      });
      return;
    }
    const { state } = search;
    const { glyphs } = canvas;
    const say = (text: string, color: "muted" | "error"): void => {
      wrapWords(text, rect.w - 6).forEach((part, index) => {
        canvas.text(rect.x + 4, rect.y + index, part, color);
      });
    };
    switch (state.kind) {
      case "idle":
        return;
      case "running":
        return say(t("Searching…"), "muted");
      case "indexing":
        return say(
          t("Discord has not prepared the search here yet. Tcord asks again until it has."),
          "muted",
        );
      case "failed":
        return say(`${glyphs.warning} ${state.reason}`, "error");
      case "done":
        return say(t("Nothing was found."), "muted");
    }
  }

  #paintState(canvas: Canvas, line: Rect): void {
    const { found, order, state } = this.#search;
    if (found.messages.length === 0) return;
    if (found.fromCopy) {
      const count = tn("{n} message", "{n} messages", found.messages.length);
      const discord =
        state.kind === "failed"
          ? state.reason
          : state.kind === "indexing"
            ? t("Discord prepares its search…")
            : t("asking Discord…");
      const text = `${t("From the copy on this computer")}: ${count} ${canvas.glyphs.separator} ${discord}`;
      canvas.text(line.x, line.y, truncate(text, line.w), "mention");
      return;
    }
    if (state.kind !== "done") return;
    const names: Record<SearchOrder, string> = {
      newest: t("newest first"),
      oldest: t("oldest first"),
      relevant: t("best match first"),
    };
    const count = tn("{n} result", "{n} results", Math.max(found.total, found.messages.length));
    const { separator } = canvas.glyphs;
    const x = line.x + canvas.text(line.x, line.y, `${count} ${separator} `, "muted");
    const rect = { x, y: line.y, w: width(names[order]), h: 1 };
    canvas.text(x, line.y, names[order], canvas.isOver(rect) ? "accent" : "muted");
    canvas.hit({ rect, click: () => this.#search.turnOrder() });
  }
}
