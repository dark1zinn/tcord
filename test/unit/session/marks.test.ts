import { describe, expect, test } from "bun:test";
import type { NameRef } from "../../../src/engine/generated/NameRef.ts";
import { decode, encode, type Marked, moveMarks } from "../../../src/session/marks.ts";

const names: NameRef[] = [
  { kind: "user", id: "3", name: "Ana", color: null },
  { kind: "role", id: "7", name: "Mods", color: null },
  { kind: "channel", id: "9", name: "general", color: null },
];
const CONTENT = "hi <@3> and <@&7>, see <#9> <a:wave:77> <@404>";

test("a message shows names and is sent with ids again", () => {
  const typed = decode(CONTENT, names);
  expect(typed.text).toBe("hi @Ana and @Mods, see #general :wave: <@404>");
  expect(encode(typed)).toBe(CONTENT);
});

describe("editing", () => {
  const start = decode("a <@3> b <@&7> c", names);

  /** Replace `from` to `to` as typing does, with the cursor behind it. */
  function change(typed: Marked, from: number, to: number, text: string): Marked {
    const after = typed.text.slice(0, from) + text + typed.text.slice(to);
    return { text: after, marks: moveMarks(typed, after, from + text.length) };
  }

  test.each([
    ["before both", 0, 0, "@A", "@Aa <@3> b <@&7> c"],
    ["right before one", 2, 2, "@", "a @<@3> b <@&7> c"],
    ["right behind one", 6, 6, "!", "a <@3>! b <@&7> c"],
    ["between", 6, 9, "", "a <@3><@&7> c"],
    ["at the end", 16, 16, "@Ana", "a <@3> b <@&7> c@Ana"],
    ["inside of one", 4, 4, "x", "a @Axna b <@&7> c"],
    ["its last letter", 5, 6, "", "a @An b <@&7> c"],
    ["over both", 0, 14, "x", "x c"],
  ])("%s", (_, from, to, text, sent) => {
    expect(encode(change(start, from, to, text))).toBe(sent);
  });

  test("another text has no marks", () => {
    expect(moveMarks(start, "something else", 3)).toEqual([]);
  });
});
