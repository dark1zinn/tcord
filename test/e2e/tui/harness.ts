/** Runs a program in a pseudo-terminal, types into it and reads its screen. From `wv`, reduced. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Terminal } from "./terminal.ts";

const binary = process.env.TCORD_E2E_BIN;

/** How users start Tcord: the file named by TCORD_E2E_BIN, else the sources. */
export const TCORD = binary
  ? [resolve(binary)]
  : [process.execPath, resolve(import.meta.dir, "../../../src/bin/tcord.ts")];

/** What a classic terminal sends for keys that are not characters. */
export const KEYS = {
  Enter: "\r",
  Esc: "\x1b",
  Tab: "\t",
  "Shift+Tab": "\x1b[Z",
  Backspace: "\x7f",
  Up: "\x1b[A",
  Down: "\x1b[B",
  Right: "\x1b[C",
  Left: "\x1b[D",
  Home: "\x1b[H",
  End: "\x1b[F",
  PageUp: "\x1b[5~",
  PageDown: "\x1b[6~",
  F1: "\x1bOP",
  F2: "\x1bOQ",
  F3: "\x1bOR",
  F6: "\x1b[17~",
  "Alt+C": "\x1bc",
  "Alt+Q": "\x1bq",
  "Alt+S": "\x1bs",
  "Alt+Down": "\x1b[1;3B",
  "Ctrl+D": "\x04",
  "Ctrl+J": "\n",
  "Ctrl+K": "\x0b",
  "Ctrl+O": "\x0f",
  "Ctrl+P": "\x10",
  "Ctrl+Q": "\x11",
} as const;

export interface TerminalOptions {
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
  /** The background colour the terminal reports; without it, it does not answer. */
  background?: string;
  /** Play a terminal with kitty graphics and cells of 10x20 pixels. */
  kitty?: boolean;
  /** The home folder, to start again in the same one. */
  home?: string;
}

export class TerminalSession {
  readonly terminal: Terminal;
  readonly home: string;
  readonly exited: Promise<number>;
  readonly #child: Bun.Subprocess;
  readonly #ownsHome: boolean;
  #output = "";

  private constructor(command: string[], options: TerminalOptions, home: string) {
    const { cols = 100, rows = 30 } = options;
    this.home = home;
    this.#ownsHome = options.home === undefined;
    this.terminal = new Terminal(cols, rows);
    this.terminal.background = options.background ?? null;
    this.terminal.kitty = options.kitty ?? false;
    this.terminal.cell = options.kitty ? { width: 10, height: 20 } : null;
    const decoder = new TextDecoder();
    this.#child = Bun.spawn(command, {
      cwd: home,
      // Nothing of the developer's: no keyring, no settings, no terminal.
      env: {
        HOME: home,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        TMPDIR: join(home, "tmp"),
        // Left out, the user's own desktop would be found and show notifications.
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent",
        ...options.env,
      },
      terminal: {
        cols,
        rows,
        data: (_, bytes) => {
          this.#output += decoder.decode(bytes, { stream: true });
          this.terminal.feed(bytes);
        },
      },
    });
    this.terminal.reply = (answer) => this.write(answer);
    this.exited = this.#child.exited;
  }

  static async start(command: string[], options: TerminalOptions = {}): Promise<TerminalSession> {
    const home = options.home ?? (await mkdtemp(join(tmpdir(), "tcord-tui-")));
    await mkdir(join(home, "tmp"), { recursive: true });
    return new TerminalSession(command, options, home);
  }

  /** Everything the program wrote. */
  get output(): string {
    return this.#output;
  }

  get text(): string {
    return this.terminal.text();
  }

  /** Send characters as they are. */
  write(text: string): void {
    this.#child.terminal?.write(text);
  }

  /** Press keys one after the other, with time to be told apart from an escape sequence. */
  async press(...keys: (keyof typeof KEYS)[]): Promise<void> {
    for (const key of keys) {
      this.write(KEYS[key]);
      await Bun.sleep(30);
    }
  }

  paste(text: string): void {
    this.write(`\x1b[200~${text}\x1b[201~`);
  }

  resize(cols: number, rows: number): void {
    this.terminal.resize(cols, rows);
    this.#child.terminal?.resize(cols, rows);
  }

  async until(what: string, holds: () => boolean): Promise<void> {
    const deadline = performance.now() + 8000;
    while (!holds()) {
      if (performance.now() > deadline) throw new Error(`no ${what}; the screen:\n${this.text}`);
      await Bun.sleep(10);
    }
  }

  async shows(text: string): Promise<void> {
    await this.until(`"${text}"`, () => this.text.includes(text));
  }

  async hides(text: string): Promise<void> {
    await this.until(`end of "${text}"`, () => !this.text.includes(text));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#child.exitCode === null) this.#child.kill();
    await this.exited;
    this.#child.terminal?.close();
    if (this.#ownsHome) await rm(this.home, { recursive: true, force: true });
  }
}
