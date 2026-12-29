import { describe, expect, test } from "bun:test";
import { GLYPHS } from "../../../src/core/glyphs.ts";
import { Canvas } from "../../../src/tui/canvas.ts";
import { TextInput } from "../../../src/tui/input.ts";
import type { Key } from "../../../src/tui/keymap/keys.ts";
import { THEMES } from "../../../src/tui/theme/themes.ts";
import { PlainSurface } from "../../fakes/surface.ts";

/** The text with `|` where the cursor is. */
const shown = ({ text, cursor }: TextInput): string =>
  `${text.slice(0, cursor)}|${text.slice(cursor)}`;

/** Start with a text that has `|` for the cursor, and press keys. */
function press(start: string, ...keys: Key[]): string {
  const input = new TextInput({ multiline: true });
  input.set(start.replace("|", ""), start.indexOf("|"));
  for (const key of keys) input.key(key);
  return shown(input);
}

test.each([
  ["ab|cd", ["x"], "abx|cd"],
  ["ab|cd", ["space"], "ab |cd"],
  ["ab|cd", ["backspace"], "a|cd"],
  ["|ab", ["backspace"], "|ab"],
  ["ab|cd", ["delete"], "ab|d"],
  ["👍🏽e\u0301|", ["backspace"], "👍🏽|"],
  ["👍🏽|", ["left"], "|👍🏽"],
  ["one two|", ["ctrl+w"], "one |"],
  ["one, two|", ["ctrl+left", "ctrl+left"], "|one, two"],
  ["|one two", ["ctrl+right"], "one| two"],
  ["a\none two|", ["ctrl+u"], "a\n|"],
  ["a\none| two\nb", ["home"], "a\n|one two\nb"],
  ["a\none| two\nb", ["end"], "a\none two|\nb"],
])("%s and %p", (start, keys, expected) => {
  expect(press(start, ...keys)).toBe(expected);
});

test("moving up and down keeps the column over shorter lines", () => {
  expect(press("long line|\nab\nlong line", "down")).toBe("long line\nab|\nlong line");
  expect(press("long line|\nab\nlong line", "down", "down")).toBe("long line\nab\nlong line|");
  const input = new TextInput({ multiline: true });
  input.set("one");
  expect(input.key("up")).toBe(false);
  expect(input.key("f5")).toBe(false);
});

test("pasting never adds what the terminal could act on", () => {
  const lines = new TextInput({ multiline: true });
  lines.insert("a\r\nb\x1b[31m\tc\x07");
  expect(lines.text).toBe("a\nb[31m    c");
  const line = new TextInput();
  line.insert("two\nlines");
  expect(line.text).toBe("two lines");
});

describe("drawing", () => {
  function draw(input: TextInput, w: number, h: number): { text: string; cursor: unknown } {
    const surface = new PlainSurface(w + 2, h);
    const canvas = new Canvas(surface, THEMES["tcord-dark"], GLYPHS.unicode, w + 2, h);
    input.paint(canvas, { x: 0, y: 0, w, h }, true, "Message");
    return { text: surface.text(), cursor: canvas.cursor };
  }

  test("breaks lines between words and follows the cursor", () => {
    const input = new TextInput({ multiline: true });
    expect(draw(input, 10, 1)).toEqual({ text: "Message", cursor: { x: 0, y: 0 } });
    input.set("one two three four");
    expect(draw(input, 10, 3)).toEqual({ text: "one two\nthree\nfour", cursor: { x: 4, y: 2 } });
    expect(draw(input, 10, 2)).toEqual({ text: "three\nfour", cursor: { x: 4, y: 1 } });
    input.set("abcdefghijklm");
    expect(draw(input, 6, 3).text).toBe("abcde\nfghij\nklm");
    input.set("漢字漢字");
    expect(draw(input, 6, 2)).toEqual({ text: "漢字\n漢字", cursor: { x: 4, y: 1 } });
  });

  test("a single line scrolls sideways", () => {
    const input = new TextInput();
    input.set("abcdefghij");
    expect(draw(input, 5, 1)).toEqual({ text: "ghij", cursor: { x: 4, y: 0 } });
    input.key("home");
    expect(draw(input, 5, 1)).toEqual({ text: "abcde", cursor: { x: 0, y: 0 } });
  });

  test("a secret shows only its length", () => {
    const input = new TextInput({ secret: true });
    input.set("p👍🏽w");
    expect(draw(input, 10, 1).text).toBe("•••");
  });
});
