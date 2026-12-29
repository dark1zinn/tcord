import { describe, expect, test } from "bun:test";
import { contrast } from "../../../src/core/color.ts";
import { GLYPHS } from "../../../src/core/glyphs.ts";
import type { ChatMessage } from "../../../src/engine/generated/ChatMessage.ts";
import type { Embed } from "../../../src/engine/generated/Embed.ts";
import * as cdn from "../../../src/render/cdn.ts";
import { lineWidth, plainText, type Row, wrap } from "../../../src/render/line.ts";
import {
  humanSize,
  isGrouped,
  linksOf,
  type MessageOptions,
  renderMessage,
} from "../../../src/render/message.ts";
import { dayLabel } from "../../../src/render/time.ts";
import { message, user } from "../../fakes/build.ts";

const SENT = Date.UTC(2026, 0, 1, 15, 30);
const ANA = user({ id: "2", username: "ana", global_name: "Ana" });
const BRUNO = user({ id: "3", username: "bruno" });

const OPTIONS: MessageOptions = {
  width: 40,
  glyphs: GLYPHS.unicode,
  density: "cozy",
  timestamps: true,
  clock: "24h",
  now: SENT + 60_000,
  background: "#1e1f22",
  avatars: false,
  pictures: false,
  inline: false,
  cell: { width: 10, height: 20 },
  broken: () => false,
  reveal: false,
  retryHint: "R retry",
};

const say = (content: string, fields: Partial<ChatMessage> = {}): ChatMessage =>
  message("50", "101", ANA, content, { timestamp: SENT, ...fields });

const render = (sent: ChatMessage, options: Partial<MessageOptions> = {}, grouped = false): Row[] =>
  renderMessage(sent, grouped, { ...OPTIONS, ...options });

const text = (rows: Row[]): string => rows.map(({ spans }) => plainText(spans)).join("\n");

const embed = (fields: Partial<Embed>): Embed => ({
  kind: "rich",
  title: null,
  description: null,
  url: null,
  image: null,
  thumbnail: null,
  video: null,
  ...fields,
});

const picture = (url: string, width: number, height: number) => ({
  url,
  proxyUrl: null,
  width,
  height,
});

describe("wrapping", () => {
  const lines = (content: string, max: number) =>
    wrap([{ text: content }], max).map((line) => plainText(line));

  test("breaks between words and splits what is longer than a line", () => {
    expect(lines("one two three", 7)).toEqual(["one two", "three"]);
    expect(lines("abcdefghij xy", 4)).toEqual(["abcd", "efgh", "ij", "xy"]);
    expect(lines("  indented text", 10)).toEqual(["  indented", "text"]);
    expect(lines("", 5)).toEqual([""]);
    expect(lines("漢字漢字 ab", 5)).toEqual(["漢字", "漢字", "ab"]);
    expect(lines("漢", 1)).toEqual(["漢"]);
    expect(lines("👩‍👩‍👧👩‍👩‍👧👩‍👩‍👧", 4)).toEqual(["👩‍👩‍👧👩‍👩‍👧", "👩‍👩‍👧"]);
  });

  test("keeps styles, and words that go over several spans", () => {
    const line = [{ text: "an un" }, { text: "believ", bold: true }, { text: "able end" }];
    expect(wrap(line, 12)).toEqual([
      [{ text: "an" }],
      [{ text: "un" }, { text: "believ", bold: true }, { text: "able" }],
      [{ text: "end" }],
    ]);
  });
});

describe("the parts of a message", () => {
  test("a header, and the text below it", () => {
    expect(text(render(say("Has anyone tried the new build on macOS?")))).toBe(
      "Ana  15:30\nHas anyone tried the new build on macOS?",
    );
    expect(text(render(say("hi"), { clock: "12h" }))).toBe("Ana  3:30 PM\nhi");
    expect(text(render(say("hi"), { timestamps: false }))).toBe("Ana\nhi");
    expect(text(render(say("hi"), {}, true))).toBe("hi");
  });

  test("messages close together share a header", () => {
    const first = say("one");
    const later = (minutes: number, fields: Partial<ChatMessage> = {}) =>
      say("two", { timestamp: SENT + minutes * 60_000, ...fields });
    expect(isGrouped(first, later(5))).toBe(true);
    expect(isGrouped(first, later(8))).toBe(false);
    expect(isGrouped(first, later(1, { author: BRUNO }))).toBe(false);
    expect(isGrouped(first, later(1, { kind: 19 }))).toBe(false);
    expect(isGrouped(undefined, first)).toBe(false);
    const midnight = say("late", { timestamp: Date.UTC(2026, 0, 1, 23, 59) });
    expect(isGrouped(midnight, say("early", { timestamp: Date.UTC(2026, 0, 2) }))).toBe(false);
  });

  test("names of any colour can be read", () => {
    const [header] = render(say("x", { authorColor: 0x101010 }));
    const ink = header?.spans[0]?.fg;
    expect(contrast(ink as `#${string}`, OPTIONS.background)).toBeGreaterThanOrEqual(4.5);
  });

  test("a reply quotes one line", () => {
    const referenced = message("49", "101", BRUNO, "**Works** for me\nbut images need kitty");
    expect(text(render(say("Yes.", { referenced, kind: 19 })))).toBe(
      "Ana  15:30\n╭ bruno: Works for me but images need k…\nYes.",
    );
    expect(text(render(say("Yes.", { kind: 19 })))).toContain("The original message was deleted.");
  });

  test("lists, quotes and code keep their shape when they wrap", () => {
    const rows = render(say("- one two three\n> four five six\n```js\nlet a = 1234567;\n```"), {
      width: 12,
    });
    expect(text(rows.slice(1)).split("\n")).toEqual([
      "• one two",
      "  three",
      "│ four five",
      "│ six",
      " js",
      " let a =",
      " 1234567;",
    ]);
    expect(rows.filter(({ fill }) => fill === "surface")).toHaveLength(3);
  });

  test("edited, pending and failed messages say so", () => {
    expect(text(render(say("hi", { editedTimestamp: SENT })))).toEndWith("hi (edited)");
    const pending = { state: "pending" as const };
    expect(text(render(say("hi", pending), { now: SENT + 500 }))).toEndWith("hi");
    expect(text(render(say("hi", pending)))).toEndWith("hi\nsending…");
    expect(text(render(say("hi", { state: "failed" })))).toEndWith("hi\n! Not sent. R retry");
  });

  test("files have their size and stickers their name", () => {
    const attachment = {
      filename: "crash report from yesterday evening.log",
      url: "https://cdn.discordapp.com/crash.log",
      proxyUrl: null,
      size: 14_336,
      contentType: "text/plain",
      width: null,
      height: null,
    };
    const rows = render(
      say("", { attachments: [attachment], stickers: [{ id: "1", name: "Wave", format: 3 }] }),
    );
    expect(text(rows)).toBe(
      "Ana  15:30\n[sticker: Wave]\n▤ crash report from yesterday… (14.0 KB)",
    );
    expect(rows[2]?.spans[1]).toMatchObject({ link: attachment.url, underline: true });
    expect([humanSize(5), humanSize(3 * 1024 ** 2), humanSize(5 * 1024 ** 3)]).toEqual([
      "5 B",
      "3.0 MB",
      "5.0 GB",
    ]);
  });

  test("an embed has a bar and a limit", () => {
    const description = Array.from({ length: 12 }, (_, line) => `line ${line}`).join("\n");
    const rows = render(say("", { embeds: [embed({ title: "News", description })] }));
    expect(text(rows).split("\n").slice(1, 4)).toEqual(["│ News", "│ line 0", "│ line 1"]);
    expect(text(rows)).toEndWith("│ …");
    expect(rows).toHaveLength(8);
  });

  test("a thread shows its name and size", () => {
    const thread = {
      id: "60",
      kind: "publicThread" as const,
      name: "release-notes",
      guildId: "100",
      position: 0,
      parentId: "101",
      lastMessageId: null,
      topic: null,
      recipients: [],
      ownerId: null,
      threadMetadata: null,
      messageCount: 12,
      joined: true,
    };
    expect(text(render(say("Released", { thread })))).toEndWith("↳ release-notes · 12 messages");
  });

  test("nothing is blank", () => {
    expect(text(render(say("", { kind: 7 })))).toContain("[a notice Tcord cannot show yet]");
    expect(text(render(say(" "), { width: 80 }))).toContain(
      "[a kind of message Tcord cannot show yet]",
    );
  });

  test("a compact message starts on the author's line", () => {
    const sent = say("one two three four five six seven eight");
    expect(text(render(sent, { density: "compact", width: 26 }))).toBe(
      "15:30 Ana one two three\n  four five six seven\n  eight",
    );
    const code = say("```\nx\n```");
    expect(text(render(code, { density: "compact" }))).toBe("15:30 Ana \n   x");
  });
});

describe("pictures", () => {
  const drawn = { pictures: true, inline: true };
  const attachment = {
    filename: "shot.png",
    url: "https://cdn.discordapp.com/a/shot.png?ex=1&hm=2",
    proxyUrl: "https://media.discordapp.net/a/shot.png?ex=1&hm=2",
    size: 1,
    contentType: "image/png",
    width: 1600,
    height: 800,
  };

  test("an attachment takes the cells it needs, in a size made for them", () => {
    const rows = render(say("look", { attachments: [attachment] }), { ...drawn, width: 200 });
    expect(rows).toHaveLength(2 + 15);
    expect(rows.at(-1)?.pictures).toEqual([
      {
        picture: {
          url: `${attachment.proxyUrl}&width=600&height=300`,
          animated: false,
          cols: 60,
          rows: 15,
          fit: "contain",
        },
        row: 14,
        x: 0,
      },
    ]);
    const small = { ...attachment, width: 20, height: 20 };
    const [, picturePart] = render(say("", { attachments: [small] }), drawn);
    expect(picturePart?.pictures?.[0]?.picture).toMatchObject({ cols: 2, rows: 1 });
  });

  test("text stands in where pictures cannot be drawn or loaded", () => {
    const sent = say("<:cat:1>", { attachments: [attachment] });
    const words = "Ana  15:30\n:cat:\n▣ shot.png (1 B)";
    expect(text(render(sent))).toBe(words);
    expect(text(render(sent, { ...drawn, broken: () => true }))).toBe(words);
  });

  test("emoji are small in text and large alone", () => {
    const [, inText] = render(say("hi <a:cat:1>!"), drawn);
    expect(inText?.spans.map((span) => [span.text, span.picture?.url])).toEqual([
      ["hi ", undefined],
      ["  ", "https://cdn.discordapp.com/emojis/1.gif?size=32"],
      ["!", undefined],
    ]);
    const alone = render(say("<:a:1> <:b:2><:c:3>"), { ...drawn, width: 10 });
    expect(alone.slice(1).map(({ pictures }) => pictures?.map(({ x, row }) => [x, row]))).toEqual([
      [
        [0, 0],
        [5, 0],
      ],
      [
        [0, 1],
        [5, 1],
      ],
      [[0, 0]],
      [[0, 1]],
    ]);
  });

  test("an avatar stands beside the first rows and leaves room for the rest", () => {
    const rows = render(say("hi"), { ...drawn, avatars: true });
    expect(text(rows)).toBe("     Ana  15:30\n     hi");
    expect(rows.map(({ pictures }) => pictures?.[0]?.row)).toEqual([0, 1]);
    const next = render(say("more"), { ...drawn, avatars: true }, true);
    expect(text(next)).toBe("     more");
    expect(next[0]?.pictures).toBeUndefined();
  });

  test("a GIF hides the link it came from", () => {
    const url = "https://tenor.com/view/cat";
    const gif = embed({ kind: "gifv", url, thumbnail: picture("https://x.y/cat.gif", 100, 100) });
    const rows = render(say(url, { embeds: [gif] }), drawn);
    expect(text(rows)).not.toContain("tenor");
    expect(rows[1]?.pictures?.[0]?.picture.animated).toBe(true);
    expect(text(render(say(url, { embeds: [gif] })))).toContain(url);
  });

  test("addresses follow Discord's rules", () => {
    const animated = { ...ANA, avatar: "a_1f" };
    expect(cdn.avatar(animated, null, null, 40)).toEqual({
      url: "https://cdn.discordapp.com/avatars/2/a_1f.gif?size=48",
      animated: true,
    });
    const member = { userId: "2", nick: null, avatar: "9c", roles: [] };
    expect(cdn.avatar(animated, member, "100", 40).url).toBe(
      "https://cdn.discordapp.com/guilds/100/users/2/avatars/9c.png?size=48",
    );
    expect(cdn.avatar(ANA, null, null, 40).url).toBe(
      "https://cdn.discordapp.com/embed/avatars/0.png",
    );
    expect(cdn.guildIcon("100", "9c", 20).url).toBe(
      "https://cdn.discordapp.com/icons/100/9c.png?size=32",
    );
    expect(cdn.sticker({ id: "1", name: "x", format: 3 }, 100)).toBeNull();
    expect(cdn.sticker({ id: "1", name: "x", format: 4 }, 100)?.url).toEndWith("1.gif?size=128");
  });
});

test("no row is wider than allowed, whatever the message holds", () => {
  const hostile = [
    "[/nope] [@click=app.quit]",
    "x".repeat(300),
    "漢".repeat(100),
    "\u202e\x1b[31m\u{10eeee}\t",
    "👨‍👩‍👧‍👦".repeat(30),
    "e\u0301".repeat(50),
    `> ${"long quote ".repeat(20)}`,
    `- ${"y".repeat(100)}`,
    `\`\`\`${"language".repeat(10)}\n${"z".repeat(100)}\n\`\`\``,
    "<:emoji:1>".repeat(60),
  ];
  for (const content of hostile) {
    const sent = say(content, {
      authorName: content,
      attachments: [
        {
          filename: content,
          url: "https://a.b",
          proxyUrl: null,
          size: 1,
          contentType: null,
          width: null,
          height: null,
        },
      ],
      embeds: [embed({ title: content, description: content })],
      stickers: [{ id: "1", name: content, format: 3 }],
      state: "failed",
    });
    for (const width of [30, 60, 120]) {
      for (const density of ["cozy", "compact"] as const) {
        for (const pictures of [false, true]) {
          const rows = render(sent, {
            width,
            density,
            pictures,
            inline: pictures,
            avatars: pictures,
          });
          for (const { spans } of rows) {
            expect(lineWidth(spans)).toBeLessThanOrEqual(width);
          }
        }
      }
    }
  }
});

test("links are found in the text, the files and the embeds", () => {
  const sent = say("https://a.b `https://code.test` [x](https://c.d) https://a.b", {
    embeds: [embed({ url: "https://e.f" })],
  });
  expect(linksOf(sent, { ...OPTIONS, names: [] })).toEqual([
    "https://a.b",
    "https://c.d",
    "https://e.f",
  ]);
});

test("days have names while they are near", () => {
  const now = Date.UTC(2026, 0, 31, 1);
  expect(dayLabel(Date.UTC(2026, 0, 31), now)).toBe("Today");
  expect(dayLabel(Date.UTC(2026, 0, 30, 23), now)).toBe("Yesterday");
  expect(dayLabel(Date.UTC(2026, 0, 29), now)).toBe("2026-01-29");
});
