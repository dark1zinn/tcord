/** Ported from the Python version, with every case it had. */
import { describe, expect, test } from "bun:test";
import { GLYPHS } from "../../../src/core/glyphs.ts";
import type { NameRef } from "../../../src/engine/generated/NameRef.ts";
import { plainText, type Span } from "../../../src/render/line.ts";
import {
  CUSTOM_EMOJI,
  markdown,
  type MarkdownOptions,
  preview,
} from "../../../src/render/markdown.ts";

const NOW = Date.UTC(2026, 0, 31, 12);
const FIXED = Date.UTC(2026, 0, 31, 15, 5, 9) / 1000;

const NAMES: NameRef[] = [
  { kind: "user", id: "123", name: "ada", color: null },
  { kind: "user", id: "456", name: "grace", color: null },
  { kind: "role", id: "5", name: "mods", color: 0xff0000 },
  { kind: "role", id: "6", name: "plain", color: null },
  { kind: "channel", id: "7", name: "general", color: null },
];

const OPTIONS: MarkdownOptions = {
  glyphs: GLYPHS.unicode,
  clock: "24h",
  now: NOW,
  names: NAMES,
  roleInk: (color) => `#${color.toString(16).padStart(6, "0")}`,
};

const read = (text: string, options: Partial<MarkdownOptions> = {}) =>
  markdown(text, { ...OPTIONS, ...options });

const plain = (text: string, options: Partial<MarkdownOptions> = {}): string =>
  read(text, options)
    .map(({ first, spans }) => plainText(first) + plainText(spans))
    .join("\n");

/** The span that contains `part`. */
function span(text: string, part: string, options: Partial<MarkdownOptions> = {}): Span {
  const found = read(text, options)
    .flatMap(({ first, spans }) => [...first, ...spans])
    .find((candidate) => candidate.text.includes(part));
  if (!found) throw new Error(`no ${part} in ${plain(text, options)}`);
  return found;
}

test.each([
  ["**bold**", "bold", "bold", { bold: true }],
  ["*italic*", "italic", "italic", { italic: true }],
  ["_italic_", "italic", "italic", { italic: true }],
  ["__under__", "under", "under", { underline: true }],
  ["~~gone~~", "gone", "gone", { strike: true }],
  ["***both***", "both", "both", { bold: true, italic: true }],
  ["**bold *both* end**", "bold both end", "both", { bold: true, italic: true }],
  ["**bold *both* end**", "bold both end", "bold", { bold: true }],
  ["*a **b** c*", "a b c", "b", { bold: true, italic: true }],
  ["a [site](https://x.y/z) end", "a site end", "site", { link: "https://x.y/z", underline: true }],
  ["see https://a.b/c.", "see https://a.b/c.", "https", { link: "https://a.b/c" }],
  ["(https://a.b/c_(d))", "(https://a.b/c_(d))", "https", { link: "https://a.b/c_(d)" }],
])("%s", (text, expected, part, style) => {
  expect(plain(text)).toBe(expected);
  expect(span(text, part)).toMatchObject(style);
});

test.each(["**open", "*a", "~~x", "||x", "`x", "snake_case_name", "2 * 3 * 4", "** a **", "****"])(
  "%s is ordinary text",
  (text) => {
    expect(plain(text)).toBe(text);
    expect(read(text)[0]?.spans).toEqual([{ text }]);
  },
);

test("text that looks like another program's markup stays text", () => {
  for (const text of ["[/nope]", "[@click=app.quit]", "[bold]x[/]", "<b>x</b>", "{red}x"]) {
    expect(read(text)[0]?.spans).toEqual([{ text }]);
  }
});

describe("code", () => {
  test.each([
    ["`**not bold**`", "**not bold**"],
    ["`<@123>`", "<@123>"],
    ["`[a](https://x.y)`", "[a](https://x.y)"],
    ["`http://a.b`", "http://a.b"],
    ["`<:cat:1>`", "<:cat:1>"],
  ])("%s is shown as it is", (text, expected) => {
    expect(read(text)[0]?.spans).toEqual([{ text: expected, bg: "surface" }]);
  });

  test("blocks keep their lines and name their language", () => {
    const lines = read("```py\nx = 1 *y* <@123>\n  z\n```");
    expect(lines.map(({ spans }) => plainText(spans))).toEqual(["x = 1 *y* <@123>", "  z"]);
    expect(lines.map(({ code }) => code)).toEqual([{ language: "py" }, { language: null }]);
    expect(read("```hello world```")).toMatchObject([
      { spans: [{ text: "hello world" }], code: { language: null } },
    ]);
  });

  test("text around a block is still formatted, without empty lines", () => {
    expect(plain("**a**\n```\nb\n```\n*c*")).toBe("a\nb\nc");
    expect(span("**a**\n```\nb\n```\n*c*", "c").italic).toBe(true);
  });
});

test.each([
  [String.raw`\*not italic\*`, "*not italic*"],
  [String.raw`\<@123>`, "<@123>"],
  [String.raw`\`no code\``, "`no code`"],
  [String.raw`\~\~no\~\~`, "~~no~~"],
  [String.raw`C:\dir`, String.raw`C:\dir`],
])("%s is escaped", (text, expected) => {
  expect(plain(text)).toBe(expected);
  for (const { spans } of read(text)) {
    for (const part of spans) expect(Object.keys(part)).toEqual(["text"]);
  }
});

describe("mentions", () => {
  test("have the names of what they point to", () => {
    expect(plain("hi <@123> and <@!456>")).toBe("hi @ada and @grace");
    expect(span("hi <@123>", "@ada")).toMatchObject({ fg: "accent", bold: true });
    expect(plain("<@999>")).toBe("@unknown-user");
    expect(plain("<#7> <#8>")).toBe("#general #unknown-channel");
    expect(plain("run </ban user:123> now")).toBe("run /ban user now");
    expect(plain("@everyone and @here")).toBe("@everyone and @here");
    expect(span("@everyone and @here", "@here").bold).toBe(true);
  });

  test("of roles have their colour", () => {
    expect(span("<@&5>", "@mods")).toMatchObject({ fg: "#ff0000", bold: true });
    expect(span("<@&6>", "@plain")).toMatchObject({ fg: "accent" });
    expect(plain("<@&404>")).toBe("@unknown-role");
  });
});

test("custom emoji are pictures where they can be, else names", () => {
  expect(plain("<:wave:12> <a:dance:56>")).toBe(":wave: :dance:");
  const seen: [string, boolean][] = [];
  const emoji = (id: string, animated: boolean): Span | null => {
    seen.push([id, animated]);
    return id === "1" ? { text: "  " } : null;
  };
  expect(plain("hi <:cat:1> and <a:dog:2>", { emoji })).toBe("hi    and :dog:");
  expect(seen).toEqual([
    ["1", false],
    ["2", true],
  ]);
  expect([..."<a:x:1><:y:2>".matchAll(CUSTOM_EMOJI)].map(([, ...parts]) => parts)).toEqual([
    ["a", "x", "1"],
    ["", "y", "2"],
  ]);
});

describe("times", () => {
  test.each([
    ["", "January 31, 2026 15:05"],
    [":t", "15:05"],
    [":T", "15:05:09"],
    [":d", "2026-01-31"],
    [":D", "January 31, 2026"],
    [":f", "January 31, 2026 15:05"],
    [":F", "Saturday, January 31, 2026 15:05"],
  ])("style %s", (style, expected) => {
    expect(plain(`<t:${FIXED}${style}>`)).toBe(expected);
  });

  test("with twelve hours", () => {
    expect(plain(`<t:${FIXED}:t>`, { clock: "12h" })).toBe("3:05 PM");
    expect(plain(`<t:${FIXED}:T>`, { clock: "12h" })).toBe("3:05:09 PM");
    expect(plain(`<t:${Date.UTC(2026, 0, 31) / 1000}:t>`, { clock: "12h" })).toBe("12:00 AM");
  });

  test.each([
    [3 * 3600 + 309, "in 3 hours"],
    [300, "in 5 minutes"],
    [-3 * 3600, "3 hours ago"],
    [-2 * 86_400, "2 days ago"],
    [-1, "1 second ago"],
    [40, "in 40 seconds"],
    [-40 * 86_400, "1 month ago"],
    [800 * 86_400, "in 2 years"],
  ])("%d seconds from now", (offset, expected) => {
    expect(plain(`<t:${NOW / 1000 + offset}:R>`)).toBe(expected);
  });

  test("no calendar has are shown as written", () => {
    expect(plain("<t:99999999999999999999:f>")).toBe("<t:99999999999999999999:f>");
  });
});

test("spoilers are hidden until they are asked for", () => {
  expect(plain("||secret||")).toBe("██████");
  expect(plain("||漢字||")).toBe("████");
  expect(plain("||a **b**||", { reveal: true })).toBe("a b");
  // Whatever Discord takes for a spoiler must not be readable here.
  for (const hidden of [
    "|| secret ||",
    "||secret\nmore secret||",
    "||```\nsecret\n```||",
    "||`secret`||",
    "**||secret||** ||more **secret**||",
    "> || secret ||",
    "||secret||||secret||",
    "- a ||secret|| b\n- ||\nsecret\n||",
    "https://a.test/||secret||",
    `${"*".repeat(20)}||secret||${"*".repeat(20)}`,
  ]) {
    expect(plain(hidden)).not.toContain("secret");
    expect(plain(hidden, { reveal: true })).toContain("secret");
  }
  expect(plain("||one\ntwo||")).toBe("███\n███");
  expect(plain("|| one\ntwo ||", { reveal: true })).toBe("one\ntwo");
  // These are not spoilers there either.
  expect(plain("\\||a||")).toBe("||a||");
  expect(plain("`a || b || c`")).toBe("a || b || c");
  expect(plain("a || b")).toBe("a || b");
});

describe("blocks", () => {
  test("quotes have a bar on every row", () => {
    expect(plain("> quoted")).toBe("│ quoted");
    expect(plain(">>> first\nsecond\n# third")).toBe("│ first\n│ second\n│ third");
    expect(plain(">>> a\n```\nb\n```")).toBe("│ a\n│ b");
    expect(plain(">quoted")).toBe(">quoted");
    expect(read("> quoted")[0]?.rest).toEqual([{ text: "│ ", fg: "border" }]);
  });

  test("headings, small print and lists", () => {
    for (const text of ["# Title", "## Title", "### Title"]) {
      expect(span(text, "Title").bold).toBe(true);
      expect(plain(text)).toBe("Title");
    }
    expect(span("-# small", "small").fg).toBe("muted");
    expect(plain("#nothing")).toBe("#nothing");
    expect(plain("- one\n* two\n  - three")).toBe("• one\n• two\n  • three");
    expect(span("# hi <@123>", "@ada").bold).toBe(true);
  });

  test("in ASCII", () => {
    const ascii = { glyphs: GLYPHS.ascii };
    expect(plain("||ab||", ascii)).toBe("##");
    expect(plain("> q\n- one", ascii)).toBe("| q\n- one");
  });
});

test("a preview is one line of plain text", () => {
  const text = "**a**  <@123>\n```js\ncode\n```\n[x](https://y.z)";
  expect(preview(text, OPTIONS)).toBe("a @ada code x");
});

test("hostile text is read quickly", () => {
  const mixed = "**b** *i* `c` <@123> [l](https://x.y) ||s|| ~~x~~ __u__ _i_ \\* *open > q\n";
  const texts = [
    mixed.repeat(60),
    "*_~|".repeat(1000),
    "[".repeat(4000),
    "*a **b ".repeat(600),
    `https://${")".repeat(4000)}`,
    "`".repeat(4001),
    "<@".repeat(2000),
    "> ".repeat(2000),
  ];
  for (const text of texts) {
    const started = performance.now();
    read(text.slice(0, 4000));
    expect(performance.now() - started).toBeLessThan(100);
  }
});
