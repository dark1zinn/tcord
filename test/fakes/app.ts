/** The whole interface with the fake engine, drawn onto a screen that can be read as text. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSettings, type Settings } from "../../src/core/config/settings.ts";
import { type Paths, resolvePaths } from "../../src/core/paths.ts";
import { App } from "../../src/tui/app.ts";
import { Canvas } from "../../src/tui/canvas.ts";
import type { Protocol } from "../../src/tui/images/detect.ts";
import { Pictures } from "../../src/tui/images/pictures.ts";
import type { Key } from "../../src/tui/keymap/keys.ts";
import { FakeEngine } from "./engine.ts";
import { PlainSurface } from "./surface.ts";
import { LOGIN } from "./world.ts";

export interface TestAppOptions {
  width?: number;
  height?: number;
  /** Change the settings before the start. */
  settings?: (settings: Settings) => void;
  engine?: (engine: FakeEngine) => void;
  pictures?: Protocol;
  env?: Record<string, string>;
  /** Start again in this folder. */
  dir?: string;
}

export class TestApp implements AsyncDisposable {
  readonly app: App;
  readonly engine: FakeEngine;
  readonly paths: Paths;
  readonly dir: string;
  width: number;
  height: number;
  /** What was drawn last. */
  surface: PlainSurface;
  /** Where typing goes on the screen. */
  cursor: { x: number; y: number } | null = null;
  quit = false;
  /** Of the terminal window. */
  title = "";
  usesMouse = true;
  /** How often the bell rang. */
  bells = 0;
  readonly copied: string[] = [];
  /** Links opened in the browser. */
  readonly opened: string[] = [];
  readonly logged: string[] = [];

  private constructor(dir: string, options: TestAppOptions) {
    const { width = 100, height = 30 } = options;
    this.dir = dir;
    this.width = width;
    this.height = height;
    this.surface = new PlainSurface(width, height);
    this.engine = new FakeEngine();
    options.engine?.(this.engine);
    this.paths = resolvePaths({ HOME: dir }, "linux");
    const settings = defaultSettings();
    settings.appearance.icons = "unicode";
    options.settings?.(settings);
    this.app = new App({
      engine: this.engine,
      paths: this.paths,
      settings,
      autoTheme: "tcord-dark",
      env: options.env ?? {},
      pictures: new Pictures({
        engine: this.engine,
        protocol: options.pictures ?? "off",
        tmux: false,
        cell: { width: 10, height: 20 },
        changed: () => {},
      }),
      protocolFor: (wanted) => (wanted === "auto" ? (options.pictures ?? "off") : wanted),
      write: (bytes) => {
        if (bytes.length === 1 && bytes[0] === 7) this.bells += 1;
        return true;
      },
      redraw: () => {},
      copy: (text) => {
        this.copied.push(text);
        return true;
      },
      openUrl: async (url) => void this.opened.push(url),
      setTitle: (title) => (this.title = title),
      useMouse: (enabled) => (this.usesMouse = enabled),
      quit: () => (this.quit = true),
      log: (event, error) => this.logged.push(`${event}: ${String(error)}`),
    });
  }

  /** Start with the notice about the risk already read. */
  static async start(options: TestAppOptions = {}): Promise<TestApp> {
    const dir = options.dir ?? (await mkdtemp(join(tmpdir(), "tcord-app-")));
    const test = new TestApp(dir, options);
    await Bun.write(test.paths.riskSeen, "");
    // A new app, because the first looked for the notice already.
    const started = new TestApp(dir, options);
    await test.app.close();
    void started.app.start();
    return started;
  }

  /** Start without having read the notice. */
  static async startFresh(options: TestAppOptions = {}): Promise<TestApp> {
    const test = new TestApp(await mkdtemp(join(tmpdir(), "tcord-app-")), options);
    void test.app.start();
    return test;
  }

  /** Start and log in. */
  static async online(options: TestAppOptions = {}): Promise<TestApp> {
    const test = await TestApp.start({
      ...options,
      engine: (engine) => {
        engine.remembered = true;
        options.engine?.(engine);
      },
    });
    await test.until("online", () => test.app.session.connection.stage.kind === "online");
    await test.until("the servers", () => test.app.session.view.guilds.length > 0);
    return test;
  }

  /** Draw the screen and return it as text. */
  get text(): string {
    this.surface = new PlainSurface(this.width, this.height);
    const { theme, glyphs } = this.app;
    const canvas = new Canvas(this.surface, theme, glyphs, this.width, this.height);
    canvas.fill(canvas.area, "background");
    this.app.paint(canvas);
    this.cursor = canvas.cursor;
    return this.surface.text();
  }

  /** The first place that shows `text`. */
  find(text: string): { x: number; y: number } {
    const rows = this.text.split("\n");
    const y = rows.findIndex((row) => row.includes(text));
    if (y < 0) throw new Error(`no "${text}" on the screen:\n${rows.join("\n")}`);
    return { x: Bun.stringWidth(rows[y]!.slice(0, rows[y]!.indexOf(text))), y };
  }

  /** Move the mouse there. */
  hover(text: string): void {
    this.app.mouse({ kind: "move", ...this.find(text) });
  }

  /** Press the left button on `text` and let it go `by` columns further. */
  drag(text: string, by: number): void {
    const { x, y } = this.find(text);
    this.app.mouse({ kind: "down", x, y });
    this.app.mouse({ kind: "drag", x: x + by, y });
    this.app.mouse({ kind: "up", x: x + by, y });
  }

  click(text: string, right = false): void {
    const at = this.find(text);
    this.app.mouse({ kind: "down", ...at, right });
    this.app.mouse({ kind: "up", ...at });
  }

  /** The row that shows `text`. */
  row(text: string): string {
    const found = this.text.split("\n").find((row) => row.includes(text));
    if (found === undefined) throw new Error(`no "${text}" on the screen:\n${this.text}`);
    return found;
  }

  paste(text: string): void {
    void this.text;
    this.app.paste(text);
  }

  press(...keys: Key[]): void {
    for (const key of keys) {
      // People press keys for what they see.
      void this.text;
      this.app.key(key);
    }
    void this.text;
  }

  type(text: string): void {
    for (const character of text) this.press(character === " " ? "space" : character);
  }

  async until(what: string, holds: () => boolean): Promise<void> {
    const deadline = performance.now() + 3000;
    while (!holds()) {
      if (performance.now() > deadline) throw new Error(`no ${what}; the screen:\n${this.text}`);
      await Bun.sleep(1);
    }
  }

  async shows(...texts: string[]): Promise<void> {
    for (const text of texts) await this.until(`"${text}"`, () => this.text.includes(text));
  }

  async hides(text: string): Promise<void> {
    await this.until(`end of "${text}"`, () => !this.text.includes(text));
  }

  async signIn(): Promise<void> {
    await this.app.session.connection.loginPassword(LOGIN.login, LOGIN.password);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.app.close();
    await rm(this.dir, { recursive: true, force: true });
  }
}
