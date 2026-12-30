import { expect, test } from "bun:test";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { channel, message, user } from "../../fakes/build.ts";
import { FRIEND, GUILD, QUIET } from "../../fakes/world.ts";

const ROOM = "600";
const THREAD = "700";
const friend = user(FRIEND);

/** A channel whose last message has a thread with two messages. */
async function inRoom(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online({
    width: 150,
    ...options,
    engine: (engine) => {
      const guildId = GUILD.id;
      const kind = "publicThread" as const;
      const thread = channel(THREAD, { kind, name: "release-notes", guildId, parentId: ROOM });
      engine.addChannel(thread, [
        message("701", THREAD, friend, "in the thread"),
        message("702", THREAD, friend, "also there"),
      ]);
      engine.addChannel(channel(ROOM, { name: "room", guildId }), [
        message("601", ROOM, friend, "first"),
        message("602", ROOM, friend, "released", { thread }),
      ]);
      options.engine?.(engine);
    },
  });
  tcord.app.session.open(ROOM);
  await tcord.shows("released");
  return tcord;
}

test("a thread opens beside its channel, and both can be written in", async () => {
  await using tcord = await inRoom();
  const { session } = tcord.app;
  tcord.press("t");
  await tcord.shows("↳ release-notes", "in the thread", "released", "Message release-notes");
  expect(session.main.channel?.id).toBe(ROOM);
  tcord.press("i");
  tcord.type("to the thread");
  // The text box of the channel stays empty.
  await tcord.shows("Message #room", "to the thread");
  tcord.press("enter");
  await tcord.until("the message", () =>
    session.side.history.messages.some(
      ({ content, state }) => content === "to the thread" && state === "sent",
    ),
  );
  tcord.press("escape", "alt+3", "i");
  tcord.type("to the channel");
  tcord.press("enter");
  await tcord.until("the other one", () =>
    session.main.history.messages.some(({ content }) => content === "to the channel"),
  );
  expect(session.side.history.messages.map(({ content }) => content)).not.toContain(
    "to the channel",
  );
});

test("keys act on the messages of the thread while it has the keyboard", async () => {
  await using tcord = await inRoom();
  tcord.press("t");
  await tcord.shows("also there");
  tcord.press("k", "y");
  expect(tcord.copied).toEqual(["in the thread"]);
  tcord.press("r");
  await tcord.shows("Reply to A Friend: in the thread");
  expect(tcord.app.session.drafts.draft(ROOM).reply).toBeNull();
  // One step at a time: out of the box, the reply, the thread.
  tcord.press("escape");
  await tcord.hides("Reply to A Friend");
  tcord.press("escape", "escape");
  await tcord.hides("in the thread");
  expect(tcord.app.session.side.channel).toBeNull();
});

test("Alt+T goes there and closes it, and Alt+Z shows it in place of the channel", async () => {
  await using tcord = await inRoom();
  tcord.press("alt+t");
  await tcord.shows("in the thread");
  tcord.press("alt+t");
  await tcord.hides("in the thread");
  tcord.press("k", "alt+t");
  await tcord.shows("The marked message has no thread.");
  tcord.press("j", "alt+t");
  await tcord.shows("in the thread");
  tcord.press("alt+z");
  await tcord.until("the thread", () => tcord.app.session.main.channel?.id === THREAD);
  await tcord.hides("released");
  expect(tcord.app.session.side.channel).toBeNull();
});

test("a thread leaves with its channel, and with its last access", async () => {
  await using tcord = await inRoom();
  tcord.press("t");
  await tcord.shows("in the thread");
  tcord.app.session.open(QUIET);
  await tcord.hides("in the thread");
  expect(tcord.app.session.side.channel).toBeNull();
  tcord.app.session.open(ROOM);
  await tcord.shows("released");
  tcord.press("t");
  await tcord.shows("in the thread");
  tcord.engine.change(THREAD, { accessible: false });
  await tcord.hides("in the thread");
  await tcord.shows("released");
});

test("news in a thread on screen are read, and the channel's are not lost", async () => {
  await using tcord = await inRoom();
  tcord.press("t");
  await tcord.shows("also there");
  tcord.engine.receive(THREAD, "710", "news in the thread", true);
  tcord.engine.receive(ROOM, "610", "news in the channel");
  await tcord.shows("news in the thread", "news in the channel");
  await tcord.until("both read", () => {
    const { main, side } = tcord.app.session;
    return main.channel?.unread === false && side.channel?.unread === false;
  });
  expect(tcord.engine.calls).toEqual(
    expect.arrayContaining([`markRead ${ROOM}`, `markRead ${THREAD}`]),
  );
});

test("without room for both, the thread covers the channel until Esc", async () => {
  await using tcord = await inRoom({ width: 70 });
  tcord.press("t");
  await tcord.shows("in the thread");
  expect(tcord.text).not.toContain("released");
  tcord.press("escape");
  await tcord.shows("released");
});

test("after a new session both are loaded again", async () => {
  await using tcord = await inRoom();
  tcord.press("t");
  await tcord.shows("also there");
  tcord.engine.calls.length = 0;
  tcord.engine.startOver();
  await tcord.until("both", () =>
    [ROOM, THREAD].every((id) =>
      tcord.engine.calls.some((call) => call.startsWith(`loadHistory ${id}`)),
    ),
  );
  await tcord.shows("also there", "released");
});
