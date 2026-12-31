/** The people of the open channel. */
import { fromNumber, readable } from "../../core/color.ts";
import { t } from "../../core/i18n.ts";
import { truncate, width } from "../../core/text.ts";
import type { MemberRow } from "../../engine/generated/MemberRow.ts";
import { activityText, statusMark, statusText } from "../../render/profile.ts";
import type { Canvas, Point, Rect } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { ActionId } from "../keymap/actions.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host } from "../layer.ts";
import { Menu } from "../menu.ts";
import { paintMarker, paintTitle, scrollTo } from "../parts.ts";
import type { Panel } from "./panel.ts";

type Person = Extract<MemberRow, { type: "member" }>;

export interface MembersOwner {
  focus(): void;
  close(): void;
  showProfile(userId: string): void;
  mention(person: { id: string; name: string }): void;
  /** Go to the conversation with them. */
  write(userId: string): void;
}

export class MembersPane implements Panel {
  readonly kind = "members";
  readonly #host: Host;
  readonly #owner: MembersOwner;
  #channelId = "";
  /** The marked row, and who was there: people come and go above them. */
  #cursor = 1;
  #marked: string | null = null;
  #top = 0;
  #height = 1;
  #total = 0;
  /** Looks for somebody by name instead of showing everybody. */
  #filter: TextInput | null = null;

  constructor(host: Host, owner: MembersOwner) {
    this.#host = host;
    this.#owner = owner;
  }

  /** Who fits the filter, also people who are not on screen. */
  #found(): Person[] {
    const { main, view } = this.#host.session;
    return main.completer.people(this.#filter?.text ?? "").map(({ id, name, username, color }) => ({
      type: "member",
      id,
      name,
      username: username ?? "",
      color,
      bot: false,
      presence: view.presence(id),
    }));
  }

  get #person(): Person | null {
    if (this.#filter) return this.#found()[this.#cursor] ?? null;
    const row = this.#host.session.members.row(this.#channelId, this.#cursor);
    return row?.type === "member" ? row : null;
  }

  // ----- keys --------------------------------------------------------------------------------

  key(key: Key): boolean {
    if (this.#filter) return this.#filterKey(this.#filter, key);
    switch (key) {
      case "/":
        this.#filter = new TextInput();
        this.#cursor = 0;
        this.#top = 0;
        return true;
      case "m":
      case "w": {
        const person = this.#person;
        if (!person) return true;
        if (key === "m") this.#owner.mention(person);
        else this.#owner.write(person.id);
        return true;
      }
      default:
        return false;
    }
  }

  #filterKey(filter: TextInput, key: Key): boolean {
    switch (key) {
      case "escape":
        this.#endFilter();
        return true;
      case "enter": {
        const person = this.#person;
        if (person) this.#owner.showProfile(person.id);
        return true;
      }
      case "down":
        this.#move(1);
        return true;
      case "up":
        this.#move(-1);
        return true;
      default: {
        // The keys that work everywhere work here too; the text box's own do not.
        const action = this.#host.keys.keymap.find([key], "composer");
        if (action && action !== "more" && !action.startsWith("composer.")) return false;
        const before = filter.text;
        filter.key(key);
        if (filter.text !== before) this.#cursor = 0;
        return true;
      }
    }
  }

  #endFilter(): void {
    this.#filter = null;
    this.#cursor = 1;
    this.#marked = null;
    this.#top = 0;
  }

  paste(text: string): boolean {
    this.#filter?.insert(text);
    return this.#filter !== null;
  }

  run(action: ActionId): boolean {
    const steps: Partial<Record<ActionId, number>> = {
      "cursor.down": 1,
      "cursor.up": -1,
      "cursor.top": -Infinity,
      "cursor.bottom": Infinity,
      "half.down": Math.ceil(this.#height / 2),
      "half.up": -Math.ceil(this.#height / 2),
      "page.down": this.#height,
      "page.up": -this.#height,
    };
    const by = steps[action];
    if (by !== undefined) this.#move(by);
    else if (action === "item.open") {
      const person = this.#person;
      if (person) this.#owner.showProfile(person.id);
    } else return false;
    return true;
  }

  #move(by: number): void {
    const last = this.#total - 1;
    const to = Math.max(0, Math.min(last, this.#cursor + by));
    const isGroup = (index: number): boolean =>
      !this.#filter && this.#host.session.members.row(this.#channelId, index)?.type === "group";
    // Step over the names of groups.
    this.#cursor = isGroup(to) ? (by < 0 && to > 0 ? to - 1 : Math.min(last, to + 1)) : to;
    this.#marked = null;
  }

  hints(): Hint[] {
    if (this.#filter) {
      return [
        { keys: "Enter", text: t("profile") },
        { keys: "Esc", text: t("all members") },
      ];
    }
    return [
      { keys: "Enter", text: t("profile") },
      { keys: "m", text: t("mention") },
      { keys: "w", text: t("message") },
      { keys: "/", text: t("filter") },
      { keys: "Esc", text: t("close") },
    ];
  }

  // ----- painting ----------------------------------------------------------------------------

  paint(canvas: Canvas, rect: Rect, focused: boolean): void {
    const { session } = this.#host;
    const { channel } = session.main;
    if (!channel) return;
    if (channel.id !== this.#channelId) {
      this.#channelId = channel.id;
      this.#endFilter();
    }
    canvas.fill(rect, "surface");
    canvas.hit({ rect, click: () => this.#owner.focus() });
    let list = { ...rect, y: rect.y + 1, h: rect.h - 1 };
    if (this.#filter) {
      canvas.text(rect.x + 1, list.y, "/", "accent", { bold: true });
      const box = { x: rect.x + 3, y: list.y, w: rect.w - 4, h: 1 };
      this.#filter.paint(canvas, box, focused, t("filter"));
      list = { ...list, y: list.y + 1, h: list.h - 1 };
    }
    this.#height = Math.max(1, list.h);
    const { rows, members } = this.#filter ? this.#searched() : this.#listed(channel.id);
    const right = members > 0 ? String(members) : "";
    paintTitle(canvas, rect, t("Members"), focused, { right });
    canvas.hit({ rect: list, wheel: (direction) => this.#move(direction) });
    if (rows.length === 0) {
      const text = this.#filter ? t("Nothing matches.") : t("Loading…");
      canvas.text(rect.x + 2, list.y, text, "muted");
      return;
    }
    canvas.clip(list, () => {
      rows.forEach((row, index) => {
        const line = { x: rect.x, y: list.y + index, w: rect.w, h: 1 };
        this.#paintRow(canvas, line, row, this.#top + index, focused);
      });
    });
  }

  #searched(): { rows: MemberRow[]; members: number } {
    const found = this.#found();
    this.#total = found.length;
    this.#cursor = Math.max(0, Math.min(this.#cursor, found.length - 1));
    this.#top = scrollTo(this.#top, this.#cursor, found.length, this.#height);
    return { rows: found.slice(this.#top, this.#top + this.#height), members: found.length };
  }

  #listed(channelId: string): { rows: MemberRow[]; members: number } {
    const list = this.#host.session.members;
    const show = () => list.show(channelId, this.#top, this.#height);
    const before = this.#top;
    let view = show();
    this.#total = view.total;
    const at = view.rows.findIndex((row) => row.type === "member" && row.id === this.#marked);
    if (at >= 0) this.#cursor = this.#top + at;
    this.#cursor = Math.max(0, Math.min(this.#cursor, view.total - 1));
    this.#top = scrollTo(this.#top, this.#cursor, view.total, this.#height);
    // The name of the first group stands above whom the cursor can reach.
    if (this.#cursor <= 1) this.#top = 0;
    if (this.#top !== before) view = show();
    const marked = view.rows[this.#cursor - this.#top];
    this.#marked = marked?.type === "member" ? marked.id : null;
    return view;
  }

  #paintRow(canvas: Canvas, line: Rect, row: MemberRow, index: number, focused: boolean): void {
    const { x, y, w } = line;
    const { glyphs } = canvas;
    if (row.type === "group") {
      const names: Record<string, string> = { online: t("online"), offline: t("offline") };
      const name = (Object.hasOwn(names, row.id) && names[row.id]) || row.name;
      const label = `${name} ${glyphs.separator} ${row.count}`;
      canvas.text(x + 1, y, truncate(label, w - 2), "muted", { bold: true });
      return;
    }
    if (index === this.#cursor) paintMarker(canvas, line, focused);
    else canvas.hover(line);
    if (row.type === "missing") {
      canvas.text(x + 2, y, glyphs.loading.repeat(Math.min(12, w - 4)), "muted");
      return;
    }
    const { status, activities } = row.presence;
    const left = x + 2 + canvas.line(x + 2, y, [statusMark(status, glyphs)]) + 1;
    const right = x + w - 1;
    const color = row.color
      ? readable(fromNumber(row.color), canvas.theme.surface)
      : ("text" as const);
    const name = truncate(row.name, right - left);
    canvas.text(left, y, name, status === "offline" ? "muted" : color);
    const busy = activities[0];
    const words = status === "idle" || status === "dnd" ? statusText(status) : "";
    const note = row.bot ? t("bot") : busy ? activityText(busy) : words;
    const room = right - left - width(name) - 2;
    if (note && room > 4) {
      canvas.textRight(right, y, truncate(note.replaceAll("\n", " "), room), "muted");
    }
    canvas.hit({
      rect: line,
      click: () => {
        this.#cursor = index;
        this.#marked = row.id;
        this.#owner.focus();
        this.#owner.showProfile(row.id);
      },
      menu: (at) => this.#showMenu(row, at),
    });
  }

  #showMenu(person: Person, at: Point): void {
    const items = [
      { text: t("Profile"), run: () => this.#owner.showProfile(person.id) },
      { text: t("Mention"), run: () => this.#owner.mention(person) },
      { text: t("Message"), run: () => this.#owner.write(person.id) },
    ];
    this.#host.push(new Menu(this.#host, person.name, items, at));
  }
}
