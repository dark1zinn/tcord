/** Who is in the open channel. Only the part on screen is fetched and kept up to date. */
import type { MemberListView } from "../engine/generated/MemberListView.ts";
import type { MemberRow } from "../engine/generated/MemberRow.ts";
import type { EnginePort } from "../engine/port.ts";

/** Scrolling fast asks Discord no more often than this. */
const ASK_EVERY_MS = 400;

export class Members {
  readonly #engine: EnginePort;
  #shown: { key: string; view: MemberListView } | null = null;
  /** What the engine was told last, and what it is told next. */
  #asked = "";
  #wanted: { channelId: string; first: number; last: number } | null = null;
  #askedAt = 0;
  #timer: Timer | undefined;

  constructor(engine: EnginePort) {
    this.#engine = engine;
  }

  /** The rows that are on screen now. */
  show(channelId: string, first: number, count: number): MemberListView {
    this.#wanted = { channelId, first, last: first + count - 1 };
    this.#ask();
    const key = `${channelId} ${first} ${count}`;
    if (this.#shown?.key !== key) {
      this.#shown = { key, view: this.#engine.memberList(channelId, first, count) };
    }
    return this.#shown.view;
  }

  row(channelId: string, index: number): MemberRow | undefined {
    return this.#engine.memberList(channelId, index, 1).rows[0];
  }

  /** The list is not on screen any more. */
  hide(): void {
    if (this.#asked === "") return;
    this.changed();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#wanted = null;
    this.#asked = "";
    this.#engine.watchMembers(null, 0, 0);
  }

  changed(): void {
    this.#shown = null;
  }

  #ask(): void {
    const wanted = this.#wanted;
    if (!wanted || this.#timer) return;
    const { channelId, first, last } = wanted;
    const key = `${channelId} ${first} ${last}`;
    if (key === this.#asked) return;
    const wait = this.#askedAt + ASK_EVERY_MS - Date.now();
    if (wait > 0) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        this.#ask();
      }, wait);
      return;
    }
    this.#asked = key;
    this.#askedAt = Date.now();
    this.#engine.watchMembers(channelId, first, last);
  }
}
