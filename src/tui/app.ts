/** The interface: what is on screen, and who gets the keys. */
import {
  saveSetting,
  type SettingKey,
  type Settings,
  type SettingValue,
  setSetting,
} from "../core/config/settings.ts";
import { textFile } from "../core/files.ts";
import { drawsNerdIcons, type Glyphs, GLYPHS } from "../core/glyphs.ts";
import { t } from "../core/i18n.ts";
import type { Log } from "../core/log.ts";
import type { Paths } from "../core/paths.ts";
import { wrapWords } from "../core/text.ts";
import type { EnginePort } from "../engine/port.ts";
import type { Level } from "../session/errors.ts";
import { Session } from "../session/session.ts";
import type { Canvas } from "./canvas.ts";
import type { Write } from "./images/kitty.ts";
import type { Pictures } from "./images/pictures.ts";
import { KeyReader, Keymap } from "./keymap/keymap.ts";
import { displaySequence, type Key } from "./keymap/keys.ts";
import type { Hint, Host, Layer } from "./layer.ts";
import type { ScreenApp } from "./screen.ts";
import { type Theme, type ThemeName, THEMES } from "./theme/themes.ts";
import { Login } from "./views/login.ts";
import { Online } from "./views/online.ts";

export interface AppOptions {
  engine: EnginePort;
  paths: Paths;
  settings: Settings;
  /** The theme that `auto` stands for in this terminal. */
  autoTheme: ThemeName;
  env: Record<string, string | undefined>;
  pictures: Pictures;
  /** To the terminal, for pictures. */
  write: Write;
  /** Draw the screen again soon. */
  redraw(): void;
  quit(): void;
  log: Log;
}

/** A message in the corner that goes away by itself. */
interface Toast {
  text: string;
  level: Level;
  until: number;
}

const TOAST_MS: Record<Level, number> = { info: 4000, warning: 8000, error: 10_000 };
const MAX_TOASTS = 3;
const TOAST_WIDTH = 50;
/** Below this nothing useful fits. */
const SMALLEST = { width: 30, height: 10 };

export class App implements ScreenApp, Host {
  readonly #options: AppOptions;
  readonly paths: Paths;
  readonly log: Log;
  readonly redraw: () => void;
  readonly settings: Settings;
  readonly session: Session;
  readonly pictures: Pictures;
  readonly keys: KeyReader;
  theme: Theme;
  glyphs: Glyphs;
  readonly #login: Login;
  readonly #online: Online;
  /** What lies over the screen; the last one has the keyboard. */
  readonly #layers: Layer[] = [];
  #toasts: Toast[] = [];
  #timer: Timer | undefined;
  /** When something on screen changes by itself. */
  #wakeAt = Infinity;
  #quitting = false;

  constructor(options: AppOptions) {
    const { engine, paths, settings, log, redraw } = options;
    this.#options = options;
    this.paths = paths;
    this.log = log;
    this.redraw = redraw;
    this.settings = settings;
    this.pictures = options.pictures;
    this.session = new Session({
      engine,
      drafts: textFile(paths.drafts),
      state: textFile(paths.state),
      saveDrafts: settings.general.save_drafts,
      remember: settings.general.remember_session,
      notify: (text, level) => this.notify(text, level),
      changed: redraw,
      log,
    });
    this.keys = new KeyReader(this.#keymap(), redraw);
    this.theme = this.#theme();
    this.glyphs = this.#glyphs();
    this.#login = new Login(this);
    this.#online = new Online(this);
  }

  start(): Promise<void> {
    return this.session.start();
  }

  /** Save what is unsaved and let go of the engine. */
  async close(): Promise<void> {
    clearTimeout(this.#timer);
    this.keys.reset();
    await this.session.close();
  }

  quit(): void {
    if (this.#quitting) return;
    this.#quitting = true;
    this.#options.quit();
  }

  // ----- settings ----------------------------------------------------------------------------

  #keymap(): Keymap {
    const keymap = new Keymap(this.settings.navigation.preset, this.settings.keymap);
    for (const warning of keymap.warnings) this.notify(warning, "warning");
    return keymap;
  }

  #theme(): Theme {
    const { theme } = this.settings.appearance;
    return THEMES[theme === "auto" ? this.#options.autoTheme : theme];
  }

  #glyphs(): Glyphs {
    const { ascii_only, icons } = this.settings.appearance;
    if (ascii_only) return GLYPHS.ascii;
    const nerd = icons === "auto" ? drawsNerdIcons(this.#options.env) : icons === "nerd";
    return nerd ? GLYPHS.nerd : GLYPHS.unicode;
  }

  /** Use a setting now and keep it. */
  async change(key: SettingKey, value: SettingValue): Promise<void> {
    setSetting(this.settings, key, value);
    if (key === "general.remember_session") void this.session.connection.remember(value === true);
    this.redraw();
    const { settings: file } = this.#options.paths;
    try {
      await saveSetting(file, key, value);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.notify(t("Couldn't save settings: {error}", { error: reason }), "error");
    }
  }

  // ----- what is on screen -------------------------------------------------------------------

  notify = (text: string, level: Level = "info"): void => {
    const until = Date.now() + TOAST_MS[level];
    this.#toasts = [...this.#toasts.filter((toast) => toast.text !== text), { text, level, until }];
    this.#toasts.splice(0, this.#toasts.length - MAX_TOASTS);
    this.redraw();
  };

  /** Something painted now looks different after `milliseconds`. */
  wake(milliseconds: number): void {
    this.#wakeAt = Math.min(this.#wakeAt, Date.now() + milliseconds);
  }

  push(layer: Layer): void {
    this.keys.reset();
    this.#layers.push(layer);
    this.redraw();
  }

  /** Take a layer away, with everything above it. */
  remove(layer: Layer): void {
    const at = this.#layers.indexOf(layer);
    if (at >= 0) this.#layers.splice(at);
    this.redraw();
  }

  get #base(): Layer {
    return this.session.connection.stage.kind === "online" ? this.#online : this.#login;
  }

  get #top(): Layer {
    return this.#layers.at(-1) ?? this.#base;
  }

  paint(canvas: Canvas): void {
    this.#wakeAt = Infinity;
    if (canvas.width < SMALLEST.width || canvas.height < SMALLEST.height) {
      this.#paintTooSmall(canvas);
      return;
    }
    this.pictures.begin();
    canvas.clip({ x: 0, y: 0, w: canvas.width, h: canvas.height - 1 }, () => {
      this.#base.paint(canvas);
      for (const layer of this.#layers) {
        // Only the layer on top shows where typing goes.
        canvas.cursor = null;
        layer.paint(canvas);
      }
      this.#paintToasts(canvas);
    });
    this.#paintHints(canvas);
    // What does not fit into the output now goes out with the next frame.
    if (!this.pictures.end(this.#options.write)) this.wake(20);
    if (this.pictures.nextFrame !== null) this.wake(this.pictures.nextFrame);
    clearTimeout(this.#timer);
    if (this.#wakeAt < Infinity) {
      this.#timer = setTimeout(this.redraw, Math.max(1, this.#wakeAt - Date.now()));
    }
  }

  #paintTooSmall(canvas: Canvas): void {
    const { width, height } = SMALLEST;
    const text = t("Tcord needs a window of {width}x{height}.", { width, height });
    wrapWords(text, canvas.width).forEach((line, y) => canvas.text(0, y, line, "text"));
  }

  #paintToasts(canvas: Canvas): void {
    const now = Date.now();
    this.#toasts = this.#toasts.filter(({ until }) => until > now);
    let y = 1;
    for (const { text, level, until } of this.#toasts) {
      this.wake(until - now);
      const lines = wrapWords(text, Math.min(TOAST_WIDTH, canvas.width - 6));
      const w = Math.max(...lines.map((line) => Bun.stringWidth(line))) + 4;
      const rect = { x: canvas.width - w - 1, y, w, h: lines.length + 2 };
      const color = level === "error" ? "error" : level === "warning" ? "mention" : "accent";
      canvas.fill(rect, "surface");
      canvas.box(rect, false, color);
      lines.forEach((line, index) => canvas.text(rect.x + 2, y + 1 + index, line, "text"));
      canvas.hit({
        rect,
        click: () => {
          this.#toasts = this.#toasts.filter((toast) => toast.text !== text);
          this.redraw();
        },
      });
      y += rect.h;
    }
  }

  #paintHints(canvas: Canvas): void {
    const y = canvas.height - 1;
    const { pending } = this.keys;
    const right =
      pending.length > 0
        ? canvas.textRight(canvas.width - 1, y, `${displaySequence(pending)} …`, "mention")
        : canvas.width;
    let x = 1;
    for (const { keys, text } of this.#top.hints()) {
      const size = Bun.stringWidth(keys) + 1 + Bun.stringWidth(text);
      if (!keys || x + size >= right) continue;
      x += canvas.text(x, y, keys, "accent", { bold: true }) + 1;
      x += canvas.text(x, y, text, "muted") + 3;
    }
  }

  /** The keys that always work, for the end of a line of hints. */
  commonHints(): Hint[] {
    return [{ keys: this.keys.keymap.hint("app.quit", "composer"), text: t("quit") }];
  }

  // ----- keys --------------------------------------------------------------------------------

  key(key: Key): void {
    if (this.keys.keymap.find([key], "composer") === "app.quit") return this.quit();
    if (key === "ctrl+c") {
      const keys = this.keys.keymap.hint("app.quit", "composer");
      this.notify(t("{keys} quits Tcord.", { keys }));
      return;
    }
    this.#top.key(key);
    this.redraw();
  }

  paste(text: string): void {
    this.#top.paste?.(text);
    this.redraw();
  }

  attention(_present: boolean): void {}
}
