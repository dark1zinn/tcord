/** What is remembered between runs besides drafts: where the user was, and the emoji they use. */
import type { Emoji } from "../engine/generated/Emoji.ts";
import type { TextStore } from "./drafts.ts";

interface Remembered {
  /** The channel to open again. */
  channelId: string | null;
  /** The ones open before, the last one first. */
  recent: string[];
  /** The last ones used first. */
  emoji: Emoji[];
}

const EMOJI_KEPT = 24;
const nothing = (): Remembered => ({ channelId: null, recent: [], emoji: [] });

const isEmoji = (value: unknown): value is Emoji => {
  const { id, name } = (value ?? {}) as Partial<Emoji>;
  return typeof name === "string" && (id === null || typeof id === "string");
};

export const sameEmoji = (one: Emoji, other: Emoji): boolean =>
  one.id === other.id && (one.id !== null || one.name === other.name);

export class Memory {
  readonly #store: TextStore;
  readonly #failed: (error: unknown) => void;
  #userId: string | null = null;
  #data = nothing();
  #loading: Promise<void> = Promise.resolve();
  /** Something happened before the account was known. */
  #isUnsaved = false;

  constructor(store: TextStore, failed: (error: unknown) => void) {
    this.#store = store;
    this.#failed = failed;
  }

  get channelId(): string | null {
    return this.#data.channelId;
  }

  get recent(): readonly string[] {
    return this.#data.recent;
  }

  get emoji(): readonly Emoji[] {
    return this.#data.emoji;
  }

  /** Read what this account left, unless another one did. What happened since then wins. */
  load(userId: string): Promise<void> {
    if (this.#userId === userId) return this.#loading;
    if (this.#userId !== null) this.#data = nothing();
    this.#userId = userId;
    this.#loading = this.#read(userId).then(() => {
      if (this.#isUnsaved) this.#save();
    });
    return this.#loading;
  }

  async #read(userId: string): Promise<void> {
    try {
      const saved = JSON.parse((await this.#store.read()) ?? "null") as Record<
        string,
        unknown
      > | null;
      if (saved?.userId !== userId || this.#userId !== userId) return;
      const { channelId, recent, emoji } = saved;
      const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
      const before = this.#data;
      this.#data = {
        channelId: before.channelId ?? (typeof channelId === "string" ? channelId : null),
        recent: [
          ...before.recent,
          // The channel that was open then is one of the recent ones, if another is open now.
          ...[...(before.channelId ? [channelId] : []), ...list(recent)].filter(
            (id) => typeof id === "string",
          ),
        ],
        emoji: [...before.emoji, ...list(emoji).filter(isEmoji)].slice(0, EMOJI_KEPT),
      };
    } catch (error) {
      this.#failed(error);
    }
  }

  opened(channelId: string, recent: string[]): void {
    Object.assign(this.#data, { channelId, recent });
    this.#save();
  }

  used(emoji: Emoji): void {
    const others = this.#data.emoji.filter((other) => !sameEmoji(other, emoji));
    this.#data.emoji = [emoji, ...others].slice(0, EMOJI_KEPT);
    this.#save();
  }

  #save(): void {
    this.#isUnsaved = this.#userId === null;
    if (this.#isUnsaved) return;
    const text = JSON.stringify({ userId: this.#userId, ...this.#data });
    this.#store.write(text).catch(this.#failed);
  }

  /** The user logged out. */
  async clear(): Promise<void> {
    this.#userId = null;
    this.#data = nothing();
    await this.#store.write(null);
  }
}
