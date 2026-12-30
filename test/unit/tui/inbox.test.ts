import { describe, expect, test } from "bun:test";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { channel, message, user } from "../../fakes/build.ts";
import type { FakeEngine } from "../../fakes/engine.ts";
import { DIRECT, FRIEND, GENERAL, GUILD, MESSAGE_IDS, QUIET } from "../../fakes/world.ts";

const friend = user(FRIEND);

/** One of everything: a conversation, a mention, a channel, a thread. */
async function withNews(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online({
    ...options,
    engine: (engine: FakeEngine) => {
      const thread = { kind: "publicThread", guildId: GUILD.id, parentId: GENERAL } as const;
      engine.addChannel(channel("400", { ...thread, name: "vim keys", joined: true }));
      engine.addServer("500", "Book Club");
      engine.addChannel(channel("501", { name: "reading", guildId: "500" }));
      options.engine?.(engine);
    },
  });
  const { engine } = tcord;
  engine.receive(DIRECT, "2000", "are you around?");
  engine.receive(QUIET, "2001", "can you check? it is ||the butler||", true);
  engine.receive("501", "2002", "chapter two");
  engine.receive("400", "2003", "use hjkl");
  await tcord.until("the news", () => tcord.app.session.view.unread.length >= 4);
  return tcord;
}

const openChannel = (tcord: TestApp) => tcord.app.session.view.channel?.id;

describe("the inbox", () => {
  test("shows what waits in three tabs", async () => {
    await using tcord = await withNews();
    tcord.press("alt+i");
    await tcord.shows("━ Inbox ━", "[ Mentions 2 ]", "Unread 2", "Threads 1");
    await tcord.shows("A Friend", "1 new message", "#quiet · Workshop", "can you check?");
    // Conversations come first, and secrets stay secret.
    expect(tcord.text.indexOf("1 new message")).toBeLessThan(tcord.text.indexOf("can you check?"));
    expect(tcord.text).not.toContain("butler");
    tcord.press("tab");
    expect(tcord.text).toContain("[ Unread 2 ]");
    expect(tcord.row("#reading")).toContain("Book Club");
    // Discord lists mentions for a week only; the channel stays until it is read.
    expect(tcord.row("#quiet")).toContain("@1");
    expect(tcord.text).not.toContain("vim keys");
    tcord.press("l");
    expect(tcord.row("vim keys")).toContain("●");
    tcord.press("tab", "shift+tab", "escape");
    expect(tcord.text).not.toContain("Inbox");
  });

  test("opens a mention at its message, however far up it is", async () => {
    const old = MESSAGE_IDS.map((id) => message(id, "600", friend, `old ${id}`));
    old[2] = { ...old[2]!, content: "you, back then", mentionsMe: true };
    await using tcord = await withNews({
      engine: (engine) =>
        engine.addChannel(channel("600", { name: "log", guildId: GUILD.id }), old),
    });
    tcord.press("f4");
    await tcord.shows("you, back then");
    tcord.press("G", "enter");
    expect(openChannel(tcord)).toBe("600");
    // The first page has 50 of the 60 messages, and this one is before them.
    await tcord.shows("▌@ you, back then");
  });

  test("answers a mention", async () => {
    await using tcord = await withNews();
    tcord.press("alt+i");
    await tcord.shows("can you check?");
    tcord.press("j", "r");
    await tcord.shows("╭ Reply to A Friend: can you check? it is");
    expect(openChannel(tcord)).toBe(QUIET);
    tcord.type("done");
    tcord.press("enter");
    await tcord.shows("╭ A Friend: can you check?");
  });

  test("marks entries as read one by one or all at once", async () => {
    await using tcord = await withNews();
    tcord.press("alt+i");
    await tcord.shows("can you check?");
    tcord.press("m");
    await tcord.hides("1 new message");
    expect(tcord.text).toContain("[ Mentions 1 ]");
    tcord.press("M");
    await tcord.shows("[ Mentions ]");
    // It stays in the list, without the mark.
    expect(tcord.row("#quiet")).not.toContain("@");
    expect(tcord.engine.calls).toContain(`markRead ${DIRECT}`);
    expect(tcord.engine.calls).toContain(`markRead ${QUIET}`);
    tcord.press("tab", "m");
    await tcord.shows("All channels are read.");
    tcord.press("m", "enter");
    expect(tcord.text).toContain("[ Unread ]");
  });

  test("asks before it marks many channels", async () => {
    await using tcord = await withNews({
      engine: (engine) => {
        for (let id = 700; id < 706; id++) {
          const fields = { name: `c${id}`, guildId: GUILD.id, unread: true, lastMessageId: "9" };
          engine.addChannel(channel(String(id), fields));
        }
      },
    });
    tcord.app.session.open(GENERAL);
    tcord.press("M");
    expect(tcord.text).toContain("Mark 8 channels as read?");
    expect(tcord.engine.calls).not.toContain("markRead 700");
    tcord.press("enter");
    // Another server is not concerned.
    await tcord.until("the rest", () => tcord.app.session.view.unread.length === 2);
    tcord.press("M");
    expect(tcord.text).toContain("Everything here is read.");
  });

  test("a failure can be tried again, and nothing at all is said in words", async () => {
    await using tcord = await TestApp.online();
    tcord.engine.failNextLoad();
    tcord.press("alt+i");
    await tcord.shows("Could not load messages: Can't reach Discord");
    tcord.press("R");
    await tcord.shows("Nobody mentioned you in the last 7 days.");
  });

  test.each([40, 60, 140])("fits into %p columns", async (width) => {
    await using tcord = await withNews({ width });
    tcord.press("alt+i");
    await tcord.shows("can you check?");
    for (let tab = 0; tab < 3; tab++) tcord.press("tab");
  });
});

test("a message can be marked as unread, and seeing it does not undo that", async () => {
  await using tcord = await TestApp.online();
  tcord.app.session.open(GENERAL);
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  tcord.press("k", "k", "u");
  await tcord.shows("── 3 new");
  expect(tcord.engine.calls).toContain(`markUnread ${GENERAL} ${MESSAGE_IDS.at(-3)}`);
  await Bun.sleep(1100);
  void tcord.text;
  expect(tcord.app.session.view.channel?.unread).toBe(true);
  // Coming back later is what it was for.
  tcord.app.session.open(QUIET);
  tcord.press("alt+a");
  await tcord.shows("── 3 new");
  await tcord.until("that it is read", () => {
    void tcord.text;
    return tcord.app.session.view.channel?.unread === false;
  });
});

test("the answered message is found further up, or it is said that it is gone", async () => {
  const old = MESSAGE_IDS.map((id) => message(id, "600", friend, `old ${id}`));
  const reply = (id: string, to: string) =>
    message(id, "600", friend, `answer ${id}`, {
      kind: 19,
      referenced: message(to, "600", friend, "quoted"),
    });
  await using tcord = await TestApp.online({
    engine: (engine) =>
      engine.addChannel(channel("600", { name: "log", guildId: GUILD.id }), [
        ...old,
        reply("3000", MESSAGE_IDS[3]!),
        reply("3001", "999"),
      ]),
  });
  tcord.app.session.open("600");
  await tcord.shows("answer 3001");
  tcord.press("k", "s");
  await tcord.shows(`▌  old ${MESSAGE_IDS[3]}`);
  tcord.press("G");
  await tcord.shows("answer 3001");
  tcord.press("s");
  await tcord.shows("That message is no longer there.");
});
