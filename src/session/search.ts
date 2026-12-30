/** Searching: from what was typed to a request, waiting for Discord's index, and the results. */
import { t } from "../core/i18n.ts";
import { fold } from "../core/text.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { FoundView } from "../engine/generated/FoundView.ts";
import type { SearchOrder } from "../engine/generated/SearchOrder.ts";
import type { SearchRequest } from "../engine/generated/SearchRequest.ts";
import { EngineError, type EnginePort } from "../engine/port.ts";
import { describeError } from "./errors.ts";
import { dayOf, HAS, idAt, parseQuery, type Term } from "./query.ts";
import type { Room } from "./room.ts";
import type { View } from "./view.ts";

export type SearchState =
  | { kind: "idle" }
  | { kind: "running" }
  /** Discord prepares the search and is asked again. */
  | { kind: "indexing" }
  | { kind: "failed"; reason: string }
  | { kind: "done" };

export interface SearchOptions {
  engine: EnginePort;
  view: View;
  main: Room;
  me(): string | null;
  changed(): void;
}

/** A filter means nothing here; its message says why. */
class Problem extends Error {}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long to wait for people the engine does not know. */
const PEOPLE_MS = 1500;
/** Times to ask again while the index is not ready, and the shortest wait. */
const MAX_TRIES = 20;
const MIN_WAIT_MS = 2000;
const NOTHING: FoundView = { messages: [], total: 0, fromCopy: false, hasMore: false };

export class Search {
  readonly #options: SearchOptions;
  state: SearchState = { kind: "idle" };
  order: SearchOrder = "newest";
  #request: SearchRequest | null = null;
  #found: FoundView | null = null;
  #isLoadingMore = false;
  /** What the engine has belongs to this search, not to the last one. */
  #isAsked = false;
  /** Another object for every search, so that a late answer is told apart. */
  #run = {};
  /** What was searched last, and where. */
  text = "";
  #place: string | null = null;

  constructor(options: SearchOptions) {
    this.#options = options;
  }

  get found(): FoundView {
    // While the filters are worked out, the engine still has the last results.
    if (!this.#isAsked) return NOTHING;
    return (this.#found ??= this.#options.engine.found());
  }

  /** Names or colours changed. */
  refresh(): void {
    this.#found = null;
  }

  /** The engine has other results; the first time since the start of a search, none. */
  changed(): void {
    this.#found = null;
    this.#isAsked = true;
  }

  /** The user looks at a server or conversation; results of another one are forgotten. */
  enter(channel: ChannelItem): void {
    const place = channel.guildId ?? channel.id;
    if (place !== this.#place) this.clear();
    this.#place = place;
  }

  clear(): void {
    this.stop();
    this.state = { kind: "idle" };
    this.text = "";
    this.#request = null;
    this.#found = null;
    this.#isAsked = false;
  }

  /** Do not ask again; what was found stays. */
  stop(): void {
    this.#run = {};
    if (this.state.kind === "running" || this.state.kind === "indexing") {
      this.state = { kind: "idle" };
    }
  }

  /** Search for what was typed. */
  async start(text: string): Promise<void> {
    const { channel } = this.#options.main;
    this.stop();
    this.text = text;
    this.#found = null;
    this.#isAsked = false;
    if (!channel || !text.trim()) return;
    const run = this.#run;
    this.#enter({ kind: "running" });
    try {
      const request = await this.#requestFor(text, channel);
      if (run !== this.#run) return;
      this.#request = request;
      await this.#ask(request, run);
    } catch (error) {
      if (run !== this.#run) return;
      const reason = error instanceof Problem ? error.message : describeError(error);
      this.#enter(reason === null ? { kind: "idle" } : { kind: "failed", reason });
    }
  }

  #enter(state: SearchState): void {
    this.state = state;
    this.#options.changed();
  }

  async #ask(request: SearchRequest, run: object): Promise<void> {
    for (let tries = 0; ; tries++) {
      try {
        await this.#options.engine.search(request);
        // The change that says so may come later.
        if (run === this.#run) this.changed();
        if (run === this.#run) this.#enter({ kind: "done" });
        return;
      } catch (error) {
        const isEarly = error instanceof EngineError && error.code === "notIndexed";
        if (!isEarly || run !== this.#run) throw error;
        if (tries >= MAX_TRIES) throw new Problem(t("Discord is still preparing. Try later."));
        this.#enter({ kind: "indexing" });
        await Bun.sleep(Math.max(MIN_WAIT_MS, (error.report.retryAfter ?? 0) * 1000));
        // Closed, or something else is searched.
        if (run !== this.#run) return;
      }
    }
  }

  /** Fetch the next page, if there is one. */
  async more(): Promise<void> {
    if (this.#isLoadingMore || !this.#request || !this.found.hasMore) return;
    const run = this.#run;
    this.#isLoadingMore = true;
    try {
      await this.#options.engine.search(this.#request, true);
    } catch (error) {
      const reason = describeError(error);
      if (run === this.#run && reason !== null) this.#enter({ kind: "failed", reason });
    } finally {
      this.#isLoadingMore = false;
      this.refresh();
      this.#options.changed();
    }
  }

  /** Newest first, oldest first, best match first. */
  turnOrder(): void {
    const orders: SearchOrder[] = ["newest", "oldest", "relevant"];
    this.order = orders[(orders.indexOf(this.order) + 1) % orders.length] ?? "newest";
    if (this.text) void this.start(this.text);
  }

  // ----- filters -----------------------------------------------------------------------------

  async #requestFor(text: string, channel: ChannelItem): Promise<SearchRequest> {
    const { words, terms } = parseQuery(text);
    const request: SearchRequest = {
      guildId: channel.guildId,
      channelId: channel.guildId === null ? channel.id : null,
      content: words,
      authorIds: [],
      channelIds: [],
      mentionIds: [],
      has: [],
      minId: null,
      maxId: null,
      pinned: null,
      order: this.order,
    };
    for (const term of terms) await this.#add(request, term, channel);
    return request;
  }

  async #add(request: SearchRequest, { filter, value }: Term, channel: ChannelItem): Promise<void> {
    switch (filter) {
      case "from":
        request.authorIds.push(await this.#person(value, channel.id));
        return;
      case "mentions":
        request.mentionIds.push(await this.#person(value, channel.id));
        return;
      case "in":
        request.channelIds.push(this.#channel(value, channel.guildId));
        return;
      case "has": {
        const known = Object.entries(HAS).find(([name]) => name === value.toLowerCase())?.[1];
        if (!known) {
          const list = Object.keys(HAS).join(", ");
          throw new Problem(t("has: takes one of {list}.", { list }));
        }
        request.has.push(known);
        return;
      }
      case "pinned":
        request.pinned = !["false", "no"].includes(value.toLowerCase());
        return;
      case "before":
      case "after":
      case "on": {
        const day = dayOf(value.toLowerCase(), Date.now());
        if (!day) throw new Problem(t("{value} is not a day such as 2026-12-24.", { value }));
        const start = day.getTime();
        // Not always 24 hours later: clocks change.
        const next = new Date(start + 1.5 * DAY_MS).setHours(0, 0, 0, 0);
        if (filter !== "after") request.maxId = idAt(filter === "on" ? next : start);
        if (filter !== "before") request.minId = idAt(filter === "on" ? start : next);
      }
    }
  }

  #channel(value: string, guildId: string | null): string {
    const wanted = fold(value.replace(/^#/, ""));
    const channels = guildId === null ? [] : this.#options.view.channels(guildId);
    const named = channels.filter(({ kind }) => kind !== "category");
    const found =
      named.find(({ title, id }) => fold(title) === wanted || id === value) ??
      named.find(({ title }) => fold(title).startsWith(wanted));
    if (!found) throw new Problem(t("There is no channel {name} here.", { name: value }));
    return found.id;
  }

  /** The id of somebody by name, also if only Discord knows them. */
  async #person(value: string, channelId: string): Promise<string> {
    const { engine, me } = this.#options;
    const name = value.replace(/^@/, "");
    const own = me();
    if (name.toLowerCase() === "me" && own !== null) return own;
    if (/^\d{15,}$/.test(name)) return name;
    const find = (): string | undefined => {
      const people = engine.mentionables(channelId, name).filter(({ kind }) => kind === "user");
      const isExact = (own: string | null): boolean => own !== null && fold(own) === fold(name);
      const exact = people.find((one) => isExact(one.name) || isExact(one.username));
      return (exact ?? people[0])?.id;
    };
    const known = find();
    if (known !== undefined) return known;
    engine.findMembers(channelId, name);
    const deadline = Date.now() + PEOPLE_MS;
    while (Date.now() < deadline) {
      await Bun.sleep(50);
      const found = find();
      if (found !== undefined) return found;
    }
    throw new Problem(t("Nobody called {name} was found.", { name: value }));
  }
}
