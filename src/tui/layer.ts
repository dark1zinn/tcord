/** Something that fills the screen or lies over it and can have the keyboard. */
import type { SettingKey, Settings, SettingValue } from "../core/config/settings.ts";
import type { Glyphs } from "../core/glyphs.ts";
import type { Log } from "../core/log.ts";
import type { Paths } from "../core/paths.ts";
import type { Notify } from "../session/errors.ts";
import type { Session } from "../session/session.ts";
import type { Canvas } from "./canvas.ts";
import type { Pictures } from "./images/pictures.ts";
import type { ActionId } from "./keymap/actions.ts";
import type { KeyReader } from "./keymap/keymap.ts";
import type { Key } from "./keymap/keys.ts";
import type { Theme } from "./theme/themes.ts";

/** A key that does something now, for the last line of the screen. */
export interface Hint {
  keys: string;
  text: string;
}

export interface Layer {
  /** Draw it. The canvas is the screen without the line for hints. */
  paint(canvas: Canvas): void;
  key(key: Key): void;
  paste?(text: string): void;
  /** Most important first; what does not fit is left out. */
  hints(): Hint[];
}

/** What layers may use of the app. */
export interface Host {
  readonly session: Session;
  readonly settings: Settings;
  readonly paths: Paths;
  readonly pictures: Pictures;
  readonly keys: KeyReader;
  readonly theme: Theme;
  readonly glyphs: Glyphs;
  readonly notify: Notify;
  readonly log: Log;
  /** Draw the screen again soon. */
  redraw(): void;
  /** Something painted now looks different after `milliseconds`. */
  wake(milliseconds: number): void;
  /** Use a setting now and keep it. */
  change(key: SettingKey, value: SettingValue): Promise<void>;
  /** Put a layer over the screen; it gets the keyboard. */
  push(layer: Layer): void;
  /** Take a layer away, with everything above it. */
  remove(layer: Layer): void;
  /** Do what a key would do. */
  run(action: ActionId): void;
  /** Put text into the system's clipboard, through the terminal. */
  copy(text: string): void;
  /** Open a link in the browser. */
  openUrl(url: string): void;
  /** Hints for keys that always work. */
  commonHints(): Hint[];
}
