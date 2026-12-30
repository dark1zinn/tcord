/** Every setting. A change applies at once and is saved. */
import {
  getSetting,
  setting,
  SETTING_KEYS,
  type SettingKey,
  type SettingValue,
} from "../../core/config/settings.ts";
import { msg, t } from "../../core/i18n.ts";
import { fold, truncate, width } from "../../core/text.ts";
import type { Canvas } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { paintMarker, paintTitle, scrollTo } from "../parts.ts";

const NAMES: Record<SettingKey, string> = {
  "general.language": msg("Language"),
  "general.remember_session": msg("Remember me on this device"),
  "general.save_drafts": msg("Keep unsent messages on disk"),
  "general.keep_messages": msg("Copy of messages for search"),
  "general.resend": msg("Messages written while offline"),
  "general.resend_minutes": msg("Send them only within (minutes)"),
  "appearance.theme": msg("Theme"),
  "appearance.icons": msg("Icons"),
  "appearance.time_format": msg("Time format"),
  "appearance.show_timestamps": msg("Show timestamps"),
  "appearance.message_density": msg("Message density"),
  "appearance.ascii_only": msg("ASCII-only symbols"),
  "appearance.reduced_motion": msg("Reduce motion"),
  "appearance.image_protocol": msg("Image display"),
  "appearance.show_avatars": msg("Show avatars"),
  "appearance.show_images": msg("Show images, stickers and emoji"),
  "appearance.animate_media": msg("Animate the highlighted message"),
  "appearance.tmux_passthrough": msg("Let kitty images through tmux"),
  "notifications.alerts": msg("Mentions and direct messages"),
  "notifications.show_text": msg("Show the text of the message"),
  "layout.show_server_rail": msg("Show the server list"),
  "layout.show_channel_list": msg("Show the channel list"),
  "layout.channel_list_width": msg("Width of the channel list"),
  "layout.show_inaccessible_channels": msg("Show channels you can't access"),
  "navigation.preset": msg("Key preset"),
  "navigation.open_focus": msg("After opening a channel, go to"),
  "navigation.mouse": msg("Use the mouse"),
};

const SECTIONS: Record<string, string> = {
  general: msg("General"),
  appearance: msg("Appearance"),
  notifications: msg("Notifications"),
  layout: msg("Layout"),
  navigation: msg("Navigation"),
};

/** Values that are words. Others, such as the names of themes, are shown as they are. */
const VALUES: Record<string, string> = {
  auto: msg("Automatic"),
  true: msg("on"),
  false: msg("off"),
  off: msg("Off"),
  cozy: msg("Cozy"),
  compact: msg("Compact"),
  automatic: msg("Send when online"),
  manual: msg("Wait for me"),
  "24h": msg("24-hour"),
  "12h": msg("12-hour"),
  kitty: msg("Kitty graphics"),
  halfblock: msg("Half blocks"),
  bell: msg("Bell"),
  desktop: msg("Desktop"),
  standard: msg("Standard"),
  messages: msg("Messages"),
  composer: msg("Text box"),
  nerd: msg("Nerd Font"),
  unicode: msg("Plain symbols"),
  // Everybody finds their own language.
  en: "English",
  pt_BR: "Português (Brasil)",
  es: "Español",
};

/** What needs an explanation. */
const NOTES: Partial<Record<SettingKey, string>> = {
  "general.keep_messages": msg(
    "Plain text in a file only you can read. Turning it off or logging out deletes it.",
  ),
  "general.resend": msg("Those that were not sent stay in the channel, and you can send them."),
  "general.resend_minutes": msg("Older ones wait for you, so that nothing outdated is sent."),
  "general.save_drafts": msg("In a file that only you can read. Logging out deletes it."),
  "appearance.theme": msg("Automatic follows the background of your terminal."),
  "appearance.image_protocol": msg("`tcord doctor` says what your terminal can do."),
  "appearance.show_avatars": msg("Needs kitty graphics."),
  "appearance.tmux_passthrough": msg("Applies after a restart."),
  "notifications.alerts": msg("Not from muted places, nor for the channel you are looking at."),
  "notifications.show_text": msg("Without it, others who see your screen learn only who wrote."),
  "navigation.mouse": msg("While it is on, hold Shift to select text in your terminal."),
  "navigation.preset": msg("Single keys can be changed under [keymap] in the file."),
};

const show = (value: SettingValue): string => {
  const known = VALUES[String(value)];
  return known === undefined ? String(value) : t(known);
};

/** The value before or after the current one. */
function neighbour(key: SettingKey, value: SettingValue, direction: -1 | 1): SettingValue {
  const definition = setting(key);
  if (definition?.kind === "flag") return !value;
  if (definition?.kind === "range") {
    return Math.max(definition.min, Math.min(definition.max, Number(value) + direction));
  }
  const options = definition?.options ?? [];
  const at = options.indexOf(String(value));
  return options.at((at + direction) % options.length) ?? value;
}

type Row = { section: string } | { key: SettingKey } | null;

export class SettingsView implements Layer {
  readonly #host: Host;
  readonly #filter = new TextInput();
  #isSearching = false;
  #cursor: SettingKey = "general.language";
  #top = 0;
  /** Values before each change. */
  readonly #undo: { key: SettingKey; value: SettingValue }[] = [];

  constructor(host: Host) {
    this.#host = host;
  }

  get #keys(): SettingKey[] {
    const wanted = fold(this.#filter.text.trim());
    return SETTING_KEYS.filter((key) => fold(`${key} ${t(NAMES[key])}`).includes(wanted));
  }

  #change(key: SettingKey, direction: -1 | 1): void {
    const value = getSetting(this.#host.settings, key);
    const next = neighbour(key, value, direction);
    if (next === value) return;
    this.#undo.push({ key, value });
    void this.#host.change(key, next);
  }

  key(key: Key): void {
    if (this.#isSearching) return this.#searchKey(key);
    const action = this.#host.keys.read(key, "other");
    switch (action) {
      case "cursor.down":
        return this.#move(1);
      case "cursor.up":
        return this.#move(-1);
      case "cursor.top":
        return this.#move(-Infinity);
      case "cursor.bottom":
        return this.#move(Infinity);
      case "half.down":
      case "page.down":
        return this.#move(8);
      case "half.up":
      case "page.up":
        return this.#move(-8);
      case "cursor.left":
        return this.#change(this.#cursor, -1);
      case "cursor.right":
      case "item.open":
      case "app.leader":
        return this.#change(this.#cursor, 1);
      case "item.back":
      case "app.settings":
        return this.#host.remove(this);
      default:
        if (key === "/") this.#isSearching = true;
        else if (key === "u") {
          const last = this.#undo.pop();
          if (!last) return;
          this.#cursor = last.key;
          void this.#host.change(last.key, last.value);
        }
    }
  }

  #searchKey(key: Key): void {
    if (key === "escape") this.#filter.set("");
    if (key === "escape" || key === "enter") this.#isSearching = false;
    else if (key === "down" || key === "up") this.#move(key === "down" ? 1 : -1);
    else this.#filter.key(key);
  }

  paste(text: string): void {
    if (this.#isSearching) this.#filter.insert(text);
  }

  #move(by: number): void {
    const keys = this.#keys;
    const at = keys.indexOf(this.#cursor);
    this.#cursor = keys[Math.max(0, Math.min(keys.length - 1, at + by))] ?? this.#cursor;
  }

  hints(): Hint[] {
    if (this.#isSearching) {
      return [
        { keys: "Enter", text: t("back to the list") },
        { keys: "Esc", text: t("clear") },
      ];
    }
    return [
      { keys: "Left/Right", text: t("change") },
      { keys: "/", text: t("find") },
      ...(this.#undo.length > 0 ? [{ keys: "u", text: t("undo") }] : []),
      { keys: "Esc", text: t("close") },
    ];
  }

  paint(canvas: Canvas): void {
    const { area } = canvas;
    canvas.hit({
      rect: area,
      click: () => {},
      wheel: (direction) => this.#move(direction),
    });
    canvas.fill(area, "surface");
    paintTitle(canvas, area, t("Settings"), true, { about: t("saved as you change them") });
    const keys = this.#keys;
    if (!keys.includes(this.#cursor) && keys[0]) this.#cursor = keys[0];
    let top = area.y + 2;
    if (this.#isSearching || this.#filter.text) {
      canvas.text(area.x + 1, top, "/", "accent", { bold: true });
      const box = { x: area.x + 3, y: top, w: area.w - 6, h: 1 };
      this.#filter.paint(canvas, box, this.#isSearching, t("find a setting"));
      top += 2;
    }
    const rows = this.#rowsOf(keys);
    const list = { ...area, y: top, h: area.y + area.h - top - 3 };
    const at = rows.findIndex((row) => row && "key" in row && row.key === this.#cursor);
    this.#top = scrollTo(this.#top, at, rows.length, list.h);
    // The heading over the first setting.
    if (this.#top === 1) this.#top = 0;
    canvas.clip(list, () => {
      if (keys.length === 0) canvas.text(area.x + 3, top, t("Nothing matches."), "muted");
      rows.slice(this.#top, this.#top + list.h).forEach((row, index) => {
        if (!row) return;
        const y = top + index;
        if ("section" in row) canvas.text(area.x + 2, y, row.section, "accent", { bold: true });
        else this.#paintSetting(canvas, y, row.key);
      });
    });
    this.#paintNote(canvas, area.y + area.h - 2);
  }

  #rowsOf(keys: readonly SettingKey[]): Row[] {
    return Object.entries(SECTIONS).flatMap(([section, name]): Row[] => {
      const own = keys.filter((key) => key.startsWith(`${section}.`));
      return own.length > 0 ? [{ section: t(name) }, ...own.map((key) => ({ key })), null] : [];
    });
  }

  #paintSetting(canvas: Canvas, y: number, key: SettingKey): void {
    const { area } = canvas;
    const isMarked = key === this.#cursor;
    const row = { x: area.x + 1, y, w: Math.min(area.w - 2, 76), h: 1 };
    if (isMarked) paintMarker(canvas, row, true);
    else canvas.hover(row);
    canvas.text(row.x + 3, y, t(NAMES[key]), "text", { bold: isMarked });
    const value = `< ${show(getSetting(this.#host.settings, key))} >`;
    const x = row.x + row.w - 1 - width(value);
    canvas.text(x, y, value, isMarked ? "accent" : "muted", { bold: isMarked });
    canvas.hit({ rect: row, click: () => (this.#cursor = key) });
    canvas.hit({
      rect: { x, y, w: width(value), h: 1 },
      click: (column) => {
        this.#cursor = key;
        this.#change(key, column < x + 2 ? -1 : 1);
      },
    });
  }

  /** Below the list: what the marked setting is about, and where it is kept. */
  #paintNote(canvas: Canvas, y: number): void {
    const { x, w } = canvas.area;
    const note = NOTES[this.#cursor];
    if (note) canvas.text(x + 2, y, truncate(t(note), w - 3), "text");
    const { settings: file } = this.#host.paths;
    canvas.text(x + 2, y + 1, truncate(`${this.#cursor}, ${file}`, w - 3), "muted");
  }
}
