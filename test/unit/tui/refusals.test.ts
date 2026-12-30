/** Places where one cannot write now, and what the text box says about it. */
import { expect, test } from "bun:test";
import type { ChannelItem } from "../../../src/engine/generated/ChannelItem.ts";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { channel, message, user } from "../../fakes/build.ts";
import { FRIEND, GUILD } from "../../fakes/world.ts";

const ROOM = "600";

async function inRoom(
  fields: Partial<ChannelItem>,
  options: TestAppOptions = {},
): Promise<TestApp> {
  const tcord = await TestApp.online({
    ...options,
    engine: (engine) => {
      const place = channel(ROOM, { name: "room", guildId: GUILD.id, ...fields });
      engine.addChannel(place, [message("1", ROOM, user(FRIEND), "first")]);
    },
  });
  tcord.app.session.open(ROOM);
  await tcord.shows("first");
  return tcord;
}

test("a timeout says when it ends, and then writing works again", async () => {
  const refused = { writable: false, refusal: "timedOut" } as const;
  await using tcord = await inRoom({ ...refused, refusedUntil: Date.now() + 300 });
  expect(tcord.text).toMatch(/Timed out until .*\d\d:\d\d\. You can still read\./);
  tcord.engine.change(ROOM, { writable: true, refusal: null, refusedUntil: null });
  await tcord.shows("Message #room");
  tcord.engine.change(ROOM, { ...refused, refusedUntil: Date.now() + 3 * 24 * 60 * 60_000 });
  await tcord.shows("You can still read.");
});

test("a locked thread and missing permissions", async () => {
  await using tcord = await inRoom({ writable: false, refusal: "locked" });
  expect(tcord.text).toContain("This thread is locked.");
  tcord.engine.change(ROOM, { refusal: "permission" });
  await tcord.shows("You don't have permission to write here.");
});

test("slow mode counts down, and keeps the text until it is over", async () => {
  await using tcord = await inRoom({ slowmode: 90 });
  expect(tcord.text).toContain("slow mode 1:30");
  tcord.engine.change(ROOM, { nextMessageAt: Date.now() + 65_000 });
  await tcord.shows("slow mode, again in 1:05");
  tcord.press("i");
  tcord.type("hello");
  tcord.press("enter");
  expect(tcord.text).toContain("Slow mode: you can write again in 1:05.");
  expect(tcord.text).toContain("┃ hello");
  tcord.engine.change(ROOM, { nextMessageAt: Date.now() + 200 });
  await tcord.shows("again in 0:01");
  await tcord.shows("slow mode 1:30");
  tcord.press("enter");
  await tcord.until("the message", () => {
    const last = tcord.app.session.main.history.messages.at(-1);
    return last?.content === "hello" && last.state === "sent";
  });
});

test("a message written offline says that it waits, and quitting asks if it would be lost", async () => {
  await using tcord = await inRoom({}, { settings: (own) => (own.general.save_drafts = false) });
  tcord.engine.offline = true;
  tcord.press("i");
  tcord.type("precious");
  tcord.press("enter");
  await tcord.shows("Waiting for the connection. It is sent by itself until");
  tcord.press("ctrl+q");
  expect(tcord.quit).toBe(false);
  expect(tcord.text).toContain("A message was not sent");
  tcord.press("escape");
  await tcord.app.change("general.resend", "manual");
  await tcord.shows("Not sent.");
  tcord.press("ctrl+q", "ctrl+q");
  expect(tcord.quit).toBe(true);
});
