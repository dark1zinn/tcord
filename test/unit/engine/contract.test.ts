/** What the app may expect of an engine. Runs against the fake and against Rust with a local Discord. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine } from "../../../src/engine/client.ts";
import type { Change } from "../../../src/engine/generated/Change.ts";
import type { ErrorCode } from "../../../src/engine/generated/ErrorCode.ts";
import { EngineError, type EnginePort } from "../../../src/engine/port.ts";
import { FakeDiscord } from "../../fakes/discord.ts";
import { FakeEngine } from "../../fakes/engine.ts";
import {
  BIO,
  DIRECT,
  FRIEND,
  GENERAL,
  GUILD,
  HISTORY,
  LOGIN,
  MESSAGE_IDS,
  QUIET,
  type World,
  ME,
} from "../../fakes/world.ts";

interface Setup {
  engine: EnginePort;
  discord: World;
  stop(): Promise<void>;
}

const engines: [string, () => Setup][] = [
  [
    "fake",
    () => {
      const engine = new FakeEngine();
      return { engine, discord: engine, stop: async () => engine.close() };
    },
  ],
  [
    "Rust",
    () => {
      const discord = new FakeDiscord();
      const { apiBase, gatewayUrl } = discord;
      const engine = openEngine({ apiBase, gatewayUrl, memoryStore: true });
      return {
        engine,
        discord,
        stop: async () => {
          engine.close();
          await discord.stop();
        },
      };
    },
  ],
];

describe.each(engines)("%s engine", (_, start) => {
  let setup: Setup;
  let engine: EnginePort;
  let discord: World;
  let changes: Change[];

  beforeEach(() => {
    setup = start();
    ({ engine, discord } = setup);
    changes = [];
    engine.subscribe((batch) => changes.push(...batch));
  });

  afterEach(() => setup.stop());

  /** Wait until something is true, checking whenever a change arrives. */
  async function until(what: string, condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
      await Bun.sleep(2);
    }
  }

  const seen = (type: Change["type"]) => changes.some((change) => change.type === type);
  const texts = (channelId: string) => engine.history(channelId).messages.map((m) => m.content);

  async function signIn(): Promise<void> {
    await engine.loginPassword(LOGIN.login, LOGIN.password);
    await engine.connect();
  }

  async function failure(call: Promise<unknown>): Promise<ErrorCode> {
    const error = await call.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (!(error instanceof EngineError)) throw new Error(`expected a failure, got ${error}`);
    return error.code;
  }

  test("a refused login says why, a right one signs in", async () => {
    expect(engine.auth().kind).toBe("loggedOut");
    const refused = await engine.loginPassword(LOGIN.login, "wrong");
    expect(refused).toMatchObject({ kind: "waitingForCredentials", failure: "invalidCredentials" });
    expect(await failure(engine.loginPassword("", ""))).toBe("invalidInput");

    const accepted = await engine.loginPassword(LOGIN.login, LOGIN.password);
    expect(accepted).toMatchObject({ kind: "authenticated", failure: null });
    expect(accepted.user?.username).toBe("me");
    expect(engine.auth()).toEqual(accepted);
    await until("the login change", () =>
      changes.some((change) => change.type === "auth" && change.snapshot.kind === "authenticated"),
    );
  });

  describe("files", () => {
    let folder: string;
    const contents = "what is in the file";
    const file = (name: string, temporary = false) => ({
      path: join(folder, name),
      name,
      temporary,
    });
    const last = () => engine.history(QUIET).messages.at(-1);
    const files = () => last()?.attachments.map(({ filename, size }) => [filename, size]);

    beforeEach(async () => {
      folder = await mkdtemp(join(tmpdir(), "tcord-files-"));
      await Bun.write(join(folder, "one.txt"), contents);
      await Bun.write(join(folder, "two.txt"), "2");
      await signIn();
      await engine.loadHistory(QUIET);
    });
    afterEach(() => rm(folder, { recursive: true }));

    test("are sent with a message or alone, and only what Tcord made is deleted", async () => {
      const both = [file("one.txt"), file("two.txt", true)];
      await engine.send(QUIET, "look", undefined, both);
      expect(last()).toMatchObject({ content: "look", state: "sent", uploaded: null });
      expect(files()).toEqual([
        ["one.txt", contents.length],
        ["two.txt", 1],
      ]);
      expect(await Bun.file(both[0]!.path).exists()).toBe(true);
      await until("no copy", () => !existsSync(both[1]!.path));
      await engine.send(QUIET, "", undefined, [file("one.txt")]);
      expect(last()).toMatchObject({ content: "", state: "sent" });
    });

    test("that are not there stop the message before it shows up", async () => {
      const sending = engine.send(QUIET, "precious", undefined, [file("three.txt")]);
      expect(await failure(sending)).toBe("file");
      expect(texts(QUIET)).toEqual([]);
    });

    test("stay with a message that failed, for another try", async () => {
      discord.failNextSend();
      const sending = engine.send(QUIET, "precious", undefined, [file("one.txt", true)]);
      expect(await failure(sending)).toBe("http");
      expect(last()).toMatchObject({ content: "precious", state: "failed", uploaded: null });
      expect(files()).toEqual([["one.txt", contents.length]]);
      expect(engine.unsent()).toEqual([{ message: last()!, files: [file("one.txt", true)] }]);
      await engine.retry(last()!.id);
      expect(engine.unsent()).toEqual([]);
      expect(last()).toMatchObject({ content: "precious", state: "sent" });
      expect(files()).toEqual([["one.txt", contents.length]]);
    });

    test("stop on request, and the message is not lost", async () => {
      discord.holdUploads();
      const sending = engine.send(QUIET, "too large", undefined, [file("one.txt")]);
      const stopped = failure(sending);
      await until("a pending message", () => last()?.uploaded != null);
      engine.discard(last()!.id);
      expect(await stopped).toBe("cancelled");
      expect(last()).toMatchObject({ content: "too large", state: "failed", uploaded: null });
      // It may have stopped before anything was sent.
      discord.holdUploads(false);
      await engine.retry(last()!.id);
      expect(last()?.state).toBe("sent");
      expect(files()).toEqual([["one.txt", contents.length]]);
    });
  });

  test("people are found by name, also those nobody saw yet", async () => {
    await signIn();
    await engine.loadHistory(GENERAL);
    const names = (query: string) => engine.mentionables(GENERAL, query).map(({ name }) => name);
    await until("the friend", () => names("frie").length > 0);
    expect(engine.mentionables(GENERAL, "frie")).toEqual([
      { kind: "user", id: FRIEND.id, name: "A Friend", username: "friend", color: null },
    ]);
    expect(names("be")).toEqual([]);
    changes = [];
    engine.findMembers(GENERAL, "be");
    await until("the members", () => seen("members") && names("be").length > 0);
    expect(names("be")).toEqual(["Beatriz", "Bento"]);
    expect(names("bia")).toEqual(["Beatriz"]);
    // Only the other one is in a conversation.
    expect(engine.mentionables(DIRECT, "").map(({ name }) => name)).toEqual(["A Friend"]);
  });

  test("connecting fills the lists", async () => {
    expect(engine.guilds()).toEqual([]);
    expect(engine.me()).toBeNull();
    expect(await failure(engine.connect())).toBe("unauthorized");
    await signIn();
    await until("a reset", () => seen("reset"));
    expect(engine.me()?.username).toBe("me");
    expect(engine.guilds()).toEqual([
      {
        ...GUILD,
        icon: null,
        unavailable: false,
        unread: false,
        mentions: 0,
        muted: false,
        mutedUntil: null,
      },
    ]);
    const channels = engine.guildChannels(GUILD.id);
    expect(channels.map((channel) => channel.title)).toEqual(["general", "quiet"]);
    expect(channels[0]).toMatchObject({ kind: "text", accessible: true, writable: true });
    expect(engine.privateChannels()).toMatchObject([
      { id: DIRECT, kind: "dm", title: FRIEND.global_name },
    ]);
    expect(engine.channel(QUIET)?.name).toBe("quiet");
    expect(engine.channel("404")).toBeNull();
  });

  test("an attempt to connect can be given up", async () => {
    await engine.loginPassword(LOGIN.login, LOGIN.password);
    discord.hang();
    const attempt = failure(engine.connect());
    await Bun.sleep(20);
    engine.disconnect();
    expect(await attempt).toBe("cancelled");
    expect(engine.auth().kind).toBe("authenticated");
  });

  test("everything unread is in one list, direct messages first", async () => {
    await signIn();
    expect(engine.unreadChannels()).toEqual([]);
    discord.receive(QUIET, "2000", "@me look", true);
    discord.receive(GENERAL, "2001", "news");
    discord.receive(DIRECT, "2002", "hi");
    await until("three unread channels", () => engine.unreadChannels().length === 3);
    const [direct, ...others] = engine.unreadChannels();
    expect(direct).toMatchObject({ id: DIRECT, mentions: 1, lastReadId: "900", readable: true });
    expect(others.map((item) => [item.id, item.mentions, item.lastReadId]).sort()).toEqual([
      [GENERAL, 0, MESSAGE_IDS.at(-1)!],
      [QUIET, 1, null],
    ]);
    await engine.markRead(DIRECT, "2002");
    expect(engine.channel(DIRECT)).toMatchObject({ unread: false, lastReadId: "2002" });
    expect(engine.unreadChannels()).toHaveLength(2);
  });

  test("what is muted is news only when it mentions the user", async () => {
    await signIn();
    const news = (): string[] => engine.unreadChannels().map(({ id }) => id);
    discord.receive(QUIET, "2000", "chatter");
    discord.receive(DIRECT, "2001", "hi");
    await until("both", () => news().length === 2);
    await engine.muteChannel(QUIET, Infinity);
    expect(engine.channel(QUIET)).toMatchObject({
      unread: true,
      quiet: true,
      muted: true,
      mutedHere: true,
      mutedUntil: null,
    });
    expect(engine.guilds()).toMatchObject([{ unread: false, muted: false }]);
    expect(news()).toEqual([DIRECT]);
    await until("the change", () =>
      changes.some((change) => change.type === "channels" && change.guildId === GUILD.id),
    );
    await engine.muteChannel(DIRECT, Infinity);
    discord.receive(DIRECT, "2002", "still there?");
    discord.receive(QUIET, "2003", "you!", true);
    await until("the mention", () => engine.channel(QUIET)?.mentions === 1);
    expect(engine.channel(DIRECT)?.mentions).toBe(1);
    expect(news()).toEqual([DIRECT, QUIET]);
    await engine.muteChannel(QUIET, null);
    expect(engine.channel(QUIET)).toMatchObject({ quiet: false, muted: false });

    const before = Date.now();
    await engine.muteGuild(GUILD.id, 3600);
    const [guild] = engine.guilds();
    expect(guild).toMatchObject({ muted: true, unread: false, mentions: 1 });
    // Discord counts in whole seconds.
    expect(Math.abs((guild?.mutedUntil ?? 0) - before - 3_600_000)).toBeLessThan(3000);
    expect(engine.channel(GENERAL)).toMatchObject({ muted: true, mutedHere: false });
    expect(await failure(engine.muteChannel("404", 60))).toBe("notFound");
  });

  test("only messages to the user raise an alert", async () => {
    await signIn();
    const alerts = (): string[] =>
      changes.flatMap((change) => (change.type === "alert" ? [change.message.id] : []));
    discord.receive(GENERAL, "2000", "chatter");
    discord.receive(GENERAL, "2001", "you!", true);
    discord.receive(DIRECT, "2002", "hi");
    await until("both alerts", () => alerts().length === 2);
    await engine.muteChannel(DIRECT, Infinity);
    discord.receive(DIRECT, "2003", "still there?");
    discord.receive(QUIET, "2004", "you, again", true);
    await until("the last one", () => alerts().includes("2004"));
    expect(alerts()).toEqual(["2001", "2002", "2004"]);
    const last = changes.findLast((change) => change.type === "alert");
    expect(last).toMatchObject({
      channel: { id: QUIET, title: "quiet", mentions: 1 },
      message: { authorName: FRIEND.global_name, content: "you, again" },
    });
  });

  test("mentions are listed across channels, and read states move both ways", async () => {
    await signIn();
    for (let id = 2000; id < 2030; id++) discord.receive(QUIET, String(id), `you ${id}`, true);
    discord.receive(GENERAL, "2030", "and here", true);
    discord.receive(GENERAL, "2031", "not you");
    await until("the messages", () => engine.channel(GENERAL)?.lastMessageId === "2031");
    expect(engine.mentions().loaded).toBe(false);
    await engine.loadMentions();
    const [first, last] = [engine.mentions().messages[0], engine.mentions().messages.at(-1)];
    expect(last).toMatchObject({ id: "2030", channelId: GENERAL, mentionsMe: true });
    expect(engine.mentions()).toMatchObject({ loaded: true, hasMoreBefore: true });
    expect(Number(first?.id)).toBeLessThan(2030);
    await engine.loadMentions(true);
    expect(engine.mentions().messages).toHaveLength(31);
    expect(engine.mentions().hasMoreBefore).toBe(false);
    await until("the change", () => seen("mentions"));

    await engine.markAllRead([QUIET, GENERAL]);
    expect(engine.unreadChannels()).toEqual([]);
    await engine.loadHistory(QUIET);
    await engine.markUnread(QUIET, "2028");
    expect(engine.channel(QUIET)).toMatchObject({ unread: true, mentions: 2, lastReadId: "2027" });
  });

  test("a history can start anywhere and goes on to the newest message", async () => {
    await signIn();
    const shown = () => engine.history(GENERAL).messages.map(({ id }) => id);
    await engine.loadHistory(GENERAL, { around: "1020" });
    expect(shown()).toContain("1020");
    expect(shown()).not.toContain("1059");
    expect(engine.history(GENERAL)).toMatchObject({ hasMoreAfter: true, loaded: true });
    // It would stand below messages that are not next to it.
    discord.receive(GENERAL, "1100", "just now");
    await until("the news", () => engine.channel(GENERAL)?.lastMessageId === "1100");
    expect(shown()).not.toContain("1100");
    await engine.loadHistory(GENERAL, "newer");
    expect(shown().at(-1)).toBe("1100");
    expect(shown()).toEqual(shown().toSorted((one, other) => Number(one) - Number(other)));
    expect(engine.history(GENERAL).hasMoreAfter).toBe(false);
    await engine.loadHistory(GENERAL, { around: "1005" });
    await engine.loadHistory(GENERAL);
    expect(shown()).toHaveLength(50);
    expect(engine.history(GENERAL).hasMoreAfter).toBe(false);
  });

  test("a search pages through its results", async () => {
    await signIn();
    const request = {
      guildId: GUILD.id,
      channelId: null,
      content: "message 10",
      authorIds: [FRIEND.id],
      channelIds: [],
      mentionIds: [],
      has: [],
      minId: null,
      maxId: null,
      pinned: null,
      order: "newest" as const,
    };
    await engine.search(request);
    const ids = () => engine.found().messages.map(({ id }) => id);
    expect(ids()).toEqual(MESSAGE_IDS.toReversed().slice(0, 25));
    expect(engine.found()).toMatchObject({ total: HISTORY, hasMore: true });
    await engine.search(request, true);
    await engine.search(request, true);
    expect(ids()).toEqual(MESSAGE_IDS.toReversed());
    expect(engine.found().hasMore).toBe(false);
    await engine.search({ ...request, content: "nothing like it" });
    expect(engine.found()).toEqual({ messages: [], total: 0, fromCopy: false, hasMore: false });
    await until("the change", () => seen("found"));
  });

  test("a person is known at once, and Discord tells the rest", async () => {
    await signIn();
    expect(engine.person("77", GUILD.id)).toBeNull();
    expect(engine.person(FRIEND.id, null)).toMatchObject({ name: FRIEND.global_name, bio: null });
    const profile = await engine.loadProfile(FRIEND.id, GUILD.id);
    expect(profile).toMatchObject({ bio: BIO, mutualGuilds: [GUILD.name] });
    expect(profile.joinedAt).toBe(Date.UTC(2024, 2, 12, 12));
    await expect(engine.loadProfile("77", null)).rejects.toMatchObject({ code: "notFound" });
  });

  test("only the parts of the member list on screen are fetched", async () => {
    await signIn();
    engine.open([GENERAL]);
    expect(engine.memberList(GENERAL, 0, 10)).toMatchObject({ rows: [], loaded: false });
    engine.watchMembers(GENERAL, 0, 9);
    await until("the list", () => engine.memberList(GENERAL, 0, 10).loaded);
    const { rows, total, members } = engine.memberList(GENERAL, 0, 4);
    expect([total, members]).toEqual([256, 254]);
    expect(rows).toMatchObject([
      { type: "group", id: "online", count: 2 },
      { type: "member", id: ME.id },
      { type: "member", name: FRIEND.global_name, presence: { status: "online" } },
      { type: "group", id: "offline", count: 252 },
    ]);
    const last = () => engine.memberList(GENERAL, 255, 5).rows;
    expect(last()).toEqual([{ type: "missing" }]);
    engine.watchMembers(GENERAL, 246, 255);
    await until("the end", () => last()[0]?.type === "member");
    expect(last()).toMatchObject([{ name: "member249" }]);
    expect(engine.memberList(GENERAL, 150, 1).rows).toEqual([{ type: "missing" }]);
    engine.watchMembers(null, 0, 0);
    expect(engine.memberList(GENERAL, 0, 10).loaded).toBe(false);
  });

  test("pins are listed, added and taken off", async () => {
    await signIn();
    await engine.loadHistory(GENERAL);
    const pins = () => engine.pins(GENERAL).items.map(({ message }) => message.id);
    expect(engine.channel(GENERAL)?.pinnable).toBe(true);
    expect(engine.pins(GENERAL)).toEqual({ items: [], hasMore: false, loaded: false });
    await engine.pin(GENERAL, "1010", true);
    await engine.pin(GENERAL, "1050", true);
    expect(engine.history(GENERAL).messages.find(({ id }) => id === "1050")?.pinned).toBe(true);
    await engine.loadPins(GENERAL);
    expect(pins()).toEqual(["1050", "1010"]);
    expect(engine.pins(GENERAL)).toMatchObject({ loaded: true, hasMore: false });
    await engine.pin(GENERAL, "1050", false);
    expect(pins()).toEqual(["1010"]);
    await until("the change", () => seen("pins"));
    expect(await failure(engine.pin(GENERAL, "404", true))).toBe("notFound");
  });

  test("a history loads page by page", async () => {
    await signIn();
    engine.open([GENERAL]);
    expect(engine.history(GENERAL)).toEqual({
      messages: [],
      hasMoreBefore: true,
      hasMoreAfter: false,
      loaded: false,
    });
    await engine.loadHistory(GENERAL);
    const newest = engine.history(GENERAL);
    expect(newest.messages.map((m) => m.id)).toEqual(MESSAGE_IDS.slice(-50));
    expect(newest).toMatchObject({ hasMoreBefore: true, loaded: true });
    expect(newest.messages[0]).toMatchObject({ state: "sent", authorName: FRIEND.global_name });
    await until("the history change", () => seen("history"));

    await engine.loadHistory(GENERAL, "older");
    const all = engine.history(GENERAL);
    expect(all.messages).toHaveLength(HISTORY);
    expect(all.hasMoreBefore).toBe(false);
    expect(await failure(engine.loadHistory("404"))).toBe("notFound");
  });

  test("a sent message is pending, then confirmed once", async () => {
    await signIn();
    await engine.loadHistory(QUIET);
    const sending = engine.send(QUIET, "hello");
    await until("the pending message", () =>
      changes.some(
        (change) => change.type === "messageUpserted" && change.message.state === "pending",
      ),
    );
    await sending;
    await until("the confirmed message", () =>
      changes.some(
        (change) => change.type === "messageUpserted" && change.message.state === "sent",
      ),
    );
    expect(engine.history(QUIET).messages).toMatchObject([{ content: "hello", state: "sent" }]);

    const [first] = engine.history(QUIET).messages;
    await engine.send(QUIET, "a reply", first?.id);
    expect(texts(QUIET)).toEqual(["hello", "a reply"]);
    expect(await failure(engine.send(QUIET, "  "))).toBe("invalidInput");
    expect(await failure(engine.send(QUIET, "to nothing", "404"))).toBe("notFound");
    expect(texts(QUIET)).toEqual(["hello", "a reply"]);
  });

  test("a failed message stays until it is retried or discarded", async () => {
    await signIn();
    await engine.loadHistory(QUIET);
    const failOne = async () => {
      discord.failNextSend();
      expect(await failure(engine.send(QUIET, "precious"))).toBe("http");
      const last = engine.history(QUIET).messages.at(-1);
      expect(last).toMatchObject({ content: "precious", state: "failed" });
      return last?.id ?? "";
    };
    const retried = await failOne();
    await engine.retry(retried);
    expect(engine.history(QUIET).messages).toMatchObject([{ content: "precious", state: "sent" }]);
    expect(await failure(engine.retry(retried))).toBe("notFound");

    engine.discard(await failOne());
    expect(engine.history(QUIET).messages).toHaveLength(1);
  });

  test("messages can be edited and deleted", async () => {
    await signIn();
    await engine.loadHistory(QUIET);
    await engine.send(QUIET, "teh");
    const id = engine.history(QUIET).messages[0]?.id ?? "";
    await engine.edit(QUIET, id, "the");
    expect(texts(QUIET)).toEqual(["the"]);
    await engine.delete(QUIET, id);
    expect(texts(QUIET)).toEqual([]);
    await until("the removal", () =>
      changes.some((change) => change.type === "messageRemoved" && change.messageId === id),
    );
    expect(await failure(engine.delete(QUIET, id))).toBe("notFound");
  });

  test("incoming messages count as unread until they are read", async () => {
    await signIn();
    await engine.loadHistory(QUIET);
    discord.receive(QUIET, "7000", "psst");
    discord.receive(QUIET, "7001", "you", true);
    discord.receive(DIRECT, "7002", "hi");
    await until("the messages", () => engine.channel(DIRECT)?.mentions === 1);
    expect(texts(QUIET)).toEqual(["psst", "you"]);
    expect(engine.history(QUIET).messages[1]?.mentionsMe).toBe(true);
    expect(engine.channel(QUIET)).toMatchObject({ unread: true, mentions: 1 });
    expect(engine.guilds()).toMatchObject([{ unread: true, mentions: 1 }]);
    await until("the unread change", () => seen("unread"));

    await engine.markRead(QUIET, "7001");
    expect(engine.channel(QUIET)).toMatchObject({ unread: false, mentions: 0 });
    expect(engine.guilds()).toMatchObject([{ unread: false, mentions: 0 }]);
  });

  test("reactions of others are counted while a message is on screen", async () => {
    await signIn();
    await engine.loadHistory(DIRECT);
    const reactions = (): string[] =>
      engine
        .history(DIRECT)
        .messages.flatMap((message) => message.reactions)
        .map(({ emoji, count, me }) => `${emoji.name} ${count} ${me}`);
    expect(reactions()).toEqual([]);
    changes = [];
    discord.friendReacts(DIRECT, "900", "👍", true);
    discord.friendReacts(DIRECT, "900", "🎉", true);
    await until("both", () => reactions().length === 2);
    expect(reactions()).toEqual(["👍 1 false", "🎉 1 false"]);
    await until("changes", () => changes.some(({ type }) => type === "messageUpserted"));
    discord.friendReacts(DIRECT, "900", "👍", false);
    await until("one", () => reactions().length === 1);
    expect(reactions()).toEqual(["🎉 1 false"]);
  });

  test("an own reaction shows at once, counts once, and goes when it is refused", async () => {
    await signIn();
    await engine.loadHistory(DIRECT);
    const thumb = { id: null, name: "👍", animated: false };
    const reactions = () => engine.history(DIRECT).messages[0]?.reactions;
    discord.friendReacts(DIRECT, "900", "👍", true);
    await until("the friend's", () => reactions()?.length === 1);
    await engine.react(DIRECT, "900", thumb, true);
    // Discord repeats it, too.
    await Bun.sleep(20);
    expect(reactions()).toEqual([{ emoji: thumb, count: 2, me: true }]);
    await engine.react(DIRECT, "900", thumb, false);
    await Bun.sleep(20);
    expect(reactions()).toEqual([{ emoji: thumb, count: 1, me: false }]);
    discord.hang();
    const waiting = failure(engine.react(DIRECT, "900", thumb, true));
    await until("the new one", () => reactions()?.[0]?.me === true);
    engine.close();
    expect(await waiting).toBe("cancelled");
  });

  test("typing is shown until the message arrives", async () => {
    await signIn();
    await engine.typing(GENERAL);
    expect(engine.typingUsers(GENERAL)).toEqual([]);
    discord.friendTypes(GENERAL);
    await until("typing", () => engine.typingUsers(GENERAL).length === 1);
    expect(engine.typingUsers(GENERAL)).toEqual([{ id: FRIEND.id, name: FRIEND.global_name }]);
    discord.receive(GENERAL, "7000", "done");
    await until("the message", () => engine.typingUsers(GENERAL).length === 0);
  });

  test("logging out forgets everything", async () => {
    await signIn();
    await engine.loadHistory(GENERAL);
    const after = await engine.logout();
    expect(after).toMatchObject({ kind: "loggedOut", user: null, revokeFailed: false });
    await until("the end of the session", () => seen("sessionEnded"));
    expect(engine.guilds()).toEqual([]);
    expect(engine.me()).toBeNull();
    expect(engine.history(GENERAL).messages).toEqual([]);
    expect(await failure(engine.loadHistory(GENERAL))).toBe("unauthorized");
  });

  test("closing ends every running call and all later ones", async () => {
    await signIn();
    await engine.loadHistory(QUIET);
    discord.hang();
    const calls = [
      engine.loadHistory(GENERAL),
      engine.loadThreads(GENERAL, false, 0),
      engine.send(QUIET, "too late"),
      engine.typing(GENERAL),
      engine.connect(),
    ].map(failure);
    await Bun.sleep(20);
    engine.close();
    engine.close();
    expect(await Promise.all(calls)).toEqual(calls.map(() => "cancelled"));
    expect(await failure(engine.loadHistory(GENERAL))).toBe("cancelled");
    const before = changes.length;
    await Bun.sleep(20);
    expect(changes.length - before).toBeLessThanOrEqual(3);
  });

  test("listeners are independent", async () => {
    let first = 0;
    let second = 0;
    const stop = engine.subscribe(() => (first += 1));
    engine.subscribe(() => (second += 1));
    stop();
    await signIn();
    await until("the second listener", () => second > 0);
    expect(first).toBe(0);
  });
});

test("Rust fetches a profile and whether they are there", async () => {
  const discord = new FakeDiscord();
  const { apiBase, gatewayUrl } = discord;
  const engine = openEngine({ apiBase, gatewayUrl, memoryStore: true });
  try {
    await engine.loginPassword(LOGIN.login, LOGIN.password);
    await engine.connect();
    expect(engine.presence("3").status).toBe("offline");
    const profile = await engine.loadProfile("3", GUILD.id);
    expect(profile).toMatchObject({ tag: "TCRD", mutualGuilds: [GUILD.name], mutualFriends: 1 });
    expect(profile.member?.userId).toBe("3");
    while (engine.presence("3").status !== "idle") await Bun.sleep(5);
  } finally {
    engine.close();
    await discord.stop();
  }
});

test("Rust uses the buttons of apps and votes", async () => {
  const discord = new FakeDiscord();
  const { apiBase, gatewayUrl } = discord;
  const engine = openEngine({ apiBase, gatewayUrl, memoryStore: true });
  const newest = () => engine.history(GENERAL).messages.at(-1);
  const answers = () => newest()?.poll?.answers.map(({ voted, votes }) => [voted, votes]);
  try {
    await engine.loginPassword(LOGIN.login, LOGIN.password);
    await engine.connect();
    await engine.loadHistory(GENERAL);
    const options = [{ label: "Ant", value: "a\u0007nt" }];
    const components = [
      {
        type: 1,
        components: [
          { type: 2, style: 1, label: "Go", custom_id: "g\u0007o" },
          { type: 2, style: 1, label: "Fail", custom_id: "fail" },
          { type: 2, style: 1, label: "Form", custom_id: "form" },
          { type: 2, style: 1, label: "Off", custom_id: "off", disabled: true },
        ],
      },
      { type: 1, components: [{ type: 3, custom_id: "pick", options, max_values: 2 }] },
    ];
    discord.post(GENERAL, { id: "3000", application_id: "42", components, flags: 64 });
    while (newest()?.id !== "3000") await Bun.sleep(5);
    // The interface knows the ids without control characters; the app gets its own.
    await engine.interact(GENERAL, "3000", "go", []);
    await engine.interact(GENERAL, "3000", "pick", ["ant"]);
    const place = { application_id: "42", guild_id: GUILD.id, channel_id: GENERAL };
    expect(discord.interactions).toMatchObject([
      { ...place, type: 3, message_flags: 64, data: { component_type: 2, custom_id: "g\u0007o" } },
      { ...place, data: { component_type: 3, custom_id: "pick", values: ["a\u0007nt"] } },
    ]);
    const failing = (id: string) =>
      engine.interact(GENERAL, "3000", id, []).then(
        () => null,
        (error: { code: string }) => error.code,
      );
    expect(await failing("fail")).toBe("appFailed");
    expect(await failing("form")).toBe("needsForm");
    expect(await failing("off")).toBe("notFound");

    const poll = {
      question: { text: "Best bug?" },
      answers: [1, 2, 9].map((answer_id) => ({ answer_id, poll_media: { text: "x" } })),
      expiry: "2999-01-01T00:00:00+00:00",
      allow_multiselect: true,
      results: { answer_counts: [{ id: 1, count: 4, me_voted: true }] },
    };
    discord.post(GENERAL, { id: "3001", poll });
    while (newest()?.id !== "3001") await Bun.sleep(5);
    await engine.vote(GENERAL, "3001", [2]);
    expect(discord.votes).toEqual([[2]]);
    expect(answers()).toEqual([
      [false, 3],
      [true, 1],
      [false, 0],
    ]);
    // What Discord refuses is taken back.
    await engine.vote(GENERAL, "3001", [9]).catch(() => {});
    expect(answers()).toEqual([
      [false, 3],
      [true, 1],
      [false, 0],
    ]);
  } finally {
    engine.close();
    await discord.stop();
  }
});

test("Rust answers from the copy of messages when Discord does not", async () => {
  const discord = new FakeDiscord();
  const folder = await mkdtemp(join(tmpdir(), "tcord-copy-"));
  const messagesFile = join(folder, "messages.db");
  const { apiBase, gatewayUrl } = discord;
  const engine = openEngine({ apiBase, gatewayUrl, messagesFile, memoryStore: true });
  const request = {
    guildId: GUILD.id,
    channelId: null,
    content: "MESSAGE 105",
    authorIds: [],
    channelIds: [],
    mentionIds: [],
    has: [],
    minId: null,
    maxId: null,
    pinned: null,
    order: "newest" as const,
  };
  const found = () => engine.found().messages.map(({ content }) => content);
  try {
    await engine.loginPassword(LOGIN.login, LOGIN.password);
    await engine.connect();
    await engine.loadHistory(GENERAL);
    discord.notIndexed = 2;
    await engine.search(request).catch(() => {});
    // Without being asked to, nothing is kept.
    expect(found()).toEqual([]);
    expect(existsSync(messagesFile)).toBe(false);

    engine.keepMessages(true);
    await engine.loadHistory(GENERAL);
    await engine.delete(GENERAL, "1055").catch(() => {});
    discord.receive(GENERAL, "2000", "message 105 again");
    while (engine.channel(GENERAL)?.lastMessageId !== "2000") await Bun.sleep(5);
    await engine.search(request).catch(() => {});
    expect(engine.found().fromCopy).toBe(true);
    expect(found()).toHaveLength(10);
    expect(found()[0]).toBe("message 105 again");
    expect(found()).not.toContain("message 1055");
    await engine.search({ ...request, content: "message 105" });
    expect(engine.found().fromCopy).toBe(false);

    await engine.logout();
    expect(existsSync(messagesFile)).toBe(false);
  } finally {
    engine.close();
    await discord.stop();
    await rm(folder, { recursive: true });
  }
});

test("Rust sends a file once, although the message needs two tries", async () => {
  const discord = new FakeDiscord();
  const folder = await mkdtemp(join(tmpdir(), "tcord-files-"));
  const { apiBase, gatewayUrl } = discord;
  const engine = openEngine({ apiBase, gatewayUrl, memoryStore: true });
  try {
    const path = join(folder, "large.txt");
    const contents = "0123456789".repeat(50_000);
    await Bun.write(path, contents);
    await engine.loginPassword(LOGIN.login, LOGIN.password);
    await engine.connect();
    await engine.loadHistory(QUIET);
    discord.failNextSend();
    const files = [{ path, name: "large.txt", temporary: false }];
    await engine.send(QUIET, "", undefined, files).catch(() => {});
    await engine.retry(engine.history(QUIET).messages.at(-1)!.id);
    expect([...discord.stored.values()]).toEqual([contents]);
  } finally {
    engine.close();
    await discord.stop();
    await rm(folder, { recursive: true });
  }
});
