/** Popups: a list of things to do, and a question. */
import { t } from "../core/i18n.ts";
import { truncate, width, wrapWords } from "../core/text.ts";
import type { Canvas, Point, Rect } from "./canvas.ts";
import type { ActionId } from "./keymap/actions.ts";
import type { Key } from "./keymap/keys.ts";
import type { Hint, Host, Layer } from "./layer.ts";
import { paintMarker, scrollTo } from "./parts.ts";

export interface PopupOptions {
  /** For a click beside it. */
  close(): void;
  /** Beside this place instead of in the middle. */
  at?: Point | undefined;
}

/** A box over the screen with a title. Returns the area inside. */
export function paintPopup(
  canvas: Canvas,
  title: string,
  columns: number,
  rows: number,
  { close, at }: PopupOptions,
): Rect {
  const { x, y, w: width, h: height } = canvas.area;
  const w = Math.min(columns + 4, width);
  const h = Math.min(rows + 2, height);
  const rect = {
    x: at ? Math.min(at.x, x + width - w) : x + Math.floor((width - w) / 2),
    // Below the pointer, or above it where there is no room.
    y: at
      ? at.y + 1 + h <= y + height
        ? at.y + 1
        : Math.max(y, at.y - h)
      : y + Math.floor((height - h) / 2),
    w,
    h,
  };
  // Clicks beside it do nothing to what lies below.
  canvas.hit({ rect: canvas.area, click: close, menu: close, wheel: () => {} });
  canvas.hit({ rect, click: () => {}, menu: () => {} });
  canvas.fill(rect, "surface");
  canvas.box(rect, true, "accent");
  canvas.text(rect.x + 2, rect.y, ` ${truncate(title, w - 6)} `, "accent", { bold: true });
  return { x: rect.x + 2, y: rect.y + 1, w: w - 4, h: h - 2 };
}

export interface MenuItem {
  text: string;
  /** Its key runs the item right away. */
  action?: ActionId;
  /** On the right, such as a number. */
  note?: string;
  /** Why it cannot be done now. */
  blocked?: string | null;
  run(): void;
}

export class Menu implements Layer {
  readonly #host: Host;
  readonly #title: string;
  readonly #items: readonly MenuItem[];
  readonly #place: Point | undefined;
  #cursor: number;
  #top = 0;

  /** It opens beside `place`, where the mouse asked for it. */
  constructor(host: Host, title: string, items: readonly MenuItem[], place?: Point) {
    this.#place = place;
    this.#host = host;
    this.#title = title;
    this.#items = items;
    this.#cursor = Math.max(
      0,
      items.findIndex(({ blocked }) => !blocked),
    );
  }

  #keyFor({ action }: MenuItem): string {
    return action ? this.#host.keys.keymap.hint(action, "messages") : "";
  }

  key(key: Key): void {
    const action = this.#host.keys.read(key, "messages");
    const own = this.#items.find((item) => action !== null && item.action === action);
    if (own) return this.#run(own);
    const last = this.#items.length - 1;
    switch (action) {
      case "cursor.down":
        this.#cursor = this.#cursor === last ? 0 : this.#cursor + 1;
        return;
      case "cursor.up":
        this.#cursor = this.#cursor === 0 ? last : this.#cursor - 1;
        return;
      case "cursor.top":
        this.#cursor = 0;
        return;
      case "cursor.bottom":
        this.#cursor = last;
        return;
      case "item.open":
      case "cursor.right": {
        const item = this.#items[this.#cursor];
        if (item) this.#run(item);
        return;
      }
      case "item.back":
      case "cursor.left":
        this.#host.remove(this);
        return;
      default:
        return;
    }
  }

  #run(item: MenuItem): void {
    if (item.blocked) return this.#host.notify(item.blocked, "warning");
    this.#host.remove(this);
    item.run();
  }

  hints(): Hint[] {
    return [
      { keys: "Enter", text: t("run") },
      { keys: "Up/Down", text: t("move") },
      { keys: "Esc", text: t("close") },
    ];
  }

  paint(canvas: Canvas): void {
    const keys = Math.max(...this.#items.map((item) => width(this.#keyFor(item))));
    const rightOf = (item: MenuItem): string => item.blocked ?? item.note ?? "";
    const columns = Math.max(
      width(this.#title) + 4,
      ...this.#items.map((item) => keys + 6 + width(item.text) + width(rightOf(item))),
    );
    const inner = paintPopup(
      canvas,
      this.#title,
      Math.min(columns, canvas.area.w - 6),
      this.#items.length,
      { close: () => this.#host.remove(this), at: this.#place },
    );
    this.#top = scrollTo(this.#top, this.#cursor, this.#items.length, inner.h);
    canvas.clip(inner, () => {
      this.#items.slice(this.#top, this.#top + inner.h).forEach((item, index) => {
        const at = this.#top + index;
        const row = { x: inner.x, y: inner.y + index, w: inner.w, h: 1 };
        if (at === this.#cursor) paintMarker(canvas, row, true);
        else canvas.hover(row);
        const isBlocked = Boolean(item.blocked);
        canvas.text(row.x + 2, row.y, this.#keyFor(item), isBlocked ? "muted" : "accent", {
          bold: !isBlocked,
        });
        const left = row.x + 2 + keys + (keys > 0 ? 2 : 0);
        const right = row.x + row.w;
        canvas.text(left, row.y, truncate(item.text, right - left), isBlocked ? "muted" : "text");
        const note = rightOf(item);
        const room = right - left - width(item.text) - 1;
        if (note && room > 3) canvas.textRight(right, row.y, truncate(note, room), "muted");
        canvas.hit({ rect: row, click: () => this.#run(item) });
      });
    });
  }
}

export interface Question {
  title: string;
  text: string;
  /** What `Enter` does, such as "Delete". */
  yes: string;
  run(): void;
}

export class Confirm implements Layer {
  readonly #host: Host;
  readonly #question: Question;

  constructor(host: Host, question: Question) {
    this.#host = host;
    this.#question = question;
  }

  key(key: Key): void {
    if (key !== "enter" && key !== "escape") return;
    this.#host.remove(this);
    if (key === "enter") this.#question.run();
  }

  hints(): Hint[] {
    return [
      { keys: "Enter", text: this.#question.yes },
      { keys: "Esc", text: t("cancel") },
    ];
  }

  paint(canvas: Canvas): void {
    const { title, text, yes } = this.#question;
    const columns = Math.min(54, canvas.area.w - 6);
    const lines = text.split("\n").flatMap((line) => wrapWords(line, columns));
    const inner = paintPopup(canvas, title, columns, lines.length + 3, {
      close: () => this.#host.remove(this),
    });
    canvas.clip(inner, () => {
      lines.forEach((line, index) => canvas.text(inner.x, inner.y + index, line, "text"));
      const y = inner.y + inner.h - 1;
      const accept = `[ ${yes}  Enter ]`;
      const cancel = `[ ${t("Cancel")}  Esc ]`;
      const right = canvas.textRight(inner.x + inner.w, y, accept, "accent", { bold: true });
      const left = canvas.textRight(right - 2, y, cancel, "text");
      canvas.hit({ rect: { x: right, y, w: width(accept), h: 1 }, click: () => this.key("enter") });
      canvas.hit({ rect: { x: left, y, w: width(cancel), h: 1 }, click: () => this.key("escape") });
    });
  }
}
