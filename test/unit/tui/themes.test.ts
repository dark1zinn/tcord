import { describe, expect, test } from "bun:test";
import { contrast } from "../../../src/core/color.ts";
import { width } from "../../../src/core/text.ts";
import { drawsNerdIcons, GLYPHS } from "../../../src/tui/theme/glyphs.ts";
import { type ThemeName, THEMES } from "../../../src/tui/theme/themes.ts";

describe.each(Object.keys(THEMES) as ThemeName[])("%s", (name) => {
  const theme = THEMES[name];

  test("text reaches 4.5:1 on every background", () => {
    const poor: string[] = [];
    for (const ink of ["text", "muted", "accent", "link", "mention", "error", "success"] as const) {
      for (const behind of ["background", "surface", "selection"] as const) {
        const ratio = contrast(theme[ink], theme[behind]);
        if (ratio < 4.5) poor.push(`${ink} on ${behind}: ${ratio.toFixed(2)}`);
      }
    }
    expect(poor).toEqual([]);
  });

  test("lines reach 3:1", () => {
    for (const behind of ["background", "surface"] as const) {
      expect(contrast(theme.border, theme[behind])).toBeGreaterThanOrEqual(3);
    }
  });
});

test("every symbol is one cell wide in every set", () => {
  for (const glyphs of Object.values(GLYPHS)) {
    for (const [name, glyph] of Object.entries(glyphs)) {
      const characters = name.toLowerCase().endsWith("box") ? 6 : 1;
      expect([name, [...glyph].length, width(glyph)]).toEqual([name, characters, characters]);
    }
  }
  expect(Object.values(GLYPHS.ascii).join("")).toMatch(/^[\x20-\x7e]+$/);
});

test("states that matter have different symbols", () => {
  for (const { unread, offline, warning, draft, marker } of Object.values(GLYPHS)) {
    expect(new Set([unread, offline, warning, draft, marker]).size).toBe(5);
  }
});

test("Nerd Font icons are used only where they are sure to work", () => {
  expect(drawsNerdIcons({ TERM: "xterm-ghostty" })).toBe(true);
  expect(drawsNerdIcons({ TERM_PROGRAM: "WezTerm" })).toBe(true);
  expect(drawsNerdIcons({ TERM: "xterm-256color" })).toBe(false);
  expect(drawsNerdIcons({ TERM: "tmux-256color", TERM_PROGRAM: "WezTerm", TMUX: "x" })).toBe(false);
});
