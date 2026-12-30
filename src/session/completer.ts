/** Offers people, channels and emoji for what stands before the cursor. */
import { fold, fuzzy } from "../core/text.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { Emoji } from "../engine/generated/Emoji.ts";
import type { Mentionable } from "../engine/generated/Mentionable.ts";
import type { EnginePort } from "../engine/port.ts";
import type { Drafts } from "./drafts.ts";
import { allEmoji, type EmojiEntry, findEmoji, searchEmoji, withNear } from "./emoji.ts";
import type { View } from "./view.ts";

export type Candidate =
  | { kind: "mention"; mention: Mentionable }
  | { kind: "channel"; channel: ChannelItem }
  | { kind: "emoji"; entry: EmojiEntry };

/** What the user began to write. */
interface Trigger {
  sign: "@" | "#" | ":";
  /** Where the sign is. */
  start: number;
  /** What follows it. */
  word: string;
}

/** Discord is asked once the user stops for a moment. */
const ASK_AFTER_MS = 200;
const MOST = 25;
// At the start of a word, so that neither 10:30 nor an address counts. One letter after a colon is
// a face more often than an emoji.
const TRIGGER = /(?:^|[\s([{"'])(?:([@#])([^\s@#]{0,32})|(:)([\p{L}\p{N}_+-]{2,32}))$/u;
const CLOSED_EMOJI = /(?:^|[\s([{"']):([\p{L}\p{N}_+-]{2,32}):$/u;

export interface CompleterOptions {
  engine: EnginePort;
  view: View;
  /** The channel it is for. */
  open(): ChannelItem | null;
  drafts: Drafts;
  recentEmoji(): readonly Emoji[];
  used(emoji: Emoji): void;
  changed(): void;
}

export class Completer {
  readonly #options: CompleterOptions;
  /** Emoji of the open channel; null until they are needed. */
  #emoji: { channelId: string; entries: readonly EmojiEntry[] } | null = null;
  /** Where the list was closed; another word opens it again. */
  #closedAt: number | null = null;
  /** What Discord was asked for, by channel. */
  readonly #asked = new Set<string>();
  #asking: { key: string; timer: Timer } | null = null;

  constructor(options: CompleterOptions) {
    this.#options = options;
  }

  get #trigger(): Trigger | null {
    const { open, drafts } = this.#options;
    const channel = open();
    if (!channel?.writable) return null;
    const { text, marks, cursor } = drafts.current(channel.id);
    const before = text.slice(Math.max(0, cursor - 40), cursor);
    const match = TRIGGER.exec(before);
    if (!match) return null;
    const sign = (match[1] ?? match[3]) as Trigger["sign"];
    const word = match[2] ?? match[4] ?? "";
    const start = cursor - word.length - 1;
    // It is complete already, or part of code.
    if (marks.some((mark) => mark.at === start)) return null;
    const line = text.slice(text.lastIndexOf("\n", start) + 1, start);
    if (line.split("`").length % 2 === 0) return null;
    return { sign, start, word };
  }

  /** People whose name begins like that, also those only Discord knows. */
  people(word: string): Mentionable[] {
    return this.mentionables(word).filter(({ kind }) => kind === "user");
  }

  /** The same with roles. */
  mentionables(word: string): Mentionable[] {
    const { engine, open } = this.#options;
    const channel = open();
    if (!channel) return [];
    if (channel.guildId !== null) this.#ask(channel.id, word);
    return engine.mentionables(channel.id, word);
  }

  /** What fits, the best first. Empty while there is nothing to complete. */
  candidates(): Candidate[] {
    const { engine, open } = this.#options;
    const channel = open();
    const trigger = this.#trigger;
    if (!channel || !trigger) {
      this.#closedAt = null;
      return [];
    }
    if (trigger.start === this.#closedAt) return [];
    this.#closedAt = null;
    const { sign, word } = trigger;
    switch (sign) {
      case "@":
        if (channel.guildId !== null) this.#ask(channel.id, word);
        return engine
          .mentionables(channel.id, word)
          .map((mention) => ({ kind: "mention", mention }));
      case "#":
        return this.#channels(channel.guildId, word);
      case ":":
        return this.#emojiFor(channel.id, word).map((entry) => ({ kind: "emoji", entry }));
    }
  }

  /** Look for members the engine does not know yet. */
  #ask(channelId: string, word: string): void {
    const key = `${channelId} ${fold(word)}`;
    if (!word || this.#asked.has(key) || this.#asking?.key === key) return;
    clearTimeout(this.#asking?.timer);
    const timer = setTimeout(() => {
      this.#asking = null;
      this.#asked.add(key);
      this.#options.engine.findMembers(channelId, word);
    }, ASK_AFTER_MS);
    this.#asking = { key, timer };
  }

  #channels(guildId: string | null, word: string): Candidate[] {
    if (guildId === null) return [];
    const query = fold(word);
    return this.#options.view
      .channels(guildId)
      .filter(({ kind, accessible }) => kind !== "category" && accessible)
      .map((channel) => ({ channel, score: fuzzy(query, fold(channel.title)) }))
      .filter(({ score }) => score > 0)
      .sort((one, other) => other.score - one.score)
      .slice(0, MOST)
      .map(({ channel }) => ({ kind: "channel", channel }));
  }

  #emojiFor(channelId: string, word: string): readonly EmojiEntry[] {
    if (this.#emoji?.channelId !== channelId) {
      this.#emoji = { channelId, entries: [] };
      void this.#loadEmoji(channelId);
    }
    const query = fold(word);
    // Letters that are only somewhere in a name are too little to write for the user.
    const fitting = this.#emoji.entries.filter(({ words }) =>
      words.some((own) => own.includes(query)),
    );
    return searchEmoji(fitting, word).slice(0, MOST);
  }

  async #loadEmoji(channelId: string): Promise<void> {
    const { engine, recentEmoji, changed } = this.#options;
    const all = await allEmoji(engine.emojis(channelId));
    if (this.#emoji?.channelId !== channelId) return;
    const recent = recentEmoji().map((emoji) => findEmoji(all, emoji));
    const entries = withNear(
      recent.filter((entry) => entry !== undefined),
      all,
    );
    this.#emoji = { channelId, entries };
    changed();
  }

  /** Write it into the text. */
  accept(candidate: Candidate): void {
    const trigger = this.#trigger;
    if (trigger) this.#put(trigger.start, candidate);
  }

  #put(start: number, candidate: Candidate): void {
    const { open, drafts, used } = this.#options;
    const channel = open();
    if (!channel) return;
    const put = (text: string, value: string | null): void =>
      drafts.complete(channel.id, start, text, value);
    switch (candidate.kind) {
      case "mention": {
        const { kind, id, name } = candidate.mention;
        const value = { user: `<@${id}>`, role: `<@&${id}>`, everyone: null }[kind];
        return put(`@${name}`, value);
      }
      case "channel":
        return put(`#${candidate.channel.title}`, `<#${candidate.channel.id}>`);
      case "emoji": {
        const { id, name, animated } = candidate.entry.emoji;
        used(candidate.entry.emoji);
        if (id === null) return put(name, null);
        return put(`:${name}:`, `<${animated ? "a" : ""}:${name}:${id}>`);
      }
    }
  }

  /** Write somebody's name where the cursor is. */
  mention({ id, name }: { id: string; name: string }): void {
    const { open, drafts } = this.#options;
    const channelId = open()?.id;
    if (channelId === undefined) return;
    const { text, cursor } = drafts.current(channelId);
    // Completing nothing writes a space.
    if (cursor > 0 && !/\s/.test(text.charAt(cursor - 1)))
      drafts.complete(channelId, cursor, "", null);
    drafts.complete(channelId, drafts.current(channelId).cursor, `@${name}`, `<@${id}>`);
  }

  /** The user typed a colon: a whole name such as `:tada:` becomes the emoji, as in Discord. */
  closeEmoji(): void {
    const { open, drafts } = this.#options;
    const channelId = open()?.id;
    if (channelId === undefined) return;
    const { text, cursor } = drafts.current(channelId);
    const word = CLOSED_EMOJI.exec(text.slice(Math.max(0, cursor - 40), cursor))?.[1];
    if (!word) return;
    const entry = this.#emojiFor(channelId, word).find(({ emoji, name, words }) =>
      emoji.id === null ? words.includes(fold(word)) : name === word,
    );
    if (entry) this.#put(cursor - word.length - 2, { kind: "emoji", entry });
  }

  /** Close the list until another word begins. */
  dismiss(): void {
    this.#closedAt = this.#trigger?.start ?? null;
  }

  /** Servers and members may be others now. */
  forget(): void {
    clearTimeout(this.#asking?.timer);
    this.#asking = null;
    this.#asked.clear();
    this.#emoji = null;
  }
}
