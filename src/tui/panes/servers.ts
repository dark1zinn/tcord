/** The list of servers, with the direct messages on top. */
import { t } from "../../core/i18n.ts";
import { truncate } from "../../core/text.ts";
import * as cdn from "../../render/cdn.ts";
import type { Canvas, Point, Rect } from "../canvas.ts";
import type { Host } from "../layer.ts";
import { paintBadge, paintMarker, paintTitle, scrollTo } from "../parts.ts";

/** Null stands for the direct messages. */
export type Place = string | null;

interface Entry {
  id: Place;
  name: string;
  icon: string | null;
  unread: boolean;
  mentions: number;
  muted: boolean;
  unavailable: boolean;
}

const ICON = { cols: 2, rows: 1 };

export class Servers {
  readonly #host: Host;
  readonly #open: (place: Place) => void;
  readonly #menu: (id: string, at: Point) => void;
  cursor: Place = null;
  #top = 0;
  #height = 1;

  /** `menu` is asked for with the right button. */
  constructor(host: Host, open: (place: Place) => void, menu: (id: string, at: Point) => void) {
    this.#host = host;
    this.#open = open;
    this.#menu = menu;
  }

  get #entries(): Entry[] {
    const { view } = this.#host.session;
    const direct = view.unread.filter(({ guildId }) => guildId === null);
    return [
      {
        id: null,
        name: t("Direct msgs"),
        icon: null,
        unread: direct.length > 0,
        mentions: direct.reduce((sum, { mentions }) => sum + mentions, 0),
        muted: false,
        unavailable: false,
      },
      ...view.guilds,
    ];
  }

  move(by: number): void {
    const entries = this.#entries;
    const at = entries.findIndex(({ id }) => id === this.cursor);
    const next = Math.max(0, Math.min(entries.length - 1, at + by));
    this.cursor = entries[next]?.id ?? null;
  }

  /** The server before or after `place`, around the ends. */
  neighbour(place: Place, direction: -1 | 1): Place {
    const entries = this.#entries;
    const at = entries.findIndex(({ id }) => id === place);
    return entries.at((at + direction) % entries.length)?.id ?? null;
  }

  get height(): number {
    return this.#height;
  }

  /** `listed` is the server whose channels are on screen. */
  paint(canvas: Canvas, rect: Rect, focused: boolean, listed: Place): void {
    const { pictures, settings, glyphs } = this.#host;
    canvas.fill(rect, "surface");
    paintTitle(canvas, rect, t("Servers"), focused);
    const entries = this.#entries;
    // Whoever left a server cannot have it marked.
    if (!entries.some(({ id }) => id === this.cursor)) this.cursor = listed;
    const cursor = entries.findIndex(({ id }) => id === this.cursor);
    this.#height = rect.h - 1;
    this.#top = scrollTo(this.#top, cursor, entries.length, this.#height);
    const icons = pictures.protocol === "kitty" && settings.appearance.show_images;
    canvas.clip({ ...rect, y: rect.y + 1, h: this.#height }, () => {
      canvas.hit({ rect, wheel: (direction) => this.move(direction) });
      entries.slice(this.#top, this.#top + this.#height).forEach((entry, index) => {
        const row = { x: rect.x, y: rect.y + 1 + index, w: rect.w, h: 1 };
        if (entry.id === this.cursor) paintMarker(canvas, row, focused);
        else canvas.hover(row);
        paintBadge(canvas, row.x + 1, row.y, entry);
        let x = row.x + 5;
        if (icons) {
          if (entry.id && entry.icon) {
            const remote = cdn.guildIcon(entry.id, entry.icon, pictures.cell.height);
            pictures.draw(canvas, { ...remote, ...ICON, fit: "cover" }, 0, x, row.y);
          }
          x += ICON.cols + 1;
        }
        const name = entry.unavailable ? `${entry.name} (${t("unavailable")})` : entry.name;
        const quiet = !entry.unread && entry.mentions === 0 && entry.id !== listed;
        let right = rect.x + rect.w - 1;
        if (entry.muted) right = canvas.textRight(right, row.y, glyphs.muted, "muted") - 1;
        canvas.text(x, row.y, truncate(name, right - x), quiet ? "muted" : "text", {
          bold: entry.unread || entry.mentions > 0,
          underline: entry.id === listed,
        });
        const { id } = entry;
        canvas.hit({
          rect: row,
          click: () => this.#open(id),
          ...(id !== null && { menu: (at: Point) => this.#menu(id, at) }),
        });
      });
    });
  }
}
