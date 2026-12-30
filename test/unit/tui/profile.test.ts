import { expect, test } from "bun:test";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { activity } from "../../fakes/build.ts";
import { BIO, DIRECT, FRIEND, GENERAL } from "../../fakes/world.ts";

async function inGeneral(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online(options);
  tcord.app.session.open(GENERAL);
  await tcord.shows("message 1059");
  return tcord;
}

test("v shows who wrote a message, with what Discord tells", async () => {
  await using tcord = await inGeneral();
  tcord.engine.setPresence(FRIEND.id, { status: "idle", activities: [] });
  tcord.press("v");
  await tcord.shows("@friend", "◐ idle", "In this server since 2024-03-12");
  await tcord.shows("Rust, terminals and coffee.", "In common: Workshop");
  expect(tcord.engine.calls).toContain("loadProfile 2 100");
  // Their status changes while the card is open.
  tcord.engine.setPresence(FRIEND.id, {
    status: "online",
    activities: [activity({})],
  });
  await tcord.shows("● online", "Playing Chess");
  tcord.press("escape");
  await tcord.hides("Playing Chess");
});

test("a name leads to the card, and the card to the conversation", async () => {
  await using tcord = await inGeneral();
  tcord.press("g", "g");
  await tcord.shows("A Friend");
  tcord.click("A Friend");
  await tcord.shows("@friend");
  tcord.press("m");
  await tcord.until("the conversation", () => tcord.app.session.view.channel?.id === DIRECT);
  expect(tcord.text).not.toContain("@friend");
});

test("without an answer the card keeps what is known and says why", async () => {
  await using tcord = await inGeneral();
  tcord.engine.offline = true;
  tcord.press("v");
  await tcord.shows("@friend", "Can't reach Discord");
  expect(tcord.text).not.toContain(BIO.slice(0, 5));
});
