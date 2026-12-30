import { expect, test } from "bun:test";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { channel, message, user } from "../../fakes/build.ts";
import { FRIEND, GUILD } from "../../fakes/world.ts";

const ROOM = "600";
const friend = user(FRIEND);

/** A channel with 400 messages; the second and the last but one are pinned. */
async function inRoom(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online({
    width: 140,
    ...options,
    engine: (engine) => {
      const messages = Array.from({ length: 400 }, (_, index) =>
        message(String(index + 1), ROOM, friend, `number ${index + 1}.`, {
          pinned: index === 1 || index === 398,
        }),
      );
      engine.addChannel(channel(ROOM, { name: "room", guildId: GUILD.id }), messages);
      options.engine?.(engine);
    },
  });
  tcord.app.session.open(ROOM);
  await tcord.shows("number 400.");
  return tcord;
}

const loads = (tcord: TestApp) =>
  tcord.engine.calls.filter((call) => call.startsWith("loadHistory")).length;

test("a pin far up is one step away, and G comes back", async () => {
  await using tcord = await inRoom();
  tcord.press("p");
  await tcord.shows("Pinned messages", "number 2.", "number 399.");
  const before = loads(tcord);
  tcord.press("j", "enter");
  await tcord.shows("number 3.", "newer messages");
  // One page around it, not every page on the way.
  expect(loads(tcord) - before).toBeLessThanOrEqual(2);
  // What arrives now does not stand below old messages.
  tcord.engine.receive(ROOM, "900", "just now");
  await tcord.until("the news", () => tcord.app.session.main.channel?.lastMessageId === "900");
  expect(tcord.text).not.toContain("just now");
  tcord.press("G");
  await tcord.shows("just now", "number 400.");
  expect(tcord.text).not.toContain("newer messages");
});

test("scrolling down from the past arrives at the newest message without a gap", async () => {
  await using tcord = await inRoom();
  tcord.app.session.open(ROOM);
  await tcord.app.session.main.load({ around: "300" });
  await tcord.shows("number 310.");
  tcord.press("k");
  for (let step = 0; step < 60 && !tcord.text.includes("number 400."); step++) {
    tcord.press("pagedown");
    await Bun.sleep(5);
  }
  await tcord.shows("number 400.");
  const ids = tcord.app.session.main.history.messages.map(({ id }) => Number(id));
  expect(ids.every((id, index) => index === 0 || id === ids[index - 1]! + 1)).toBe(true);
});

test("writing leaves the past", async () => {
  await using tcord = await inRoom();
  await tcord.app.session.main.load({ around: "20" });
  await tcord.shows("number 30.");
  tcord.press("i");
  tcord.type("hello");
  tcord.press("enter");
  await tcord.shows("number 400.", "hello");
});

test("pinning asks first, and the list follows", async () => {
  await using tcord = await inRoom();
  tcord.press("P");
  await tcord.shows("Pin this message?", "A Friend: number 400.");
  tcord.press("enter");
  await tcord.until("the pin", () => tcord.app.session.main.history.messages.at(-1)!.pinned);
  tcord.press("p");
  await tcord.shows("Pinned messages", " 3 ");
  tcord.press("P");
  await tcord.shows("Unpin this message?");
  tcord.press("enter");
  await tcord.until("two pins", () => tcord.app.session.view.pins(ROOM).items.length === 2);
  tcord.press("escape");
  expect(tcord.text).not.toContain("Pinned messages");
});

test("without permission nothing is pinned, and an empty list says so", async () => {
  await using tcord = await inRoom({
    engine: (engine) =>
      engine.addChannel(channel("601", { name: "closed", guildId: GUILD.id, pinnable: false }), [
        message("1", "601", friend, "first"),
      ]),
  });
  tcord.app.session.open("601");
  await tcord.shows("first");
  tcord.press("p");
  await tcord.shows("Nothing is pinned here.");
  tcord.press("escape", "P");
  expect(tcord.text).toContain("You don't have permission to do that.");
});

test.each([50, 100, 140])("at %p columns the panel can be reached and left", async (width) => {
  await using tcord = await inRoom({ width });
  tcord.press("p");
  await tcord.shows("Pinned messages", "number 399.");
  tcord.press("h");
  await tcord.shows("#room");
  tcord.press("i", "f6");
  expect(tcord.row("Pinned messages")).toContain("━ Pinned messages");
  tcord.press("p");
  expect(tcord.text).not.toContain("Pinned messages");
  await tcord.shows("#room");
});
