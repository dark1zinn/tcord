import { describe, expect, test } from "bun:test";
import { GLYPHS } from "../../../src/core/glyphs.ts";
import type { ChatMessage } from "../../../src/engine/generated/ChatMessage.ts";
import { plainText } from "../../../src/render/line.ts";
import { isGrouped, renderMessage } from "../../../src/render/message.ts";
import type { MessageOptions } from "../../../src/render/page.ts";
import { embed, message, user } from "../../fakes/build.ts";

const SENT = Date.UTC(2026, 0, 1, 15, 30);
const ANA = user({ id: "2", username: "ana", global_name: "Ana" });
const EVA = user({ id: "5", username: "eva" });

const OPTIONS: MessageOptions = {
  width: 100,
  glyphs: GLYPHS.unicode,
  waitsUntil: null,
  density: "cozy",
  timestamps: false,
  clock: "24h",
  now: SENT,
  background: "#1e1f22",
  avatars: false,
  pictures: false,
  inline: false,
  cell: { width: 10, height: 20 },
  broken: () => false,
  reveal: false,
  guildId: null,
  me: "1",
  retryHint: "",
};

const notice = (kind: number, fields: Partial<ChatMessage> = {}): ChatMessage =>
  message("50", "101", ANA, "", { timestamp: SENT, kind, mentions: [EVA], ...fields });

const shown = (sent: ChatMessage, options: Partial<MessageOptions> = {}): string =>
  renderMessage(sent, false, { ...OPTIONS, ...options })
    .map(({ spans }) => plainText(spans))
    .join("\n");

const packed = (kind: string, fields: Record<string, string>, description: string | null = null) =>
  embed({
    kind,
    description,
    fields: Object.entries(fields).map(([name, value]) => ({ name, value, inline: false })),
  });

const endedCall = (participants: string[]): Partial<ChatMessage> => ({
  call: { participants, endedTimestamp: SENT + 65_000 },
});

const SENTENCES: [kind: number, fields: Partial<ChatMessage>, sentence: string][] = [
  [1, {}, "Ana added eva."],
  [2, {}, "Ana removed eva."],
  [2, { mentions: [ANA] }, "Ana left."],
  [3, { call: { participants: ["2"], endedTimestamp: null } }, "Ana started a call."],
  [3, endedCall(["1", "2"]), "Ana started a call that lasted 1:05."],
  [3, endedCall(["2"]), "You missed a call from Ana that lasted 1:05."],
  [4, { content: "Friends" }, "Ana changed the name to Friends."],
  [4, {}, "Ana removed the name of the group."],
  [5, {}, "Ana changed the picture of the group."],
  [6, {}, "Ana pinned a message."],
  [7, {}, "Ana joined the server."],
  [8, {}, "Ana boosted the server."],
  [10, { content: "3" }, "Ana boosted the server 3 times. It reached level 2."],
  [12, { content: "News" }, "Ana follows News. Its news will appear here."],
  [14, {}, "This server was removed from Server Discovery."],
  [15, {}, "This server is in Server Discovery again."],
  [18, { content: "notes" }, "Ana started the thread notes."],
  [21, {}, "The first message of this thread is not available."],
  [22, {}, "Do you know somebody for this server? Invite them."],
  [
    25,
    { subscription: { tierName: "Gold", isRenewal: true } },
    "Ana renewed the subscription Gold.",
  ],
  [27, { content: "AMA" }, "Ana started the stage AMA."],
  [28, { content: "AMA" }, "Ana ended the stage AMA."],
  [29, {}, "Ana is now a speaker."],
  [30, {}, "Ana would like to speak."],
  [31, { content: "Q&A" }, "Ana changed the topic of the stage to Q&A."],
  [32, { applicationName: "Bot" }, "Ana bought the premium version of Bot for this server."],
  [
    36,
    { content: "2026-01-01T18:00:00.000000+00:00" },
    "Ana turned on security actions until Today 18:00.",
  ],
  [37, {}, "Ana turned off security actions."],
  [38, {}, "Ana reported a raid."],
  [39, {}, "Ana reported a false alarm."],
  [41, {}, "Ana sent a gift."],
  [44, { productName: "Mug" }, "Ana bought Mug."],
  [52, { content: "Club" }, "The request to join Club was accepted."],
  [55, {}, "Ana turned on HD streaming."],
  [59, {}, "Ana timed out eva."],
  [60, {}, "Ana kicked eva."],
  [61, {}, "Ana banned eva."],
  [65, {}, "Ana started a voice chat."],
  [67, {}, "Ana accepted your friend request."],
];

test.each(SENTENCES)("kind %p with %p is a sentence", (kind, fields, sentence) => {
  const sent = notice(kind, fields);
  expect(shown(sent)).toBe(`→ ${sentence}`);
  expect(shown(sent, { density: "compact", glyphs: GLYPHS.ascii })).toBe(`- ${sentence}`);
});

test("every kind up to the newest shows something, and an invented one says what it is", () => {
  for (const density of ["cozy", "compact"] as const) {
    for (let kind = 0; kind <= 80; kind++) {
      const rows = shown(notice(kind), { density }).replace(/^Ana ?\n?/, "");
      expect({ kind, blank: rows.trim() === "" }).toEqual({ kind, blank: false });
    }
  }
  const invented = shown(notice(99, { content: "text" }));
  expect(invented).toBe("Ana\ntext\n! [a kind of message Tcord does not know yet: 99]");
});

test("a notice has its time at the end and keeps its shape when it wraps", () => {
  expect(shown(notice(6), { timestamps: true })).toBe("→ Ana pinned a message.  15:30");
  expect(shown(notice(18, { content: "a rather long name" }), { width: 26 })).toBe(
    "→ Ana started the thread a\n  rather long name.",
  );
});

test("nicknames are used", () => {
  const names = [{ kind: "user" as const, id: "5", name: "Evi", color: null }];
  expect(shown(notice(1, { names }))).toBe("→ Ana added Evi.");
});

describe("notices that Discord packs into embeds", () => {
  test("a finished poll names its winner", () => {
    const fields = { poll_question_text: "Aliens?", total_votes: "9", victor_answer_votes: "6" };
    const won = packed("poll_result", { ...fields, victor_answer_text: "yes" });
    expect(shown(notice(46, { embeds: [won] }))).toBe(
      "→ The poll Aliens? has ended.\n  yes won with 6 of 9 votes.",
    );
    expect(shown(notice(46, { embeds: [packed("poll_result", fields)] }))).toEndWith(
      "No answer won. Votes: 9",
    );
  });

  test("AutoMod shows its rule and the text", () => {
    const alert = packed(
      "auto_moderation_message",
      { rule_name: "No spam", decision_outcome: "blocked", decision_id: "123" },
      "buy **now**",
    );
    expect(shown(notice(24, { embeds: [alert] }))).toBe(
      "→ AutoMod blocked something from Ana.\n  Rule: No spam\n  │ buy now",
    );
    const raid = packed("auto_moderation_notification", { notification_type: "raid" });
    expect(shown(notice(24, { embeds: [raid] }))).toBe(
      "→ AutoMod sent a notice.\n│ notification_type\n│ raid",
    );
  });
});

test("a thread begins with the message it was started from", () => {
  const referenced = message("40", "100", EVA, "Look at **this**", { timestamp: SENT });
  expect(shown(notice(21, { referenced }))).toBe("eva\nLook at this");
});

test("notices in a row stand together, apart from what people write", () => {
  const written = message("51", "101", ANA, "hi", { timestamp: SENT });
  expect(isGrouped(notice(7), notice(6, { author: EVA }))).toBe(true);
  expect(isGrouped(notice(7), written)).toBe(false);
  expect(isGrouped(written, notice(6))).toBe(false);
  // Unknown ones keep their author.
  expect(isGrouped(notice(99), notice(99))).toBe(false);
});
