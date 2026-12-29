import { expect, test } from "bun:test";
import {
  cells,
  fold,
  fuzzy,
  pad,
  skipCells,
  takeCells,
  truncate,
  width,
  wrapWords,
} from "../../../src/core/text.ts";

test("text is cut by cells and never inside a character", () => {
  expect(truncate("Harbor Lights", 20)).toBe("Harbor Lights");
  expect(truncate("Harbor Lights", 8)).toBe("Harbor …");
  expect(truncate("abcd", 1)).toBe("…");
  expect(truncate("abcd", 0)).toBe("");
  expect(truncate("漢字テスト", 5)).toBe("漢字…");
  expect(truncate("e\u0301e\u0301e\u0301", 2)).toBe("e\u0301…");
  expect(truncate("👍🏽👍🏽👍🏽", 3)).toBe("👍🏽…");
  expect(takeCells("漢字", 3)).toBe("漢");
  expect(skipCells("漢字ab", 1)).toBe(" 字ab");
  expect(skipCells("abc", 5)).toBe("");
});

test("padding gives an exact width", () => {
  expect(pad("ab", 4)).toBe("ab  ");
  expect(pad("abcdef", 4)).toBe("abc…");
  expect(width(pad("漢字漢字", 5))).toBe(5);
});

test("invisible characters cannot move what follows them", () => {
  expect(pad("\u3164".repeat(30), 10)).toBe(" ".repeat(10));
  expect(pad("a\u200bb\u202ec\u0007", 5)).toBe("abc  ");
  expect(cells("\x1b[31mred\u{10eeee}\n")).toBe("[31mred");
  expect(cells("👩\u200d💻")).toBe("👩\u200d💻");
});

test("lines break between words", () => {
  expect(wrapWords("Opened a browser window for login", 12)).toEqual([
    "Opened a",
    "browser",
    "window for",
    "login",
  ]);
  expect(wrapWords("abcdefghij xy", 4)).toEqual(["abcd", "efgh", "ij", "xy"]);
  expect(wrapWords("one\n\ntwo", 10)).toEqual(["one", "", "two"]);
  expect(wrapWords("漢字", 1)).toEqual(["漢", "字"]);
  expect(wrapWords("anything", 0)).toEqual([]);
});

test("matching prefers runs and starts of words", () => {
  expect(fuzzy("", "anything")).toBe(1);
  expect(fuzzy("ba", "ab")).toBe(0);
  expect(fuzzy("vel", "velvet")).toBeGreaterThan(fuzzy("vel", "vxexl"));
  expect(fuzzy("h", "velvet hours")).toBeGreaterThan(fuzzy("h", "thou"));
  expect(fuzzy(fold("SAO"), fold("São Paulo"))).toBeGreaterThan(0);
});
