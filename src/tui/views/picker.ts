/** Go to a channel, person or server, or run a command, by typing a part of its name. */
import { t } from "../../core/i18n.ts";
import { fold, fuzzy, truncate, width } from "../../core/text.ts";
import type { ChannelItem } from "../../engine/generated/ChannelItem.ts";
import { hasNews, inOrder } from "../../session/places.ts";
import type { Canvas } from "../canvas.ts";
import { TextInput } from "../input.ts";
import { ACTION_IDS, ACTIONS, type ActionId } from "../keymap/actions.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { paintPopup } from "../menu.ts";
import { channelLabel, isForum, isThread, paintBadge, paintMarker, scrollTo } from "../parts.ts";

/** What can be opened, by the character that asks for it alone. */
type Kind = "@" | "#" | "*" | ">";

interface Entry {
  kind: Kind;
  label: string;
  /** Where it is, or its key. */
  note: string;
  unread: boolean;
  mentions: number;
  /** It waits for the user, or they were there lately. */
  isNear: boolean;
  /** For searching: other names, and what the user sees. */
  aliases: string;
  foldedLabel: string;
  foldedNote: string;
  run(): void;
}

/** Where the picker sends the user. */
export interface Destination {
  open(item: ChannelItem): void;
  showServer(guildId: string): void;
}

const isKind = (text: string): text is Kind => ["@", "#", "*", ">"].includes(text);
/** They need the pane or list that the picker covers. */
const NOT_COMMANDS =
  /^(cursor|half|page|item|composer)\.|^app\.(switcher|palette|leader)$|^message\.search$/;
const COLUMNS = 72;
const ROWS = 14;

export class Picker implements Layer {
  readonly #host: Host;
  readonly #input = new TextInput();
  readonly #entries: Entry[];
  #matches: Entry[] = [];
  #cursor = 0;
  #top = 0;

  constructor(host: Host, destination: Destination, start = "") {
    this.#host = host;
    this.#entries = [...this.#places(destination), ...this.#commands()];
    this.#input.set(start);
    this.#search();
  }

  /** What waits first, then where the user was, then everything else. */
  #places(destination: Destination): Entry[] {
    const { view, main, recent } = this.#host.session;
    const guilds = new Map(view.guilds.map((guild) => [guild.id, guild.name]));
    const all = [null, ...guilds.keys()].flatMap((place) => view.channels(place));
    const byId = new Map(all.map((item) => [item.id, item]));
    const channels = all.filter(
      ({ kind, accessible, readable, joined }) =>
        accessible && (readable || isForum(kind)) && (!isThread(kind) || joined),
    );
    const nameOf = (item: ChannelItem): string => `${item.guildId} ${item.title}`;
    const seen = new Set<string>();
    const twins = new Set<string>();
    for (const name of channels.map(nameOf)) (seen.has(name) ? twins : seen).add(name);
    /** The server; first the channel of a thread, or the category of one of several namesakes. */
    const noteOf = (item: ChannelItem): string => {
      if (item.guildId === null) return t("direct message");
      const guild = guilds.get(item.guildId) ?? "";
      const above = byId.get(item.parentId ?? "");
      if (!above || (!isThread(item.kind) && !twins.has(nameOf(item)))) return guild;
      const place = above.kind === "category" ? above.title : channelLabel(above);
      return `${place} ${this.#host.glyphs.separator} ${guild}`;
    };
    const waiting = inOrder(view.unread, main.channel?.guildId ?? null)
      .map(({ id }) => id)
      .filter((id) => id !== main.channel?.id);
    const order = new Map([...waiting, ...recent].toReversed().map((id, index) => [id, index]));
    const rank = ({ id }: ChannelItem): number => order.get(id) ?? -1;
    return [
      ...channels
        .toSorted((one, other) => rank(other) - rank(one))
        .map((item) =>
          entry({
            kind: item.guildId === null ? "@" : "#",
            label: item.guildId === null ? `@${channelLabel(item)}` : channelLabel(item),
            note: noteOf(item),
            aliases: item.recipients.map(({ username }) => username).join(" "),
            isNear: order.has(item.id),
            unread: hasNews(item),
            mentions: item.mentions,
            run: () => destination.open(item),
          }),
        ),
      ...view.guilds.map((guild) =>
        entry({
          kind: "*",
          label: guild.name,
          note: t("server"),
          aliases: "",
          isNear: false,
          unread: guild.unread,
          mentions: guild.mentions,
          run: () => destination.showServer(guild.id),
        }),
      ),
    ];
  }

  #commands(): Entry[] {
    const { keymap } = this.#host.keys;
    return ACTION_IDS.filter((id) => !NOT_COMMANDS.test(id)).map((id: ActionId) =>
      entry({
        kind: ">",
        label: t(ACTIONS[id].text),
        note: keymap.hint(id, "messages"),
        aliases: "",
        isNear: false,
        unread: false,
        mentions: 0,
        run: () => this.#host.run(id),
      }),
    );
  }

  #search(): void {
    const { text } = this.#input;
    const kind = isKind(text.charAt(0)) ? (text.charAt(0) as Kind) : null;
    const words = fold(kind ? text.slice(1) : text)
      .split(/\s+/)
      .filter(Boolean);
    this.#cursor = 0;
    this.#top = 0;
    const candidates = this.#entries.filter((other) =>
      kind ? other.kind === kind : other.kind !== ">" || words.length > 0,
    );
    if (words.length === 0) {
      this.#matches = candidates;
      return;
    }
    const scoreOf = ({ foldedLabel, foldedNote, aliases, kind: own }: Entry): number => {
      let score = 0;
      for (const word of words) {
        // The name counts more than the server it is on; commands have no place.
        const name = Math.max(fuzzy(word, foldedLabel), aliases ? fuzzy(word, aliases) : 0);
        const found = 2 * name || (own === ">" ? 0 : fuzzy(word, foldedNote));
        if (found === 0) return 0;
        score += found;
      }
      return score;
    };
    this.#matches = candidates
      .map((other) => ({ other, score: scoreOf(other) }))
      .filter(({ score }) => score > 0)
      // What waits and what was visited comes before others that match as well.
      .sort(
        (one, two) =>
          two.score - one.score ||
          Number(two.other.isNear) - Number(one.other.isNear) ||
          one.other.label.length - two.other.label.length,
      )
      .map(({ other }) => other);
  }

  key(key: Key): void {
    const last = this.#matches.length - 1;
    switch (key) {
      case "escape":
        this.#host.remove(this);
        return;
      case "enter":
        this.#run(this.#matches[this.#cursor]);
        return;
      case "down":
      case "tab":
        this.#cursor = this.#cursor >= last ? 0 : this.#cursor + 1;
        return;
      case "up":
      case "shift+tab":
        this.#cursor = this.#cursor <= 0 ? Math.max(0, last) : this.#cursor - 1;
        return;
      case "pagedown":
        this.#cursor = Math.max(0, Math.min(last, this.#cursor + ROWS));
        return;
      case "pageup":
        this.#cursor = Math.max(0, this.#cursor - ROWS);
        return;
      default: {
        const before = this.#input.text;
        this.#input.key(key);
        if (this.#input.text !== before) this.#search();
      }
    }
  }

  paste(text: string): void {
    this.#input.insert(text);
    this.#search();
  }

  #run(picked: Entry | undefined): void {
    if (!picked) return;
    this.#host.remove(this);
    picked.run();
  }

  hints(): Hint[] {
    return [
      { keys: "Enter", text: t("open") },
      { keys: "Up/Down", text: t("move") },
      { keys: "Esc", text: t("close") },
    ];
  }

  paint(canvas: Canvas): void {
    const rows = Math.min(ROWS, canvas.area.h - 7);
    const isCommands = this.#input.text.startsWith(">");
    const title = isCommands ? t("Commands") : t("Go to");
    const inner = paintPopup(canvas, title, COLUMNS, rows + 4, {
      close: () => this.#host.remove(this),
    });
    canvas.clip(inner, () => {
      const { x, y, w } = inner;
      this.#input.paint(canvas, { x: x + 1, y, w: w - 2, h: 1 }, true, t("type a name"));
      canvas.rule(x, y + 1, w, canvas.glyphs.line, "border");
      this.#paintMatches(canvas, x, y + 2, w, rows);
      const prefixes = [
        `@ ${t("people")}`,
        `# ${t("channels")}`,
        `* ${t("servers")}`,
        `> ${t("commands")}`,
      ];
      canvas.text(x + 1, y + rows + 3, truncate(prefixes.join("   "), w - 1), "muted");
    });
  }

  #paintMatches(canvas: Canvas, x: number, y: number, w: number, rows: number): void {
    if (this.#matches.length === 0) canvas.text(x + 1, y, t("Nothing matches."), "muted");
    this.#top = scrollTo(this.#top, this.#cursor, this.#matches.length, rows);
    canvas.hit({
      rect: { x, y, w, h: rows },
      wheel: (direction) => {
        const last = this.#matches.length - 1;
        this.#cursor = Math.max(0, Math.min(last, this.#cursor + direction));
      },
    });
    this.#matches.slice(this.#top, this.#top + rows).forEach((match, index) => {
      const row = { x, y: y + index, w, h: 1 };
      if (this.#top + index === this.#cursor) paintMarker(canvas, row, true);
      else canvas.hover(row);
      paintBadge(canvas, x + 1, row.y, match);
      const note = truncate(match.note, Math.floor(w / 3));
      const room = w - 6 - width(note) - 2;
      const bold = match.unread || match.mentions > 0;
      canvas.text(x + 5, row.y, truncate(match.label, room), "text", { bold });
      canvas.textRight(x + w - 1, row.y, note, "muted");
      canvas.hit({ rect: row, click: () => this.#run(match) });
    });
  }
}

const entry = (fields: Omit<Entry, "foldedLabel" | "foldedNote">): Entry => ({
  ...fields,
  aliases: fold(fields.aliases),
  foldedLabel: fold(fields.label),
  foldedNote: fold(fields.note),
});
