/** A small Discord on this machine: the REST calls and gateway events the engine uses. */
import type { Server, ServerWebSocket } from "bun";
import {
  BIO,
  DIRECT,
  FRIEND,
  GENERAL,
  GUILD,
  LOGIN,
  MEMBERS,
  ME,
  MESSAGE_IDS,
  QUIET,
  type World,
  GROUPS,
  ROWS,
} from "./world.ts";

interface RawMessage {
  id: string;
  channel_id: string;
  author: object;
  content: string;
  attachments?: object[];
  pinned?: boolean;
  timestamp: string;
  nonce?: string;
  mentions?: object[];
}

/** The tests' account and the one of `tcord self-test`. */
const LOGINS = [LOGIN, { login: "self-test@example.test", password: "self-test" }];

const message = (id: string, channel_id: string, author: object, content: string): RawMessage => ({
  id,
  channel_id,
  author,
  content,
  timestamp: "2026-01-01T00:00:00+00:00",
});

type User = typeof FRIEND;

/** People asked for through the gateway: by id, or by the start of a name. */
interface MembersWanted {
  subscriptions?: Record<string, { channels?: Record<string, [number, number][]> }>;
  presences?: boolean;
  user_ids?: string[];
  query?: string;
}

export class FakeDiscord implements World {
  #server: Server<undefined>;
  readonly #sockets = new Set<ServerWebSocket<undefined>>();
  readonly #messages = new Map<string, RawMessage[]>([
    [GENERAL, MESSAGE_IDS.map((id) => message(id, GENERAL, FRIEND, `message ${id}`))],
    [QUIET, []],
    [DIRECT, [message("900", DIRECT, FRIEND, "hello")]],
  ]);
  readonly #settings = new Map<string, { own: object; channels: Record<string, object> }>();
  readonly requests: string[] = [];
  /** Searches that come before the index is ready. */
  notIndexed = 0;
  readonly votes: number[][] = [];
  /** What apps were told. */
  readonly interactions: Record<string, unknown>[] = [];
  /** Files in the storage, by the name Discord gave them. */
  readonly stored = new Map<string, string>();
  #holdUploads = false;
  /** Texts the user sent. */
  readonly sent: string[] = [];
  #sequence = 0;
  #nextId = 5000;
  #failNextSend = false;
  #hanging = false;

  readonly #port: number;

  constructor() {
    this.#server = this.#serve(0);
    this.#port = this.#server.port ?? 0;
  }

  #serve(port: number): Server<undefined> {
    return Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: (request, server) => {
        const url = new URL(request.url);
        if (url.pathname === "/gateway") {
          return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
        }
        this.requests.push(`${request.method} ${url.pathname}`);
        return this.#hanging ? new Promise<Response>(() => {}) : this.#answer(request, url);
      },
      websocket: {
        open: (socket) => {
          this.#sockets.add(socket);
          socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
        },
        close: (socket) => void this.#sockets.delete(socket),
        message: (_, text) => {
          const { op, d } = JSON.parse(String(text)) as { op: number; d: MembersWanted };
          if (op === 37 && !this.#hanging) this.#sendList(d);
          if (this.#hanging) return;
          if (op === 2) this.#dispatch("READY", this.#ready());
          if (op === 6) this.#dispatch("RESUMED", {});
          if (op === 8) this.#sendMembers(d);
        },
      },
    });
  }

  get apiBase(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  get gatewayUrl(): string {
    return `ws://127.0.0.1:${this.#port}/gateway?v=9&encoding=json`;
  }

  async stop(): Promise<void> {
    await this.#server.stop(true);
  }

  /** Come back at the same address after `stop`. */
  restart(): void {
    this.#server = this.#serve(this.#port);
  }

  receive(channelId: string, id: string, content: string, mentionsMe = false): void {
    const received = message(id, channelId, FRIEND, content);
    if (mentionsMe) received.mentions = [ME];
    this.#messages.get(channelId)?.push(received);
    this.#dispatch("MESSAGE_CREATE", received);
  }

  friendReacts(channelId: string, messageId: string, name: string, added: boolean): void {
    this.#dispatch(added ? "MESSAGE_REACTION_ADD" : "MESSAGE_REACTION_REMOVE", {
      channel_id: channelId,
      message_id: messageId,
      user_id: FRIEND.id,
      emoji: { id: null, name },
      type: 0,
    });
  }

  friendTypes(channelId: string): void {
    this.#dispatch("TYPING_START", { channel_id: channelId, user_id: FRIEND.id, timestamp: 0 });
  }

  failNextSend(): void {
    this.#failNextSend = true;
  }

  holdUploads(held = true): void {
    this.#holdUploads = held;
  }

  hang(): void {
    this.#hanging = true;
  }

  #dispatch(t: string, d: unknown): void {
    this.#sequence += 1;
    const event = JSON.stringify({ op: 0, s: this.#sequence, t, d });
    for (const socket of this.#sockets) socket.send(event);
  }

  /** The parts of the list of members that are on screen. */
  #sendList({ subscriptions = {} }: MembersWanted): void {
    for (const ranges of Object.values(subscriptions[GUILD.id]?.channels ?? {})) {
      this.#dispatch("GUILD_MEMBER_LIST_UPDATE", {
        guild_id: GUILD.id,
        id: "everyone",
        member_count: ROWS.length - GROUPS.length,
        online_count: 2,
        groups: GROUPS.map(({ id, people }) => ({ id, count: people.length })),
        ops: ranges.map(([from, to]) => ({
          op: "SYNC",
          range: [from, to],
          items: ROWS.slice(from, to + 1).map(({ group, count, person }) =>
            person
              ? { member: { user: person, roles: [], presence: { status: group, activities: [] } } }
              : { group: { id: group, count } },
          ),
        })),
      });
    }
  }

  #sendMembers({ query, user_ids: ids, presences }: MembersWanted): void {
    const found = [FRIEND, ...MEMBERS].filter(({ id, username, global_name: name }) =>
      query === undefined
        ? ids?.includes(id)
        : [username, name].some((own) => own.toLowerCase().startsWith(query.toLowerCase())),
    );
    this.#dispatch("GUILD_MEMBERS_CHUNK", {
      guild_id: GUILD.id,
      members: found.map((user) => ({ user, roles: [] })),
      ...(presences && {
        presences: found.map(({ id }) => ({ user: { id }, status: "idle", activities: [] })),
      }),
      chunk_index: 0,
      chunk_count: 1,
    });
  }

  #ready(): object {
    const last = (id: string) => this.#messages.get(id)?.at(-1)?.id ?? null;
    return {
      user: ME,
      users: [FRIEND],
      session_id: "session",
      resume_gateway_url: this.gatewayUrl,
      guilds: [
        {
          id: GUILD.id,
          properties: { name: GUILD.name },
          roles: [{ id: GUILD.id, name: "@everyone", permissions: "2251799813721088" }],
          members: [{ user_id: ME.id, roles: [] }],
          emojis: [{ id: "77", name: "party_cat", roles: [], available: true }],
          channels: [
            { id: QUIET, type: 0, name: "quiet", position: 1, last_message_id: last(QUIET) },
            { id: GENERAL, type: 0, name: "general", position: 0, last_message_id: last(GENERAL) },
          ],
        },
      ],
      private_channels: [
        { id: DIRECT, type: 1, recipient_ids: [FRIEND.id], last_message_id: last(DIRECT) },
      ],
      read_state: {
        entries: [GENERAL, DIRECT].map((id) => ({ id, last_message_id: last(id) })),
      },
    };
  }

  /** Hand out places for files, and take them. */
  async #storeFile(request: Request, name: string): Promise<Response> {
    if (this.#holdUploads) {
      this.#holdUploads = false;
      return new Promise(() => {});
    }
    // Discord's storage must not hear who sends the file.
    if (request.headers.has("authorization")) return new Response(null, { status: 400 });
    this.stored.set(name, await request.text());
    return new Response(null);
  }

  #placesFor(files: { id: string; filename: string }[]): Response {
    return Response.json({
      attachments: files.map(({ id, filename }) => {
        const upload_filename = `${crypto.randomUUID()}/${filename}`;
        const place = encodeURIComponent(upload_filename);
        return { id, upload_filename, upload_url: `${this.apiBase}/storage/${place}?sign=1` };
      }),
    });
  }

  async #answer(request: Request, url: URL): Promise<Response> {
    const { pathname } = url;
    if (pathname.startsWith("/storage/")) {
      return this.#storeFile(request, decodeURIComponent(pathname.slice("/storage/".length)));
    }
    const body =
      request.method === "GET"
        ? {}
        : ((await request.json().catch(() => ({}))) as Record<string, string>);
    if (pathname === "/auth/login") {
      return LOGINS.some((known) => body.login === known.login && body.password === known.password)
        ? Response.json({ token: "token" })
        : Response.json({ code: 50_035, message: "Invalid Form Body" }, { status: 400 });
    }
    if (pathname === "/auth/logout") return new Response(null, { status: 204 });
    if (pathname === "/users/@me") return Response.json(ME);
    if (pathname === "/users/@me/mentions") {
      const mentions = [...this.#messages.values()].flat().filter((known) => known.mentions);
      return Response.json(this.#page(mentions, url.searchParams));
    }
    if (pathname === "/interactions") return this.#interact(body);
    if (pathname.endsWith("/profile")) return this.#profile(pathname.split("/")[2] ?? "");
    if (pathname === "/read-states/ack-bulk") return new Response(null, { status: 204 });
    if (/^\/users\/@me\/guilds\/[^/]+\/settings$/.test(pathname)) {
      return Response.json(this.#changeSettings(pathname.split("/")[4] ?? "", body));
    }
    if (pathname.endsWith("/messages/search")) return this.#search(pathname, url.searchParams);
    const [, , channelId = "", kind, id] = pathname.split("/");
    const messages = this.#messages.get(channelId);
    if (!pathname.startsWith("/channels/") || !messages) {
      return Response.json({ code: 10_003, message: "Unknown Channel" }, { status: 404 });
    }
    if (kind === "polls") {
      const answers = (body as { answer_ids?: number[] }).answer_ids ?? [];
      this.votes.push(answers);
      if (answers.includes(9)) return Response.json({ code: 50_035 }, { status: 400 });
      return new Response(null, { status: 204 });
    }
    if (pathname.includes("/messages/pins")) {
      const pinned = messages.find((known) => known.id === pathname.split("/")[5]);
      if (request.method === "GET") {
        const items = messages.filter((known) => known.pinned).toReversed();
        const pinned_at = "2026-01-02T00:00:00+00:00";
        return Response.json({
          items: items.map((message) => ({ pinned_at, message })),
          has_more: false,
        });
      }
      if (!pinned) return Response.json({ code: 10_008 }, { status: 404 });
      pinned.pinned = request.method === "PUT";
      this.#dispatch("CHANNEL_PINS_UPDATE", { guild_id: GUILD.id, channel_id: channelId });
      return new Response(null, { status: 204 });
    }
    if (kind === "messages" && pathname.includes("/reactions/")) {
      const [name = "", emojiId = null] = decodeURIComponent(pathname.split("/")[6] ?? "").split(
        ":",
      );
      const added = request.method === "PUT";
      if (!messages.some((known) => known.id === id)) {
        return Response.json({ code: 10_008 }, { status: 404 });
      }
      this.#dispatch(added ? "MESSAGE_REACTION_ADD" : "MESSAGE_REACTION_REMOVE", {
        channel_id: channelId,
        message_id: id,
        user_id: ME.id,
        emoji: { id: emojiId, name },
      });
      return new Response(null, { status: 204 });
    }
    if (kind === "attachments") return this.#placesFor(body.files as never);
    if (kind === "typing" || pathname.endsWith("/ack")) return Response.json({ token: null });
    if (request.method === "GET") return Response.json(this.#page(messages, url.searchParams));
    if (request.method === "POST") return this.#post(channelId, messages, body);
    const known = messages.find((other) => other.id === id);
    if (!known) return Response.json({ code: 10_008 }, { status: 404 });
    if (request.method === "PATCH") {
      known.content = body.content ?? "";
      this.#dispatch("MESSAGE_UPDATE", known);
      return Response.json(known);
    }
    messages.splice(messages.indexOf(known), 1);
    this.#dispatch("MESSAGE_DELETE", { id, channel_id: channelId });
    return new Response(null, { status: 204 });
  }

  /** Mutes of a server, or of the direct messages (`@me`), with those of its channels. */
  #changeSettings(place: string, body: Record<string, unknown>): object {
    const { channel_overrides: changed = {}, ...own } = body;
    const known = this.#settings.get(place) ?? { own: {}, channels: {} };
    const settings = {
      own: { ...known.own, ...own },
      channels: { ...known.channels, ...(changed as Record<string, object>) },
    };
    this.#settings.set(place, settings);
    const answer = {
      guild_id: place === "@me" ? null : place,
      message_notifications: 3,
      ...settings.own,
      channel_overrides: Object.entries(settings.channels).map(([channel_id, fields]) => ({
        channel_id,
        message_notifications: 3,
        ...fields,
      })),
    };
    this.#dispatch("USER_GUILD_SETTINGS_UPDATE", answer);
    return answer;
  }

  /** A message with everything Discord sends. */
  post(channelId: string, raw: object): void {
    const posted = { ...message("0", channelId, FRIEND, ""), ...raw };
    this.#messages.get(channelId)?.push(posted);
    this.#dispatch("MESSAGE_CREATE", posted);
  }

  /** The app does what its button is called after. */
  #interact(body: Record<string, unknown>): Response {
    this.interactions.push(body);
    const { nonce, session_id: session, data } = body;
    if (session !== "session") return Response.json({ code: 50_035 }, { status: 400 });
    const events: Record<string, string> = {
      fail: "INTERACTION_FAILURE",
      form: "INTERACTION_MODAL_CREATE",
    };
    const { custom_id: id } = data as { custom_id: string };
    this.#dispatch(events[id] ?? "INTERACTION_SUCCESS", { id: "1", nonce });
    return new Response(null, { status: 204 });
  }

  #profile(userId: string): Response {
    const user = [FRIEND, ...MEMBERS].find(({ id }) => id === userId);
    if (!user) return Response.json({ code: 10_013, message: "Unknown User" }, { status: 404 });
    return Response.json({
      user: { ...user, primary_guild: { identity_enabled: true, tag: "TCRD" } },
      user_profile: { bio: BIO },
      guild_member: { roles: [], joined_at: "2024-03-12T12:00:00+00:00" },
      mutual_guilds: [{ id: GUILD.id }],
      mutual_friends_count: 1,
    });
  }

  #search(pathname: string, query: URLSearchParams): Response {
    if (this.notIndexed > 0) {
      this.notIndexed -= 1;
      const early = { message: "Index not yet available", code: 110_000, retry_after: 0 };
      return Response.json(early, { status: 202 });
    }
    const [, place, id = ""] = pathname.split("/");
    const authors = query.getAll("author_id");
    const found = [...this.#messages]
      .filter(([channelId]) => (place === "guilds" ? channelId !== DIRECT : channelId === id))
      .flatMap(([, messages]) => messages)
      .filter(({ content }) => content.includes(query.get("content") ?? ""))
      .filter(({ author }) => authors.length === 0 || authors.includes((author as User).id))
      .toReversed();
    const offset = Number(query.get("offset") ?? 0);
    return Response.json({
      total_results: found.length,
      messages: found.slice(offset, offset + 25).map((message) => [message]),
    });
  }

  /** Newest first, like Discord. */
  #page(messages: RawMessage[], query: URLSearchParams): RawMessage[] {
    const limit = Number(query.get("limit") ?? 50);
    const [after, around] = [query.get("after"), query.get("around")];
    const until = (id: string): RawMessage[] =>
      messages.filter((known) => Number(known.id) <= Number(id));
    if (after !== null) {
      const start = until(after).length;
      return messages.slice(start, start + limit).reverse();
    }
    if (around !== null) {
      const start = Math.max(0, until(around).length - limit / 2 - 1);
      return messages.slice(start, until(around).length + limit / 2 - 1).reverse();
    }
    const before = Number(query.get("before") ?? Infinity);
    const older = messages.filter((known) => Number(known.id) < before);
    return older.slice(-limit).reverse();
  }

  #post(
    channelId: string,
    messages: RawMessage[],
    { attachments, ...body }: Record<string, string> & { attachments?: unknown },
  ): Response {
    if (this.#failNextSend) {
      this.#failNextSend = false;
      return Response.json({ message: "internal" }, { status: 500 });
    }
    this.#nextId += 1;
    const sent = message(String(this.#nextId), channelId, ME, body.content ?? "");
    this.sent.push(sent.content);
    if (body.nonce) sent.nonce = body.nonce;
    const files = (attachments ?? []) as { filename: string; uploaded_filename: string }[];
    sent.attachments = files.map(({ filename, uploaded_filename: name }, index) => ({
      id: String(index),
      filename,
      url: "https://cdn.discordapp.com/attachments/file",
      size: this.stored.get(name)?.length ?? 0,
    }));
    messages.push(sent);
    this.#dispatch("MESSAGE_CREATE", sent);
    return Response.json(sent);
  }
}
