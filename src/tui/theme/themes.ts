/** Colours by meaning. test/unit/tui/themes.test.ts checks that every pair can be read. */
import type { Hex } from "../../core/color.ts";
import type { THEME_NAMES } from "../../core/config/settings.ts";

export interface Theme {
  /** Behind messages. */
  background: Hex;
  /** Behind the side panes, popups and code. */
  surface: Hex;
  /** Behind the marked row. */
  selection: Hex;
  text: Hex;
  /** Times, hints, and whatever is quiet. */
  muted: Hex;
  /** Focus, and what is active. */
  accent: Hex;
  link: Hex;
  /** Mentions of the user. */
  mention: Hex;
  error: Hex;
  success: Hex;
  /** Quiet lines. */
  border: Hex;
}

export type ThemeToken = keyof Theme;
export type ThemeName = (typeof THEME_NAMES)[number];

export const THEMES: Readonly<Record<ThemeName, Theme>> = {
  "tcord-dark": {
    background: "#1e1f22",
    surface: "#26272b",
    selection: "#3a3f5c",
    text: "#e3e5e8",
    muted: "#a9adb3",
    accent: "#a5adff",
    link: "#8ab4ff",
    mention: "#ffd166",
    error: "#ff8a8c",
    success: "#5fd38d",
    border: "#6f747d",
  },
  "tcord-light": {
    background: "#ffffff",
    surface: "#f2f3f5",
    selection: "#dfe2ff",
    text: "#1f2126",
    muted: "#565b64",
    accent: "#4752c4",
    link: "#2f4fd0",
    mention: "#7a4b00",
    error: "#b3261e",
    success: "#1b6e3c",
    border: "#80858e",
  },
  "tcord-high-contrast": {
    background: "#000000",
    surface: "#000000",
    selection: "#003a5c",
    text: "#ffffff",
    muted: "#d6d6d6",
    accent: "#00ffff",
    link: "#8ad4ff",
    mention: "#ffff00",
    error: "#ff9c9c",
    success: "#00ff66",
    border: "#ffffff",
  },
  // From https://github.com/morhetz/gruvbox, made stronger where text was too faint.
  "gruvbox-dark": {
    background: "#282828",
    surface: "#1d2021",
    selection: "#45403d",
    text: "#ebdbb2",
    muted: "#bdae93",
    accent: "#fe9b45",
    link: "#93b9ac",
    mention: "#fabd2f",
    error: "#ff9080",
    success: "#b8bb26",
    border: "#8a7c70",
  },
  "gruvbox-light": {
    background: "#fbf1c7",
    surface: "#f9f5d7",
    selection: "#e6d8b0",
    text: "#3c3836",
    muted: "#5d534b",
    accent: "#8f2f02",
    link: "#065a69",
    mention: "#6f4700",
    error: "#9d0006",
    success: "#4f4b06",
    border: "#7c6f64",
  },
  mono: {
    background: "#111111",
    surface: "#111111",
    selection: "#3a3a3a",
    text: "#e6e6e6",
    muted: "#b0b0b0",
    accent: "#ffffff",
    link: "#e6e6e6",
    mention: "#ffffff",
    error: "#ffffff",
    success: "#e6e6e6",
    border: "#7a7a7a",
  },
};
