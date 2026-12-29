/** Every key, read from the keymap that is in use. */
import { t } from "../../core/i18n.ts";
import { fold, truncate, width } from "../../core/text.ts";
import type { Canvas } from "../canvas.ts";
import { TextInput } from "../input.ts";
import { ACTION_IDS, ACTIONS, type Scope } from "../keymap/actions.ts";
import { displaySequence, type Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { paintTitle } from "../parts.ts";

const SCOPES: readonly Scope[] = ["messages", "composer", "channels", "panes", "everywhere"];

const scopeName = (scope: Scope): string =>
  ({
    messages: t("In the messages"),
    composer: t("While writing"),
    channels: t("In the channel list"),
    panes: t("In every pane"),
    everywhere: t("Everywhere; keys with Ctrl, Alt or F also while writing"),
  })[scope];

type Row = { heading: string } | { keys: string; text: string } | null;

export class Help implements Layer {
  readonly #host: Host;
  readonly #filter = new TextInput();
  #top = 0;
  #height = 1;

  constructor(host: Host) {
    this.#host = host;
  }

  get #rows(): Row[] {
    const { keymap } = this.#host.keys;
    const wanted = fold(this.#filter.text.trim());
    return SCOPES.flatMap((scope): Row[] => {
      const rows = ACTION_IDS.filter((id) => ACTIONS[id].scope === scope)
        .map((id) => ({
          keys: keymap.keys(id).map(displaySequence).join(", "),
          text: t(ACTIONS[id].text),
        }))
        .filter(({ keys, text }) => keys && (!wanted || fold(`${keys} ${text}`).includes(wanted)));
      return rows.length > 0 ? [{ heading: scopeName(scope) }, ...rows, null] : [];
    });
  }

  key(key: Key): void {
    switch (key) {
      case "escape":
      case "f1":
        this.#host.remove(this);
        return;
      case "down":
        this.#top += 1;
        return;
      case "up":
        this.#top -= 1;
        return;
      case "pagedown":
        this.#top += this.#height - 1;
        return;
      case "pageup":
        this.#top -= this.#height - 1;
        return;
      default:
        if (this.#filter.key(key)) this.#top = 0;
    }
  }

  paste(text: string): void {
    this.#filter.insert(text);
  }

  hints(): Hint[] {
    return [
      { keys: "Up/Down", text: t("scroll") },
      { keys: "Esc", text: t("close") },
    ];
  }

  paint(canvas: Canvas): void {
    const { area } = canvas;
    const { settings } = this.#host;
    canvas.hit({ rect: area, click: () => {}, wheel: (direction) => (this.#top += 3 * direction) });
    canvas.fill(area, "surface");
    paintTitle(canvas, area, t("Keyboard shortcuts"), true, {
      about: t("preset: {preset}", { preset: settings.navigation.preset }),
    });
    const input = { x: area.x + 3, y: area.y + 1, w: area.w - 6, h: 1 };
    this.#filter.paint(canvas, input, true, t("type to search keys and actions"));
    const rows = this.#rows;
    const list = { ...area, y: area.y + 3, h: area.h - 5 };
    this.#height = list.h;
    this.#top = Math.max(0, Math.min(this.#top, rows.length - list.h));
    const keysWidth = Math.min(
      Math.floor(area.w / 2),
      Math.max(0, ...rows.map((row) => (row && "keys" in row ? width(row.keys) : 0))),
    );
    canvas.clip(list, () => {
      if (rows.length === 0) canvas.text(area.x + 3, list.y, t("Nothing matches."), "muted");
      rows.slice(this.#top, this.#top + list.h).forEach((row, index) => {
        const y = list.y + index;
        if (!row) return;
        if ("heading" in row) {
          canvas.text(area.x + 3, y, truncate(row.heading, area.w - 4), "text", { bold: true });
          return;
        }
        canvas.text(area.x + 5, y, truncate(row.keys, keysWidth), "accent");
        const x = area.x + 7 + keysWidth;
        canvas.text(x, y, truncate(row.text, area.w - x), "text");
      });
    });
    this.#paintIcons(canvas, area.y + area.h - 1);
  }

  /** Fonts differ: here the user sees whether the icons work. */
  #paintIcons(canvas: Canvas, y: number): void {
    const { text, voice, forum, locked, attachment, draft } = canvas.glyphs;
    const icons = [text, voice, forum, locked, attachment, draft].join(" ");
    const { ascii_only } = this.#host.settings.appearance;
    const hint = ascii_only ? "" : t("If these are boxes, change the icons in the settings.");
    canvas.text(canvas.area.x + 3, y, `${t("Icons:")} ${icons}   ${hint}`, "muted");
  }
}
