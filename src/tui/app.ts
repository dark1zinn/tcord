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
import { t, tn } from "../core/i18n.ts";
import { useLanguage } from "../core/languages.ts";
import type { Log } from "../core/log.ts";
import type { Paths } from "../core/paths.ts";
import { truncate, wrapWords } from "../core/text.ts";
import { EngineError, type EnginePort } from "../engine/port.ts";
import { alertText } from "../render/alert.ts";
import type { Alert } from "../session/alerts.ts";
import type { Level } from "../session/errors.ts";
import { Session } from "../session/session.ts";
import { type Canvas, type Hit, hitAt, type Point } from "./canvas.ts";
import type { Write } from "./images/kitty.ts";
import type { Protocol } from "./images/detect.ts";
import type { Pictures } from "./images/pictures.ts";
import type { ActionId } from "./keymap/actions.ts";
import { KeyReader, Keymap } from "./keymap/keymap.ts";
import { displaySequence, type Key, parseSequence } from "./keymap/keys.ts";
import type { Hint, Host, Layer } from "./layer.ts";
import { Confirm } from "./menu.ts";
import type { MouseInput, ScreenApp } from "./screen.ts";
import { type Theme, type ThemeName, THEMES } from "./theme/themes.ts";
import { Help } from "./views/help.ts";
import { Inbox } from "./views/inbox.ts";
import { Leader } from "./views/leader.ts";
import { Login } from "./views/login.ts";
import { Picker } from "./views/picker.ts";
import { SettingsView } from "./views/settings.ts";
import { Chat } from "./views/chat.ts";

export interface AppOptions {
  engine: EnginePort;
  paths: Paths;
  settings: Settings;
  /** The theme that `auto` stands for in this terminal. */
  autoTheme: ThemeName;
  env: Record<string, string | undefined>;
  pictures: Pictures;
  /** How pictures are drawn in this terminal with a setting. */
  protocolFor(wanted: Settings["appearance"]["image_protocol"]): Protocol;
  /** To the terminal, for pictures. */
  write: Write;
  /** Draw the screen again soon. */
  redraw(): void;
  /** Send text to the clipboard. Returns false when the terminal does not take it. */
  copy(text: string): boolean;
  openUrl(url: string): Promise<void>;
  /** Of the terminal window. */
  setTitle(title: string): void;
  /** Whether the terminal tells what the mouse does, and leaves selecting text to Shift. */
  useMouse(enabled: boolean): void;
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
/** More notifications at once become a single one. */
const MAX_ALERTS = 3;
const BELL = Uint8Array.of(7);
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
  readonly #chat: Chat;
  /** The terminal window has the keyboard, as far as it says. */
  #present = true;
  #title = "";
  /** Where the mouse is; null once keys are used instead. */
  #pointer: Point | null = null;
  /** What could be clicked on the last frame. */
  #hits: readonly Hit[] = [];
  /** What the left button holds. */
  #held: Hit | null = null;
  /** The desktop refused a notification, so asking again for every message is pointless. */
  #desktopFailed = false;
  /** Whether an account is logged in, to notice when that ends. */
  #wasOnline = false;
  /** What lies over the screen; the last one has the keyboard. */
  readonly #layers: Layer[] = [];
  #toasts: Toast[] = [];
  #timer: Timer | undefined;
  /** When something on screen changes by itself. */
  #wakeAt = Infinity;
  #quitting = false;
  /** Whether to quit although a message would be lost. */
  #lastQuestion: Layer | null = null;
  #saving: Promise<void> = Promise.resolve();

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
      files: paths.files,
      state: textFile(paths.state),
      saveDrafts: settings.general.save_drafts,
      keepMessages: settings.general.keep_messages,
      resend: () => settings.general,
      remember: settings.general.remember_session,
      notify: (text, level) => this.notify(text, level),
      alert: (alerts) => void this.#alert(alerts),
      changed: redraw,
      log,
    });
    this.keys = new KeyReader(this.#keymap(), redraw);
    this.theme = this.#theme();
    this.glyphs = this.#glyphs();
    this.#login = new Login(this);
    this.#chat = new Chat(this);
  }

  start(): Promise<void> {
    return this.session.start();
  }

  /** Save what is unsaved and let go of the engine. */
  async close(): Promise<void> {
    clearTimeout(this.#timer);
    this.keys.reset();
    await Promise.all([this.session.close(), this.#saving]);
  }

  quit(): void {
    if (this.#quitting) return;
    const leave = (): void => {
      this.#quitting = true;
      this.#options.quit();
    };
    const { drafts, hasUnsent } = this.session;
    // Usually they are drafts the next time.
    if (drafts.isKept || !hasUnsent || this.#top === this.#lastQuestion) return leave();
    this.#lastQuestion = new Confirm(this, {
      title: t("Quit?"),
      text: t("A message was not sent, and the settings say not to keep it."),
      yes: t("Quit"),
      run: leave,
    });
    this.push(this.#lastQuestion);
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
  change(key: SettingKey, value: SettingValue): Promise<void> {
    setSetting(this.settings, key, value);
    this.#apply(key, value);
    this.redraw();
    // One after the other, because each reads the file and writes it back.
    this.#saving = this.#saving
      .then(() => saveSetting(this.paths.settings, key, value))
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        this.notify(t("Couldn't save settings: {error}", { error: reason }), "error");
      });
    return this.#saving;
  }

  /** Most settings are read when something is painted; these are not. */
  #apply(key: SettingKey, value: SettingValue): void {
    switch (key) {
      case "general.remember_session":
        void this.session.connection.remember(value === true);
        break;
      case "notifications.alerts":
        // Whoever changes this wants another try.
        this.#desktopFailed = false;
        break;
      case "general.language":
        useLanguage(this.settings.general.language, this.#options.env);
        break;
      case "general.keep_messages":
        this.session.keepMessages(value === true);
        break;
      case "general.resend":
      case "general.resend_minutes":
        this.session.outbox.policyChanged();
        break;
      case "general.save_drafts":
        void this.session.drafts.enable(value === true);
        break;
      case "appearance.theme":
        this.theme = this.#theme();
        break;
      case "appearance.icons":
      case "appearance.ascii_only":
        this.glyphs = this.#glyphs();
        break;
      case "appearance.image_protocol":
        this.pictures.use(
          this.#options.protocolFor(this.settings.appearance.image_protocol),
          this.#options.write,
        );
        break;
      case "navigation.mouse":
        this.#pointer = null;
        this.#options.useMouse(value === true);
        break;
      case "navigation.preset":
        this.keys.keymap = this.#keymap();
        break;
      default:
        break;
    }
  }

  // ----- what is on screen -------------------------------------------------------------------

  notify = (text: string, level: Level = "info"): void => {
    const until = Date.now() + TOAST_MS[level];
    this.#toasts = [...this.#toasts.filter((toast) => toast.text !== text), { text, level, until }];
    this.#toasts.splice(0, this.#toasts.length - MAX_TOASTS);
    this.redraw();
  };

  /** Tell the user about messages, the way the settings say. */
  async #alert(alerts: Alert[]): Promise<void> {
    const { notifications, appearance } = this.settings;
    if (notifications.alerts === "off") return;
    if (notifications.alerts === "bell" || this.#desktopFailed) return this.#ring();
    const options = {
      glyphs: this.glyphs,
      clock: appearance.time_format,
      now: Date.now(),
      showText: notifications.show_text,
    };
    const { guilds } = this.session.view;
    const texts = alerts.map(({ message, channel }) => {
      const guild = guilds.find(({ id }) => id === channel.guildId)?.name ?? null;
      return { key: channel.id, ...alertText(message, channel, { ...options, guild }) };
    });
    if (texts.length > MAX_ALERTS) {
      const body = tn(
        "New messages for you in {n} channel",
        "New messages for you in {n} channels",
        texts.length,
      );
      texts.splice(0, Infinity, { key: "tcord", title: "Tcord", body });
    }
    try {
      for (const { key, title, body } of texts) await this.#options.engine.notify(key, title, body);
    } catch (error) {
      if (error instanceof EngineError && error.code === "cancelled") return;
      this.log("notification", error);
      this.#desktopFailed = true;
      this.#ring();
      this.notify(
        t("Desktop notifications do not work here, so Tcord rings the bell instead."),
        "warning",
      );
    }
  }

  #ring(): void {
    this.#options.write(BELL);
  }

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
    return this.session.connection.stage.kind === "online" ? this.#chat : this.#login;
  }

  get #top(): Layer {
    return this.#layers.at(-1) ?? this.#base;
  }

  /** What the state means for things outside of the screen. */
  #settle(): void {
    const { session } = this;
    const isOnline = session.connection.stage.kind === "online";
    if (this.#wasOnline && session.connection.stage.kind === "signedOut") {
      this.#wasOnline = false;
      this.#layers.length = 0;
      this.#chat.reset();
      // They belong to the account that logged out.
      this.pictures.clear(this.#options.write);
    }
    if (isOnline) this.#wasOnline = true;
    session.present = this.#present;
    const isLooking = isOnline && this.#present && this.#layers.length === 0;
    session.main.reading = isLooking && this.#chat.showsNewest;
    session.side.reading = isLooking && this.#chat.showsNewestBeside;
    const mentions = isOnline
      ? session.view.unread.reduce((sum, item) => sum + item.mentions, 0)
      : 0;
    const title = mentions > 0 ? `(${mentions}) Tcord` : "Tcord";
    if (title !== this.#title) this.#options.setTitle(title);
    this.#title = title;
  }

  paint(canvas: Canvas): void {
    this.#wakeAt = Infinity;
    if (canvas.width < SMALLEST.width || canvas.height < SMALLEST.height) {
      this.#paintTooSmall(canvas);
      return;
    }
    this.pictures.begin();
    canvas.clip({ x: 0, y: 0, w: canvas.width, h: canvas.height - 1 }, () => {
      // Only the layer on top shows where typing goes, and answers the mouse.
      for (const layer of [this.#base, ...this.#layers]) {
        canvas.cursor = null;
        canvas.pointer = layer === this.#top ? this.#pointer : null;
        layer.paint(canvas);
      }
      this.#paintToasts(canvas);
    });
    this.#paintHints(canvas);
    this.#hits = canvas.hits;
    this.#settle();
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
    if (canvas.tip) {
      canvas.text(x, y, truncate(canvas.tip, right - 2), "link");
      return;
    }
    for (const { keys, text } of this.#top.hints()) {
      const size = Bun.stringWidth(keys) + 1 + Bun.stringWidth(text);
      if (!keys || x + size >= right) continue;
      // A click does what the keys do. Some hints stand for several keys, such as Up/Down.
      const pressed = parseSequence(keys);
      const rect = { x, y, w: size, h: 1 };
      if (pressed) {
        canvas.hover(rect, "background");
        canvas.hit({ rect, click: () => pressed.forEach((key) => this.key(key)) });
      }
      x += canvas.text(x, y, keys, "accent", { bold: true }) + 1;
      x += canvas.text(x, y, text, "muted") + 3;
    }
  }

  /** The keys that always work, for the end of a line of hints. */
  commonHints(): Hint[] {
    const hint = (action: ActionId, text: string): Hint => ({
      keys: this.keys.keymap.hint(action, "composer"),
      text,
    });
    const isOnline = this.#base === this.#chat;
    return [
      ...(isOnline ? [hint("app.switcher", t("go to"))] : []),
      hint("app.help", t("help")),
      ...(isOnline ? [] : [hint("app.settings", t("settings"))]),
      hint("app.quit", t("quit")),
    ];
  }

  // ----- keys --------------------------------------------------------------------------------

  run(action: ActionId): void {
    if (action === "app.quit") return this.quit();
    if (action === "app.help") return this.push(new Help(this));
    if (action === "app.settings") return this.push(new SettingsView(this));
    if (this.#base !== this.#chat) return;
    switch (action) {
      case "app.switcher":
        return this.push(new Picker(this, this.#chat));
      case "app.palette":
        return this.push(new Picker(this, this.#chat, ">"));
      case "app.inbox":
        return this.push(new Inbox(this, this.#chat));
      case "app.leader":
        return this.push(new Leader(this));
      case "app.logout":
        return this.push(
          new Confirm(this, {
            title: t("Log out of Tcord?"),
            text: t("This ends the session on Discord and deletes your unsent messages."),
            yes: t("Log Out"),
            run: () => void this.session.logout(),
          }),
        );
      default:
        this.#chat.run(action);
    }
  }

  copy(text: string): void {
    if (this.#options.copy(text)) this.notify(t("Copied."));
    else this.notify(t("This terminal does not let Tcord copy."), "warning");
  }

  openUrl(url: string): void {
    this.#options.openUrl(url).catch(() => {
      this.notify(t("Couldn't open a browser for {url}", { url }), "error");
    });
  }

  mouse({ kind, x, y, right, direction }: MouseInput): void {
    if (!this.settings.navigation.mouse) return;
    const before = this.#pointer && hitAt(this.#hits, this.#pointer.x, this.#pointer.y);
    const target = hitAt(this.#hits, x, y);
    this.#pointer = { x, y };
    switch (kind) {
      case "move":
        // Moving within one thing changes nothing on screen.
        if (before === target) return;
        break;
      case "down":
        this.#held = right ? null : (target ?? null);
        if (right) hitAt(this.#hits, x, y, "menu")?.menu?.({ x, y });
        else target?.click?.(x, y);
        break;
      case "drag":
        if (!this.#held?.drag) return;
        this.#held.drag(x, y);
        break;
      case "up":
        this.#held?.drop?.();
        this.#held = null;
        break;
      case "wheel":
        if (direction) hitAt(this.#hits, x, y, "wheel")?.wheel?.(direction);
        break;
    }
    this.redraw();
  }

  key(key: Key): void {
    // Whoever uses keys does not look at the mouse.
    this.#pointer = null;
    const action = this.keys.keymap.find([key], "composer");
    if (action === "app.quit") return this.quit();
    if (key === "ctrl+c") {
      const keys = this.keys.keymap.hint("app.quit", "composer");
      this.notify(t("{keys} quits Tcord.", { keys }));
      return;
    }
    // The login screen has no use for the keymap but these.
    const isLogin = this.#top === this.#login;
    if (isLogin && (action === "app.help" || action === "app.settings")) this.run(action);
    else this.#top.key(key);
    this.redraw();
  }

  paste(text: string): void {
    this.#top.paste?.(text);
    this.redraw();
  }

  attention(present: boolean): void {
    this.#present = present;
    if (!present) this.#pointer = null;
    this.redraw();
  }
}
