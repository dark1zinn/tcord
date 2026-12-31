import { describe, expect, test } from "bun:test";
import { contrast } from "../../../src/core/color.ts";
import { GLYPHS } from "../../../src/core/glyphs.ts";
import type { ChatMessage } from "../../../src/engine/generated/ChatMessage.ts";
import * as cdn from "../../../src/render/cdn.ts";
import { lineWidth, plainText, type Row, wrap } from "../../../src/render/line.ts";
import { humanSize } from "../../../src/render/files.ts";
import {
  hasControls,
  hasSpoilers,
  isGrouped,
  linksOf,
  plainOf,
  renderMessage,
} from "../../../src/render/message.ts";
import type { MessageOptions } from "../../../src/render/page.ts";
import { dayLabel } from "../../../src/render/time.ts";
import { attachment, embed, message, snapshot, user } from "../../fakes/build.ts";

const SENT = Date.UTC(2026, 0, 1, 15, 30);
const ANA = user({ id: "2", username: "ana", global_name: "Ana" });
const BRUNO = user({ id: "3", username: "bruno" });

const OPTIONS: MessageOptions = {
  width: 40,
  glyphs: GLYPHS.unicode,
  waitsUntil: null,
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
  guildId: null,
  me: "1",
  retryHint: "R retry",
};

const say = (content: string, fields: Partial<ChatMessage> = {}): ChatMessage =>
  message("50", "101", ANA, content, { timestamp: SENT, ...fields });

const render = (sent: ChatMessage, options: Partial<MessageOptions> = {}, grouped = false): Row[] =>
  renderMessage(sent, grouped, { ...OPTIONS, ...options });

const text = (rows: Row[]): string => rows.map(({ spans }) => plainText(spans)).join("\n");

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
    expect(text(render(say("Yes.", { kind: 19 })))).toContain(
      "The original message is not available.",
    );
  });

  test("a quote never shows what is hidden", () => {
    const box = (spoiler: boolean) => ({
      type: "container" as const,
      color: null,
      spoiler,
      components: [{ type: "text" as const, content: "the butler" }],
    });
    const hidden = message("49", "101", BRUNO, "", { components: [box(true)] });
    const quote = (referenced: ChatMessage, reveal = false): string =>
      text(render(say("Yes.", { referenced, kind: 19 }), { width: 60, reveal }));
    expect(quote(hidden)).toContain("╭ bruno: [spoiler]");
    expect(quote({ ...hidden, components: [box(false)] })).toContain("╭ bruno: the butler");
    // Copying is a wish to have the text.
    expect(plainOf(hidden)).toBe("the butler");
    // Longer than any quote, so its end is far from its start.
    const long = message("49", "101", BRUNO, `||${"butler ".repeat(200)}||`);
    expect(quote(long)).not.toContain("butler");
    expect(quote(long, true)).toContain("butler");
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
    const log = attachment("crash report from yesterday evening.log", {
      size: 14_336,
      contentType: "text/plain",
    });
    const rows = render(
      say("", { attachments: [log], stickers: [{ id: "1", name: "Wave", format: 3 }] }),
    );
    expect(text(rows)).toBe(
      "Ana  15:30\n[sticker: Wave]\n▤ crash report from yesterday… (14.0 KB)",
    );
    expect(rows[2]?.spans[1]).toMatchObject({ link: log.url, underline: true });
    expect([humanSize(5), humanSize(3 * 1024 ** 2), humanSize(5 * 1024 ** 3)]).toEqual([
      "5 B",
      "3.0 MB",
      "5.0 GB",
    ]);
  });

  test("a voice message has its length, and a described picture its description", () => {
    const voice = attachment("voice-message.ogg", { contentType: "audio/ogg", seconds: 64.6 });
    const cat = attachment("cat.png", { contentType: "image/png", description: "A cat asleep" });
    expect(text(render(say("", { attachments: [voice, cat] })))).toBe(
      "Ana  15:30\n~ Voice message · 1:05\n▣ cat.png (1 B)\n  A cat asleep",
    );
  });

  test("a spoiler is hidden until it is asked for", () => {
    const files = [
      attachment("end.png", { spoiler: true, contentType: "image/png", width: 9, height: 9 }),
      attachment("SPOILER_old.txt"),
    ];
    const hidden = render(say("", { attachments: files }), { pictures: true });
    expect(text(hidden)).toContain("[spoiler: end.png] (1 B)");
    expect(text(hidden)).toContain("[spoiler: SPOILER_old.txt] (1 B)");
    expect(hidden.every(({ pictures }) => pictures === undefined)).toBe(true);
    const shown = render(say("", { attachments: files }), { pictures: true, reveal: true });
    expect(shown[1]?.pictures).toHaveLength(1);
    expect(text(shown)).toContain("▤ SPOILER_old.txt");
  });

  test("an embed shows all of its parts", () => {
    const build = embed({
      provider: "CI",
      author: { name: "tcord", url: "https://git.test/tcord" },
      title: "Build **42**",
      url: "https://git.test/42",
      description: "All green",
      fields: [
        { name: "Branch", value: "main", inline: true },
        { name: "Notes", value: "- one\n- two", inline: true },
        { name: "\u200b", value: "no name", inline: false },
      ],
      image: picture("https://git.test/graph%20one.png", 10, 10),
      footer: "run by bot",
      timestamp: SENT,
      color: 0xff0000,
    });
    const rows = render(say("", { embeds: [build] }));
    expect(text(rows).split("\n").slice(1)).toEqual([
      "│ CI",
      "│ tcord",
      "│ Build 42",
      "│ All green",
      "│ Branch  main",
      "│ Notes",
      "│ • one",
      "│ • two",
      "│ no name",
      "│ ▣ graph one.png",
      "│ run by bot · Today 15:30",
    ]);
    expect(linksOf(say("", { embeds: [build] }), { ...OPTIONS, names: [] })).toEqual([
      "https://git.test/42",
      "https://git.test/graph%20one.png",
    ]);
  });

  test("a forward shows what it carries and where it comes from", () => {
    const sent = say("", {
      origin: { messageId: "3", channelId: "11", guildId: "100" },
      names: [{ kind: "channel", id: "11", name: "news", color: null }],
      snapshots: [
        snapshot("It is **out**\nToday", {
          timestamp: SENT - 86_400_000,
          attachments: [attachment("notes.txt")],
        }),
      ],
    });
    expect(text(render(sent, { width: 60 }))).toBe(
      "Ana  15:30\n» Forwarded from #news · Yesterday 15:30\n│ It is out\n│ Today\n│ ▤ notes.txt (1 B)",
    );
    expect(text(render({ ...sent, origin: null }))).toContain("» Forwarded · Yesterday");
    expect(plainOf(sent)).toBe("It is **out**\nToday");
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
    expect(text(render(say(" "), { width: 80 }))).toContain(
      "[this message has something Tcord cannot show yet]",
    );
    expect(text(render(say("", { flags: 1 << 7 })))).toContain("The app is working on an answer…");
    expect(text(render(say("psst", { flags: 1 << 6 })))).toEndWith("psst\nOnly you can see this.");
  });

  test("a layout is shown with all of its parts", () => {
    const button = {
      type: "button" as const,
      label: null,
      emoji: null,
      url: null,
      disabled: false,
    };
    const logo = attachment("logo.png", { size: 0, description: "Our logo" });
    const app = say("", {
      flags: 1 << 15,
      // They belong where the layout puts them.
      attachments: [attachment("game.zip")],
      components: [
        {
          type: "container",
          color: 0xff0000,
          spoiler: false,
          components: [
            {
              type: "section",
              components: [{ type: "text", content: "## Update\nSee <#11> https://a.test" }],
              accessory: { type: "gallery", items: [logo] },
            },
            { type: "separator", divider: true },
            { type: "file", file: attachment("game.zip", { size: 2048 }) },
            { type: "container", components: [], color: null, spoiler: true },
          ],
        },
        {
          type: "row",
          components: [
            { ...button, label: "Accept", emoji: { id: null, name: "👍", animated: false } },
            { ...button, label: "Docs", url: "https://docs.test/" },
            { ...button, emoji: { id: "1", name: "cat", animated: false } },
          ],
        },
        { type: "row", components: [{ type: "menu", placeholder: "Pick one", disabled: false }] },
        { type: "unknown", kind: 99 },
      ],
      names: [{ kind: "channel", id: "11", name: "news", color: null }],
    });
    expect(text(render(app))).toBe(
      [
        "Ana  15:30",
        "│ Update",
        "│ See #news https://a.test",
        "│ ▤ logo.png",
        "│   Our logo",
        `│ ${"─".repeat(38)}`,
        "│ ▤ game.zip (2.0 KB)",
        "│ │ █ [spoiler]",
        "[ 👍 Accept ] [ Docs ] [ :cat: ]",
        "[ Pick one ▾ ]",
        "! [a part Tcord does not know yet: 99]",
      ].join("\n"),
    );
    expect(text(render(app, { width: 16 }))).toContain("[ 👍 Accept ]\n[ Docs ]\n[ :cat: ]");
    expect(linksOf(app, { ...OPTIONS, names: [] })).toContain("https://docs.test/");
    expect(plainOf(app)).toStartWith("## Update");
    expect([hasControls(app), hasSpoilers(app)]).toEqual([true, true]);
    // The same in a forward.
    const { content, flags, components, attachments } = app;
    const copy = snapshot(content, { flags, components, attachments });
    expect(text(render(say("", { snapshots: [copy] })))).toContain("│ [ 👍 Accept ] [ Docs ]");
  });

  test("reactions are counted, and the user's own stand out", () => {
    const emoji = (name: string, id: string | null = null) => ({ id, name, animated: false });
    const reactions = [
      { emoji: emoji("👍"), count: 4, me: false },
      { emoji: emoji("tada", "1"), count: 2, me: true },
    ];
    const rows = render(say("hi", { reactions }));
    expect(text(rows)).toEndWith("hi\n[👍 4] [:tada: 2*]");
    expect(rows.at(-1)?.spans.at(-1)?.bold).toBe(true);
    const drawn = render(say("hi", { reactions }), { pictures: true, inline: true }).at(-1);
    expect(drawn?.spans.find(({ picture }) => picture)?.picture?.url).toContain("/emojis/1.png");
    expect(text(render(say("hi", { reactions }), { width: 12 }))).toEndWith("[👍 4]\n[:tada: 2*]");
  });

  test("a poll shows its answers and votes", () => {
    const answer = (id: number, name: string, votes: number, voted = false) => ({
      id,
      text: name,
      emoji: null,
      votes,
      voted,
    });
    const poll = {
      question: "Aliens?",
      answers: [answer(1, "Yes", 3, true), answer(2, "No", 1)],
      ends: SENT + 3_600_000,
      multiple: true,
      counted: true,
    };
    expect(text(render(say("", { poll }), { width: 80 }))).toBe(
      [
        "Ana  15:30",
        "Aliens?",
        "● Yes  ████████░░  75%  3",
        "○ No   ███░░░░░░░  25%  1",
        "4 votes · ends Today 16:30 · several answers possible",
      ].join("\n"),
    );
    expect(text(render(say("", { poll }), { width: 24 }))).toContain(
      "● Yes\n  ████████░░  75%  3\n○ No\n",
    );
    expect(text(render(say("", { poll }), { width: 19 }))).toContain("● Yes\n    75%  3\n");
    const unknown = { ...poll, counted: false };
    expect(text(render(say("", { poll: unknown })))).toContain("the votes are not known");
    expect(text(render(say("", { poll: unknown })))).not.toContain("%");
    expect(text(render(say("", { poll }), { now: poll.ends }))).toContain("4 votes · ended");
    expect(plainOf(say("", { poll }))).toBe("Aliens?\n- Yes\n- No");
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
  const shot = attachment("shot.png", {
    url: "https://cdn.discordapp.com/a/shot.png?ex=1&hm=2",
    proxyUrl: "https://media.discordapp.net/a/shot.png?ex=1&hm=2",
    contentType: "image/png",
    width: 1600,
    height: 800,
  });

  test("an attachment takes the cells it needs, in a size made for them", () => {
    const rows = render(say("look", { attachments: [shot] }), { ...drawn, width: 200 });
    expect(rows).toHaveLength(2 + 15);
    expect(rows.at(-1)?.pictures).toEqual([
      {
        picture: {
          url: `${shot.proxyUrl}&width=600&height=300`,
          animated: false,
          cols: 60,
          rows: 15,
          fit: "contain",
          link: shot.url,
        },
        row: 14,
        x: 0,
      },
    ]);
    const small = { ...shot, width: 20, height: 20 };
    const [, picturePart] = render(say("", { attachments: [small] }), drawn);
    expect(picturePart?.pictures?.[0]?.picture).toMatchObject({ cols: 2, rows: 1 });
  });

  test("text stands in where pictures cannot be drawn or loaded", () => {
    const sent = say("<:cat:1>", { attachments: [shot] });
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
    // Without its link in the text it would be blank.
    expect(text(render(say("", { embeds: [gif] })))).toContain(url);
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
    const files = [
      attachment(content, { description: content }),
      attachment(content, { spoiler: true }),
      attachment(content, { contentType: "image/png", width: 5000, height: 10 }),
    ];
    const parts = embed({
      title: content,
      description: content,
      author: { name: content, url: null },
      fields: [{ name: content, value: content, inline: true }],
      image: picture("https://a.b/%E0%A4%A.png", 4000, 100),
      footer: content,
      provider: content,
    });
    const sent = say(content, {
      authorName: content,
      attachments: files,
      embeds: [parts],
      components: [
        { type: "text", content },
        {
          type: "container",
          color: 1,
          spoiler: false,
          components: [
            { type: "gallery", items: files },
            { type: "separator", divider: true },
            { type: "button", label: content, emoji: null, url: null, disabled: true },
            { type: "menu", placeholder: content, disabled: false },
          ],
        },
      ],
      snapshots: [snapshot(content, { attachments: files, embeds: [parts] })],
      stickers: [{ id: "1", name: content, format: 3 }],
      reactions: [{ emoji: { id: "1", name: content, animated: false }, count: 1e9, me: true }],
      poll: {
        question: content,
        answers: [
          {
            id: 1,
            text: content,
            emoji: { id: null, name: content, animated: false },
            votes: 1e6,
            voted: true,
          },
        ],
        ends: SENT,
        multiple: true,
        counted: true,
      },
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
          for (const { spans, pictures: parts = [] } of rows) {
            expect(lineWidth(spans)).toBeLessThanOrEqual(width);
            for (const { x, picture } of parts) expect(x + picture.cols).toBeLessThanOrEqual(width);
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
