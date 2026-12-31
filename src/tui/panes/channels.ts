/** The channels of one server, with what is unread anywhere on top. */
import { t } from "../../core/i18n.ts";
import { fold, fuzzy, truncate, width } from "../../core/text.ts";
import type { ChannelItem } from "../../engine/generated/ChannelItem.ts";
import { hasNews, inOrder } from "../../session/places.ts";
import { statusMark } from "../../render/profile.ts";
import type { Canvas, Point, Rect } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { Key } from "../keymap/keys.ts";
import type { Host } from "../layer.ts";
import {
  badge,
  channelIcon,
  channelLabel,
  isForum,
  isThread,
  paintBadge,
  paintMarker,
  paintTitle,
  scrollTo,
} from "../parts.ts";
import type { Place } from "./servers.ts";

type Row =
  | { kind: "label"; text: string }
  | { kind: "rule" }
  /** Unread, in any server. */
  | { kind: "news"; item: ChannelItem }
  | { kind: "category"; item: ChannelItem; isOpen: boolean }
  | { kind: "channel"; item: ChannelItem; depth: number }
  | { kind: "more"; forum: ChannelItem };

/** Where the next page of a forum begins; null when all posts are here. */
type NextPage = { archived: boolean; offset: number } | null;

const MAX_NEWS = 5;

/** Rows that can be marked have a name that survives changes of the list. */
function keyOf(row: Row): string | null {
  switch (row.kind) {
    case "label":
    case "rule":
      return null;
    case "news":
      return `news ${row.item.id}`;
    case "category":
    case "channel":
      return row.item.id;
    case "more":
      return `more ${row.forum.id}`;
  }
}

export class Channels {
  readonly #host: Host;
  readonly #open: (item: ChannelItem) => void;
  readonly #menu: (item: ChannelItem, at: Point) => void;
  /** The server whose channels are listed. */
  place: Place = null;
  #cursor: string | null = null;
  /** Where the cursor was, in case its row disappears. */
  #cursorAt = 0;
  #top = 0;
  #height = 1;
  /** Categories that are folded, and forums that are unfolded. */
  readonly #folded = new Set<string>();
  readonly #unfolded = new Set<string>();
  readonly #pages = new Map<string, NextPage>();
  readonly #loading = new Set<string>();
  /** What the list is filtered by, while the user does that. */
  filter: TextInput | null = null;

  /** `menu` is asked for with the right button. */
  constructor(
    host: Host,
    open: (item: ChannelItem) => void,
    menu: (item: ChannelItem, at: Point) => void,
  ) {
    this.#host = host;
    this.#open = open;
    this.#menu = menu;
  }

  /** List another server and mark its first channel, or `channelId`. */
  show(place: Place, channelId: string | null = null): void {
    this.filter = null;
    if (place !== this.place) this.#top = 0;
    this.place = place;
    this.#cursor = channelId;
    if (channelId !== null) return;
    const first = this.#rows.find((row) => row.kind === "channel");
    this.#cursor = first ? keyOf(first) : null;
  }

  // ----- rows --------------------------------------------------------------------------------

  /** Channels that can be opened with next and previous. */
  get readable(): ChannelItem[] {
    return this.#host.session.view
      .channels(this.place)
      .filter((item) => item.readable && item.accessible && !isThread(item.kind));
  }

  get #rows(): Row[] {
    const { session, settings } = this.#host;
    const { view } = session;
    const visible = view
      .channels(this.place)
      .filter((item) => item.accessible || settings.layout.show_inaccessible_channels);
    const wanted = fold(this.filter?.text.trim() ?? "");
    if (wanted) {
      return visible
        .filter((item) => item.kind !== "category")
        .map((item) => ({ item, score: fuzzy(wanted, fold(item.title)) }))
        .filter(({ score }) => score > 0)
        .sort((one, other) => other.score - one.score)
        .map(({ item }) => ({ kind: "channel", item, depth: 0 }));
    }
    const openId = this.#host.session.main.channel?.id;
    const rows: Row[] = [];
    // The open channel is being read.
    const news = inOrder(view.unread, this.place)
      .filter(({ id }) => id !== openId)
      .slice(0, MAX_NEWS);
    if (news.length > 0) {
      rows.push({ kind: "label", text: t("UNREAD") });
      rows.push(...news.map((item): Row => ({ kind: "news", item })), { kind: "rule" });
    }
    const matters = (item: ChannelItem): boolean => hasNews(item) || item.id === openId;
    /** Whether the category above is folded. */
    let isFolded = false;
    let forum: ChannelItem | null = null;
    const endForum = (): void => {
      if (forum && this.#unfolded.has(forum.id) && this.#pages.get(forum.id)) {
        rows.push({ kind: "more", forum });
      }
      forum = null;
    };
    for (const item of visible) {
      if (item.kind === "category") {
        endForum();
        isFolded = this.#folded.has(item.id);
        rows.push({ kind: "category", item, isOpen: !isFolded });
        continue;
      }
      if (isThread(item.kind)) {
        const isPost: boolean = forum !== null && item.parentId === (forum as ChannelItem).id;
        const isListed = isPost ? this.#unfolded.has(item.parentId ?? "") : item.joined;
        if (matters(item) || (isListed && !isFolded))
          rows.push({ kind: "channel", item, depth: 1 });
        continue;
      }
      endForum();
      if (isForum(item.kind)) forum = item;
      if (!isFolded || matters(item)) rows.push({ kind: "channel", item, depth: 0 });
    }
    endForum();
    return rows;
  }

  /** The marked row, or the nearest one if it is gone. */
  #at(rows: readonly Row[]): number {
    const at = this.#cursor === null ? -1 : rows.findIndex((row) => keyOf(row) === this.#cursor);
    if (at >= 0) return at;
    const nearest = [...rows.keys()]
      .filter((index) => keyOf(rows[index]!) !== null)
      .sort((one, other) => Math.abs(one - this.#cursorAt) - Math.abs(other - this.#cursorAt));
    return nearest[0] ?? -1;
  }

  /** The channel or category that is marked. */
  get marked(): ChannelItem | null {
    const rows = this.#rows;
    const row = rows[this.#at(rows)];
    return row && "item" in row ? row.item : null;
  }

  // ----- keys --------------------------------------------------------------------------------

  get height(): number {
    return this.#height;
  }

  move(by: number): void {
    const rows = this.#rows;
    const direction = Math.sign(by);
    let at = this.#at(rows);
    for (let steps = Math.abs(by); steps > 0; steps--) {
      let next = at + direction;
      while (rows[next] && keyOf(rows[next]!) === null) next += direction;
      if (!rows[next]) break;
      at = next;
    }
    const row = rows[at];
    this.#cursor = row ? keyOf(row) : null;
    this.#cursorAt = Math.max(0, at);
  }

  /** Open the marked row, or fold it. */
  activate(): void {
    const rows = this.#rows;
    const row = rows[this.#at(rows)];
    if (row) this.#activate(row);
  }

  #activate(row: Row): void {
    switch (row.kind) {
      case "news":
        this.#open(row.item);
        return;
      case "category":
        this.#fold(row.item, row.isOpen);
        return;
      case "more":
        void this.#loadPosts(row.forum);
        return;
      case "channel":
        if (isForum(row.item.kind) && row.item.accessible) {
          this.#fold(row.item, this.#unfolded.has(row.item.id));
        } else {
          this.filter = null;
          this.#cursor = row.item.id;
          this.#open(row.item);
        }
        return;
      default:
        return;
    }
  }

  #fold(item: ChannelItem, fold: boolean): void {
    if (isForum(item.kind)) {
      if (fold) this.#unfolded.delete(item.id);
      else {
        this.#unfolded.add(item.id);
        if (!this.#pages.has(item.id)) void this.#loadPosts(item);
      }
    } else if (fold) this.#folded.add(item.id);
    else this.#folded.delete(item.id);
  }

  /** Go left: fold what is open here. Returns false when there is nothing to fold. */
  collapse(): boolean {
    const rows = this.#rows;
    const row = rows[this.#at(rows)];
    const isOpen =
      (row?.kind === "category" && row.isOpen) ||
      (row?.kind === "channel" && this.#unfolded.has(row.item.id));
    if (isOpen) this.#fold(row.item, true);
    return isOpen;
  }

  /** First the active posts, then page by page the archived ones. */
  async #loadPosts(forum: ChannelItem): Promise<void> {
    if (this.#loading.has(forum.id)) return;
    const page = this.#pages.get(forum.id) ?? { archived: false, offset: 0 };
    this.#loading.add(forum.id);
    const next = await this.#host.session.loadThreads(forum.id, page.archived, page.offset);
    this.#loading.delete(forum.id);
    if (next !== null) this.#pages.set(forum.id, { archived: page.archived, offset: next });
    else this.#pages.set(forum.id, page.archived ? null : { archived: true, offset: 0 });
    this.#host.redraw();
  }

  /** Forget what belongs to an account. */
  reset(): void {
    this.show(null);
    this.#folded.clear();
    this.#unfolded.clear();
    this.#pages.clear();
  }

  startFilter(): void {
    this.filter = new TextInput();
    this.#cursor = null;
    this.#cursorAt = 0;
  }

  filterKey(key: Key): void {
    if (this.filter?.key(key)) {
      // The best match is on top.
      this.#cursor = null;
      this.#cursorAt = 0;
    }
  }

  // ----- painting ----------------------------------------------------------------------------

  paint(canvas: Canvas, rect: Rect, focused: boolean, isLow: boolean): void {
    canvas.fill(rect, "surface");
    const { view, connection } = this.#host.session;
    const guild = view.guilds.find(({ id }) => id === this.place);
    paintTitle(canvas, rect, guild?.name ?? t("Direct messages"), focused);
    let top = rect.y + 1;
    let bottom = rect.y + rect.h;
    if (this.filter) {
      canvas.text(rect.x + 1, top, "/", "accent", { bold: true });
      const box = { x: rect.x + 3, y: top, w: rect.w - 4, h: 1 };
      this.filter.paint(canvas, box, focused, t("filter"));
      top++;
    }
    const { user } = connection.auth;
    if (!isLow && user) {
      bottom -= 2;
      canvas.rule(rect.x, bottom, rect.w, canvas.glyphs.line, "border");
      const state = connection.offline ? t("offline") : t("online");
      const text = `${user.globalName ?? user.username} ${canvas.glyphs.separator} ${state}`;
      canvas.text(rect.x + 1, bottom + 1, truncate(text, rect.w - 2), "muted");
    }
    this.#height = bottom - top;
    const rows = this.#rows;
    const cursor = this.#at(rows);
    this.#cursorAt = Math.max(0, cursor);
    this.#top = scrollTo(this.#top, this.#cursorAt, rows.length, this.#height);
    // The label over the first row that can be marked.
    if (this.#top === 1) this.#top = 0;
    const list = { x: rect.x, y: top, w: rect.w, h: this.#height };
    canvas.clip(list, () => {
      if (rows.length === 0) {
        const text = this.filter ? t("Nothing matches.") : t("No channels here.");
        canvas.text(rect.x + 2, top, text, "muted");
      }
      canvas.hit({ rect: list, wheel: (direction) => this.move(direction) });
      rows.slice(this.#top, this.#top + this.#height).forEach((row, index) => {
        const line = { x: rect.x, y: top + index, w: rect.w, h: 1 };
        const isUseful = keyOf(row) !== null;
        if (this.#top + index === cursor) paintMarker(canvas, line, focused);
        else if (isUseful) canvas.hover(line);
        this.#paintRow(canvas, line, row);
        if (!isUseful) return;
        canvas.hit({
          rect: line,
          click: () => {
            this.#cursor = keyOf(row);
            this.#activate(row);
          },
          ...("item" in row && { menu: (at: Point) => this.#menu(row.item, at) }),
        });
      });
    });
  }

  #paintRow(canvas: Canvas, line: Rect, row: Row): void {
    const { glyphs } = canvas;
    const { x, y, w } = line;
    const right = x + w - 1;
    switch (row.kind) {
      case "label":
        canvas.text(x + 1, y, row.text, "muted", { bold: true });
        return;
      case "rule":
        canvas.rule(x + 1, y, w - 2, glyphs.dottedLine, "border");
        return;
      case "more": {
        const busy = this.#loading.has(row.forum.id);
        canvas.text(x + 5, y, busy ? t("Loading…") : t("Load more posts…"), "link");
        return;
      }
      case "category": {
        const mark = row.isOpen ? glyphs.expanded : glyphs.collapsed;
        canvas.text(x + 1, y, `${mark} ${truncate(row.item.title, w - 6)}`, "muted", {
          bold: true,
        });
        if (row.item.mutedHere) canvas.textRight(right, y, glyphs.muted, "muted");
        return;
      }
      case "news": {
        paintBadge(canvas, x + 1, y, row.item);
        const label = truncate(channelLabel(row.item), right - x - 5);
        const used = canvas.text(x + 5, y, label, "text", { bold: true });
        const guild = this.#host.session.view.guilds.find(({ id }) => id === row.item.guildId);
        const room = right - (x + 5 + used + 2);
        if (guild && guild.id !== this.place && room > 4) {
          canvas.text(x + 7 + used, y, truncate(guild.name, room), "muted");
        }
        return;
      }
      case "channel":
        this.#paintChannel(canvas, line, row.item, row.depth);
    }
  }

  #paintChannel(canvas: Canvas, line: Rect, item: ChannelItem, depth: number): void {
    const { session } = this.#host;
    const { glyphs } = canvas;
    const { x, y, w } = line;
    let right = x + w - 1;
    const isOpen = item.id === session.main.channel?.id;
    const isNews = hasNews(item);
    if (isNews) canvas.text(x + 1, y, glyphs.unread, "text", { bold: true });
    if (item.mentions > 0) {
      right = canvas.textRight(right, y, badge(item.mentions), "mention", { bold: true }) - 1;
    }
    if (item.mutedHere) right = canvas.textRight(right, y, glyphs.muted, "muted") - 1;
    if (session.drafts.has(item.id)) right = canvas.textRight(right, y, glyphs.draft, "accent") - 1;
    let left = x + 3 + 2 * depth;
    if (item.guildId !== null) {
      const unfolded = isForum(item.kind) && this.#unfolded.has(item.id);
      const icon = unfolded ? glyphs.expanded : channelIcon(item, glyphs);
      canvas.text(left, y, icon, "muted");
      left += width(icon) + 1;
    } else if (item.kind === "dm" && item.recipients[0]) {
      const { status } = session.view.presence(item.recipients[0].id);
      left += canvas.line(left, y, [statusMark(status, glyphs)]) + 1;
    }
    const title = item.title || t("Unnamed conversation");
    canvas.text(left, y, truncate(title, right - left), isNews || isOpen ? "text" : "muted", {
      bold: isNews,
      underline: isOpen,
    });
  }
}
