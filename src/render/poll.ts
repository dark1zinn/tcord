/** Polls and reactions: what people think of something, in numbers. */
import { t, tn } from "../core/i18n.ts";
import type { Emoji } from "../engine/generated/Emoji.ts";
import type { Poll } from "../engine/generated/Poll.ts";
import type { PollAnswer } from "../engine/generated/PollAnswer.ts";
import type { Reaction } from "../engine/generated/Reaction.ts";
import { emojiText } from "./component.ts";
import { lineWidth, type Row, type Span } from "./line.ts";
import { type Page, textRow } from "./page.ts";
import { dayAndTime } from "./time.ts";

const BAR = 10;

/** A picture if possible, else its name. */
function emojiSpan(emoji: Emoji, page: Page): Span {
  const picture = emoji.id === null ? null : page.emoji(emoji.id, emoji.animated);
  return picture ?? { text: emojiText(emoji) };
}

/** Such as `[👍 4] [:tada: 2*]`; a star and bold for those of the user. */
export const reactionRows = (reactions: readonly Reaction[], page: Page): Row[] =>
  page.flow(
    reactions.map(({ emoji, count, me }) => {
      const style: Omit<Span, "text"> = {
        ...(me ? { bold: true, fg: "accent" } : { fg: "muted" }),
        target: { kind: "react", emoji },
      };
      return [
        { ...style, text: "[" },
        { ...style, ...emojiSpan(emoji, page) },
        { ...style, text: ` ${count}${me ? "*" : ""}]` },
      ];
    }),
  );

export const isOver = ({ ends }: Poll, now: number): boolean => ends !== null && ends <= now;

/** `██████░░░░  60%  3` */
function result({ votes }: PollAnswer, total: number, page: Page): Span[] {
  const { glyphs } = page.options;
  const share = total > 0 ? votes / total : 0;
  const filled = Math.round(share * BAR);
  return [
    { text: glyphs.hidden.repeat(filled), fg: "accent" },
    { text: glyphs.loading.repeat(BAR - filled), fg: "border" },
    { text: ` ${`${Math.round(share * 100)}%`.padStart(4)}  ${votes}`, fg: "muted" },
  ];
}

export function pollRows(poll: Poll, page: Page): Row[] {
  const { glyphs, now, clock } = page.options;
  const { question, answers, ends, multiple, counted } = poll;
  const total = answers.reduce((sum, { votes }) => sum + votes, 0);
  const most = Math.max(...answers.map(({ votes }) => votes));
  const over = isOver(poll, now);
  const names = answers.map(({ id, text, emoji, voted, votes }): Span[] => {
    const target = over ? undefined : ({ kind: "vote", answerId: id } as const);
    const style = {
      bold: voted || (over && counted && votes === most && votes > 0),
      ...(target && { target }),
    };
    return [
      {
        text: `${voted ? glyphs.unread : glyphs.offline} `,
        fg: voted ? "accent" : "muted",
        ...(target && { target }),
      },
      ...(emoji ? [emojiSpan(emoji, page), { text: " " }] : []),
      { ...style, text },
    ];
  });
  const results = answers.map((answer) => (counted ? result(answer, total, page) : []));
  const column = Math.max(0, ...names.map(lineWidth)) + 2;
  const numbers = Math.max(0, ...results.map(lineWidth));
  const fits = column + numbers <= page.width;
  const rows = page.layout([{ spans: page.inline(question, { bold: true }), first: [], rest: [] }]);
  results.forEach((votes, index) => {
    const name = names[index] ?? [];
    if (fits) {
      const gap = { text: " ".repeat(column - lineWidth(name)) };
      rows.push(textRow(...name, gap, ...votes));
      return;
    }
    const [mark, ...rest] = name;
    rows.push(...page.layout([{ spans: rest, first: mark ? [mark] : [], rest: [{ text: "  " }] }]));
    // Numbers under a name that is too long; without the bar if even that does not fit.
    const shown = numbers + 2 <= page.width ? votes : votes.slice(-1);
    if (shown.length > 0) rows.push(textRow({ text: "  " }, ...shown));
  });
  const when = ends === null ? "" : dayAndTime(ends, now, clock);
  const facts = [
    counted ? tn("{n} vote", "{n} votes", total) : t("the votes are not known"),
    over ? t("ended") : when && t("ends {time}", { time: when }),
    multiple ? t("several answers possible") : "",
  ];
  const text = facts.filter(Boolean).join(` ${glyphs.separator} `);
  rows.push(...page.layout([{ spans: [{ text, fg: "muted" }], first: [], rest: [] }]));
  return rows;
}

/** The poll in words, for copying. */
export const pollText = ({ question, answers }: Poll): string =>
  [
    question,
    ...answers.map(({ text, emoji }) => {
      const start = emoji ? `${emojiText(emoji)} ` : "";
      return `- ${start}${text}`;
    }),
  ].join("\n");
