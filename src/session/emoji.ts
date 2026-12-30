/** All emoji the user may use somewhere, and finding them by name. */
import { textEmoji } from "../core/emoji.ts";
import { fold, fuzzy } from "../core/text.ts";
import type { Emoji } from "../engine/generated/Emoji.ts";
import type { EmojiGroup } from "../engine/generated/EmojiGroup.ts";
import { sameEmoji } from "./memory.ts";

export interface EmojiEntry {
  emoji: Emoji;
  name: string;
  /** Its meaning, its server, or why it is on top. */
  note: string;
  /** For searching, folded; the name comes first. */
  words: readonly string[];
  /** On top while nothing is searched, and before others that match as well. */
  isNear: boolean;
}

/** The servers' emoji and then the ones that are text. */
export async function allEmoji(groups: readonly EmojiGroup[]): Promise<EmojiEntry[]> {
  const own = groups.flatMap(({ guildName, emojis }) =>
    emojis.map((emoji) => {
      const words = [fold(emoji.name), fold(guildName)];
      return { emoji, name: emoji.name, note: guildName, words, isNear: false };
    }),
  );
  const text = (await textEmoji()).map(({ emoji, name, label, words }) => {
    const plain = { id: null, name: emoji, animated: false };
    return { emoji: plain, name, note: label, words, isNear: false };
  });
  return [...own, ...text];
}

export const findEmoji = (all: readonly EmojiEntry[], emoji: Emoji): EmojiEntry | undefined =>
  all.find((entry) => sameEmoji(entry.emoji, emoji));

/** Put some on top. */
export const withNear = (near: readonly EmojiEntry[], all: readonly EmojiEntry[]): EmojiEntry[] => [
  ...near.map((entry) => ({ ...entry, isNear: true })),
  ...all.filter(({ emoji }) => !findEmoji(near, emoji)),
];

/** Those that match every word, the best first. */
export function searchEmoji(all: readonly EmojiEntry[], query: string): readonly EmojiEntry[] {
  // Discord's way to write them works too.
  const words = fold(query.replaceAll(":", " ")).split(/\s+/).filter(Boolean);
  if (words.length === 0) return all;
  const scoreOf = (entry: EmojiEntry): number => {
    let score = 0;
    for (const word of words) {
      let best = 0;
      for (const [index, own] of entry.words.entries()) {
        const found = fuzzy(word, own);
        // The whole word counts more than its start, and the name on screen more than any keyword.
        const [whole, start] = index === 0 ? [40, 30] : [20, 10];
        const bonus = own === word ? whole : own.startsWith(word) ? start : 0;
        best = Math.max(best, found && found + bonus);
      }
      if (best === 0) return 0;
      score += best;
    }
    return score;
  };
  return all
    .map((entry) => ({ entry, score: scoreOf(entry) }))
    .filter(({ score }) => score > 0)
    .sort(
      (one, other) =>
        other.score - one.score ||
        Number(other.entry.isNear) - Number(one.entry.isNear) ||
        one.entry.name.length - other.entry.name.length,
    )
    .map(({ entry }) => entry);
}
