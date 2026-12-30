/**
 * Messages that Discord writes itself: joins, pins, calls and so on. The numbers are Discord's
 * message types, https://docs.discord.food/resources/message#message-type
 */
import { fromNumber, readable } from "../core/color.ts";
import { t } from "../core/i18n.ts";
import type { ChatMessage } from "../engine/generated/ChatMessage.ts";
import type { Embed } from "../engine/generated/Embed.ts";
import { duration } from "./files.ts";
import { plainText, type Row, type Span } from "./line.ts";
import type { MarkdownOptions } from "./markdown.ts";
import { indented, type Page } from "./page.ts";
import { dayAndTime } from "./time.ts";

/** Kinds whose text somebody wrote. */
const WRITTEN = new Set([0, 19, 20, 23, 26, 35, 40, 42, 47, 48, 49]);
export const THREAD_STARTER = 21;

type Values = Record<string, Span>;

/** A translated sentence whose `{names}` are spans of their own. */
const sentence = (text: string, values: Values): Span[] =>
  text
    .split(/(\{\w+\})/)
    .filter(Boolean)
    .map((part) => {
      const value = part.startsWith("{") ? values[part.slice(1, -1)] : undefined;
      return value ?? { text: part, fg: "muted" };
    });

const strong = (text: string): Span => ({ text, bold: true });

/** Discord packs some notices into the fields of an embed. */
const fieldsOf = (embed: Embed | undefined): Map<string, string> =>
  new Map(embed?.fields.map(({ name, value }) => [name, value]));

function nameOf(message: ChatMessage, userId: string | undefined): string {
  const user = message.mentions.find(({ id }) => id === userId);
  const known = message.names.find(({ kind, id }) => kind === "user" && id === userId);
  return known?.name ?? user?.globalName ?? user?.username ?? t("somebody");
}

function call(message: ChatMessage, me: string | null): string {
  const { call: info, author, timestamp } = message;
  if (!info?.endedTimestamp) return t("{author} started a call.");
  const tookPart = me !== null && (author.id === me || info.participants.includes(me));
  const length = duration((info.endedTimestamp - timestamp) / 1000);
  return tookPart
    ? t("{author} started a call that lasted {length}.", { length })
    : t("You missed a call from {author} that lasted {length}.", { length });
}

function boost({ kind, content }: ChatMessage): string {
  const times = Number(content);
  const boosted =
    times > 1
      ? t("{author} boosted the server {times} times.", { times })
      : t("{author} boosted the server.");
  const level = kind - 8;
  return level > 0 ? `${boosted} ${t("It reached level {level}.", { level })}` : boosted;
}

function moderation(message: ChatMessage): string {
  switch (fieldsOf(message.embeds[0]).get("decision_outcome")) {
    case "blocked":
      return t("AutoMod blocked something from {author}.");
    case "flagged":
      return t("AutoMod flagged something from {author}.");
    default:
      return t("AutoMod sent a notice.");
  }
}

/** The sentence for a kind of message, or null when somebody wrote it or the kind is unknown. */
function textFor(message: ChatMessage, me: string | null): string | null {
  const { kind, content, author, mentions } = message;
  switch (kind) {
    case 1:
      return t("{author} added {user}.");
    case 2:
      return mentions[0]?.id === author.id ? t("{author} left.") : t("{author} removed {user}.");
    case 3:
      return call(message, me);
    case 4:
      return content
        ? t("{author} changed the name to {content}.")
        : t("{author} removed the name of the group.");
    case 5:
      return t("{author} changed the picture of the group.");
    case 6:
      return t("{author} pinned a message.");
    case 7:
      return t("{author} joined the server.");
    case 8:
    case 9:
    case 10:
    case 11:
      return boost(message);
    case 12:
      return t("{author} follows {content}. Its news will appear here.");
    case 14:
      return t("This server was removed from Server Discovery.");
    case 15:
      return t("This server is in Server Discovery again.");
    case 16:
    case 17:
      return t("This server is not active enough for Server Discovery and may be removed from it.");
    case 18:
      return t("{author} started the thread {content}.");
    case THREAD_STARTER:
      return message.referenced ? null : t("The first message of this thread is not available.");
    case 22:
      return t("Do you know somebody for this server? Invite them.");
    case 24:
      return moderation(message);
    case 25:
      return message.subscription?.isRenewal
        ? t("{author} renewed the subscription {tier}.")
        : t("{author} subscribed to {tier}.");
    case 27:
      return t("{author} started the stage {content}.");
    case 28:
      return t("{author} ended the stage {content}.");
    case 29:
      return t("{author} is now a speaker.");
    case 30:
      return t("{author} would like to speak.");
    case 31:
      return t("{author} changed the topic of the stage to {content}.");
    case 32:
      return t("{author} bought the premium version of {application} for this server.");
    case 36:
      return t("{author} turned on security actions until {time}.");
    case 37:
      return t("{author} turned off security actions.");
    case 38:
      return t("{author} reported a raid.");
    case 39:
      return t("{author} reported a false alarm.");
    case 41:
      return t("{author} sent a gift.");
    case 44:
      return t("{author} bought {product}.");
    case 46:
      return t("The poll {question} has ended.");
    case 52:
      return t("The request to join {content} was accepted.");
    case 53:
      return t("The request to join {content} was rejected.");
    case 54:
      return t("The request to join {content} was withdrawn.");
    case 55:
      return t("{author} turned on HD streaming.");
    case 58:
      return t("{author} deleted the reported message.");
    case 59:
      return t("{author} timed out {user}.");
    case 60:
      return t("{author} kicked {user}.");
    case 61:
      return t("{author} banned {user}.");
    case 62:
      return t("{author} closed the report.");
    case 64:
      return t("{author} sent an invitation to share Nitro.");
    case 65:
      return t("{author} started a voice chat.");
    case 67:
      return t("{author} accepted your friend request.");
    default:
      return null;
  }
}

/** Whether somebody wrote it, as far as Tcord knows its kind. */
export const isWritten = ({ kind }: ChatMessage): boolean =>
  WRITTEN.has(kind) || kind === THREAD_STARTER;

export const isNotice = (message: ChatMessage): boolean => textFor(message, null) !== null;

/** The message a thread was started from stands at its top, as what it was. */
export function startOfThread(message: ChatMessage): ChatMessage {
  const { kind, referenced } = message;
  if (kind !== THREAD_STARTER || !referenced) return message;
  const { author } = referenced;
  const known = message.names.find((name) => name.kind === "user" && name.id === author.id);
  return {
    ...message,
    ...referenced,
    id: message.id,
    channelId: message.channelId,
    authorName: known?.name ?? author.globalName ?? author.username,
    authorColor: null,
    referenced: null,
    thread: null,
  };
}

type Clockwork = Pick<MarkdownOptions, "now" | "clock">;

/** Until when security actions last. Discord writes a time into the text. */
function untilTime(content: string, { now, clock }: Clockwork): string {
  const time = Date.parse(content);
  if (Number.isNaN(time)) return content;
  return dayAndTime(time, now, clock);
}

/** More about a notice, under its sentence. */
function details(message: ChatMessage, page: Page): Row[] {
  const [embed] = message.embeds;
  const fields = fieldsOf(embed);
  const line = (text: string, values: Values): Row[] =>
    page.layout([{ spans: sentence(text, values), first: [], rest: [] }]);
  if (message.kind === 46) {
    const answer = fields.get("victor_answer_text");
    const values = {
      answer: strong(answer ?? ""),
      votes: strong(fields.get("victor_answer_votes") ?? "0"),
      total: strong(fields.get("total_votes") ?? "0"),
    };
    return answer
      ? line(t("{answer} won with {votes} of {total} votes."), values)
      : line(t("No answer won. Votes: {total}"), values);
  }
  const rule = fields.get("rule_name");
  const bar: Span = { text: `${page.options.glyphs.wall} `, fg: "border" };
  return [
    ...(rule ? line(t("Rule: {rule}"), { rule: strong(rule) }) : []),
    ...(embed?.description ? indented(page.narrower(2).text(embed.description), bar) : []),
  ];
}

/** Embeds whose content is in the sentence and the details. */
const isPacked = ({ kind }: Embed): boolean =>
  kind === "poll_result" || kind === "auto_moderation_message";

/** What the names in the sentences stand for. */
function valuesOf(message: ChatMessage, clockwork: Clockwork): Values {
  const { authorName, content, mentions, subscription, productName, applicationName } = message;
  return {
    author: strong(authorName),
    user: strong(nameOf(message, mentions[0]?.id)),
    content: strong(content),
    tier: strong(subscription?.tierName ?? "?"),
    product: strong(productName ?? "?"),
    application: strong(applicationName ?? "?"),
    time: strong(untilTime(content, clockwork)),
    question: strong(fieldsOf(message.embeds[0]).get("poll_question_text") ?? "?"),
  };
}

/** The sentence of a notice, or null when the message is not one. */
export function noticeText(message: ChatMessage, clockwork: Clockwork): string | null {
  const text = textFor(message, null);
  if (text === null) return null;
  return plainText(sentence(text, valuesOf(message, clockwork)));
}

/** The rows of a notice, or null when the message is not one. `time` stands at its end. */
export function noticeRows(message: ChatMessage, page: Page, time: string): Row[] | null {
  const text = textFor(message, page.options.me);
  if (text === null) return null;
  const { authorName, authorColor } = message;
  const { glyphs, background } = page.options;
  const values = valuesOf(message, page.options);
  if (authorColor) {
    values.author = { ...strong(authorName), fg: readable(fromNumber(authorColor), background) };
  }
  const spans = sentence(text, values);
  if (time) spans.push({ text: `  ${time}`, fg: "muted" });
  const first: Span[] = [{ text: `${glyphs.event} `, fg: "muted" }];
  const rows = page.layout([{ spans, first, rest: [{ text: "  " }] }]);
  if (!message.embeds.some(isPacked)) return rows;
  return [...rows, ...indented(details(message, page.narrower(2)), { text: "  " })];
}

export const withoutPacked = (embeds: readonly Embed[]): Embed[] =>
  embeds.filter((embed) => !isPacked(embed));
