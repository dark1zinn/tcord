/** Moving between channels: back and forward like in a browser, and to what is unread. */
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";

const KEPT = 100;

export class Places {
  readonly #visited: string[] = [];
  #at = -1;

  get current(): string | undefined {
    return this.#visited[this.#at];
  }

  visit(channelId: string): void {
    if (channelId === this.current) return;
    // Whatever lay ahead is gone.
    this.#visited.splice(this.#at + 1, Infinity, channelId);
    if (this.#visited.length > KEPT) this.#visited.shift();
    this.#at = this.#visited.length - 1;
  }

  /** Put the places of an earlier run, the last one first, before those of this one. */
  restore(recent: readonly string[]): void {
    this.#visited.unshift(...recent.toReversed());
    this.#at += recent.length;
  }

  /** Every place once, the last one first, without the current one. */
  get recent(): string[] {
    const { current } = this;
    return [...new Set(this.#visited.toReversed())].filter((channelId) => channelId !== current);
  }

  /** Go back (-1) or forward (1), over places that `exists` no longer knows. */
  step(direction: -1 | 1, exists: (channelId: string) => boolean): string | null {
    for (let at = this.#at + direction; at >= 0 && at < this.#visited.length; at += direction) {
      const channelId = this.#visited[at];
      if (channelId === undefined || !exists(channelId)) continue;
      this.#at = at;
      return channelId;
    }
    return null;
  }

  clear(): void {
    this.#visited.length = 0;
    this.#at = -1;
  }
}

/** Whether something there is meant for the user. */
export const hasNews = ({ unread, quiet, mentions }: ChannelItem): boolean =>
  mentions > 0 || (unread && !quiet);

/** Ids grow with time, and longer ones are larger. */
export const isNewer = (id: string, other: string): boolean =>
  id.length === other.length ? id > other : id.length > other.length;

const age = (item: ChannelItem): bigint => BigInt(item.lastMessageId ?? 0);

/**
 * Unread channels in the order to read them: mentions and direct messages first, the longest waiting
 * on top; then the rest of `guildId`, then of the other servers.
 */
export function inOrder(unread: readonly ChannelItem[], guildId: string | null): ChannelItem[] {
  const rank = (item: ChannelItem): number => {
    if (item.mentions > 0 || item.guildId === null) return 0;
    return item.guildId === guildId ? 1 : 2;
  };
  return unread
    .filter((item) => item.accessible && item.readable)
    .map((item, index) => ({ item, index, rank: rank(item) }))
    .sort(
      (one, other) =>
        one.rank - other.rank ||
        (one.rank === 0 ? Number(age(one.item) - age(other.item)) : 0) ||
        one.index - other.index,
    )
    .map(({ item }) => item);
}
