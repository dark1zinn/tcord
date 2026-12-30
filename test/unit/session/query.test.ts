import { describe, expect, test } from "bun:test";
import { dayOf, filterAt, idAt, parseQuery } from "../../../src/session/query.ts";

test("filters are told from words", () => {
  expect(parseQuery('paste  from:bruno over in:"off topic" HAS:link ssh')).toEqual({
    words: "paste over ssh",
    terms: [
      { filter: "from", value: "bruno" },
      { filter: "in", value: "off topic" },
      { filter: "has", value: "link" },
    ],
  });
  // Neither addresses, nor other words with a colon, nor a filter without a value.
  expect(parseQuery("https://a.b note:x upfrom:me from: ")).toEqual({
    words: "https://a.b note:x upfrom:me",
    terms: [],
  });
});

test.each([
  ["from:", { filter: "from", start: 5, typed: "" }],
  ["a from:br", { filter: "from", start: 7, typed: "br" }],
  ['in:"off t', { filter: "in", start: 3, typed: "off t" }],
  ["from:ana ", null],
  ["what:ever", null],
])("the filter being typed in %p", (text, expected) => {
  expect(filterAt(text, text.length)).toEqual(expected as never);
});

describe("days", () => {
  const now = new Date(2026, 11, 30, 15).getTime();

  test.each([
    ["2026-12-24", new Date(2026, 11, 24)],
    ["2026-1-5", new Date(2026, 0, 5)],
    ["today", new Date(2026, 11, 30)],
    ["yesterday", new Date(2026, 11, 29)],
    ["2026-02-31", null],
    ["24.12.2026", null],
  ])("%s", (text, expected) => {
    expect(dayOf(text, now)).toEqual(expected);
  });

  test("ids follow the time", () => {
    // Discord's own example.
    expect(BigInt(idAt(1_462_015_105_796)) >> 22n).toBe(175_928_847_299_117_063n >> 22n);
    expect(idAt(0)).toBe("0");
  });
});
