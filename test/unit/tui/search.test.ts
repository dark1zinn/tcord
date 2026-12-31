import { expect, test } from "bun:test";
import { idAt } from "../../../src/session/query.ts";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { channel, message, user } from "../../fakes/build.ts";
import { DIRECT, FRIEND, GENERAL, GUILD, ME, MESSAGE_IDS, QUIET } from "../../fakes/world.ts";

async function inGeneral(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online({ width: 100, ...options });
  tcord.app.session.open(GENERAL);
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  return tcord;
}

const last = (tcord: TestApp) => tcord.engine.searches.at(-1);

test("results are found, opened in their channel, and still there afterwards", async () => {
  await using tcord = await inGeneral();
  tcord.press("/");
  await tcord.shows("━ Search ━", "in Workshop");
  tcord.type("message 100");
  tcord.press("enter");
  await tcord.shows("10 results", "newest first", "  #general", "message 1009");
  tcord.press("j", "enter");
  await tcord.shows("━ #general");
  await tcord.shows("▌  message 1008");
  tcord.press("/");
  await tcord.shows("10 results");
  expect(tcord.text).toContain("message 100");
  expect(tcord.engine.searches).toHaveLength(1);
  tcord.press("escape");
  // Another server, another search.
  tcord.app.session.open(DIRECT);
  tcord.press("/");
  await tcord.shows("in A Friend");
  expect(tcord.text).not.toContain("results");
});

test("more results are fetched near the end of the list", async () => {
  await using tcord = await inGeneral();
  tcord.press("ctrl+f");
  tcord.type("message");
  tcord.press("enter");
  await tcord.shows("60 results");
  tcord.press("G");
  await tcord.until("the second page", () => tcord.engine.found().messages.length > 25);
  tcord.press("G");
  await tcord.until("all", () => tcord.engine.found().messages.length === 60);
  tcord.press("G");
  await tcord.shows("message 1000");
});

test("filters become ids, also for people only Discord knows", async () => {
  await using tcord = await inGeneral();
  tcord.press("/");
  tcord.type("old from:bia mentions:me in:#quiet has:forward after:2026-01-01 on:2026-02-03");
  tcord.press("enter");
  await tcord.shows("Nothing was found.");
  expect(last(tcord)).toMatchObject({
    guildId: GUILD.id,
    content: "old",
    authorIds: ["3"],
    mentionIds: [ME.id],
    channelIds: [QUIET],
    has: ["snapshot"],
    minId: idAt(new Date(2026, 1, 3).getTime()),
    maxId: idAt(new Date(2026, 1, 4).getTime()),
  });
});

test.each([
  ["from:nobody", "Nobody called nobody was found."],
  ["in:nowhere", "There is no channel nowhere here."],
  ["has:magic", "has: takes one of link, file"],
  ["before:christmas", "christmas is not a day such as 2026-12-24."],
])("%s says what is wrong instead of finding nothing", async (text, answer) => {
  await using tcord = await inGeneral();
  tcord.press("/");
  tcord.type(text);
  tcord.press("enter");
  await tcord.shows(answer);
  expect(tcord.engine.searches).toEqual([]);
});

test("Tab completes filters, and a click does too", async () => {
  await using tcord = await inGeneral();
  tcord.press("/");
  tcord.type("from:a");
  await tcord.shows("  A Friend");
  tcord.press("tab");
  expect(tcord.text).toContain('from:"A Friend"');
  tcord.type("has:");
  tcord.click(" image ");
  tcord.press("enter");
  await tcord.until("the search", () => tcord.engine.searches.length === 1);
  expect(last(tcord)).toMatchObject({ authorIds: [FRIEND.id], has: ["image"], content: "" });
});

test("an index that is not ready is waited for", async () => {
  await using tcord = await inGeneral({ engine: (engine) => (engine.notIndexed = 1) });
  tcord.press("/");
  tcord.type("message 1009");
  tcord.press("enter");
  await tcord.shows("Discord has not prepared the search here yet.");
  await tcord.shows("1 result");
  // Closing stops asking.
  tcord.engine.notIndexed = 100;
  tcord.press("tab");
  tcord.type("9");
  tcord.press("enter");
  await tcord.shows("Discord has not prepared the search here yet.");
  tcord.press("escape");
  const asked = tcord.engine.searches.length;
  await Bun.sleep(2300);
  expect(tcord.engine.searches).toHaveLength(asked);
}, 10_000);

test("a conversation is searched alone, in the order asked for", async () => {
  await using tcord = await inGeneral({
    engine: (engine) =>
      engine.addChannel(channel("700", { kind: "dm", title: "Ana" }), [
        message("1", "700", user(FRIEND), "tea first"),
        message("2", "700", user(FRIEND), "tea second"),
      ]),
  });
  tcord.app.session.open("700");
  tcord.press("/");
  tcord.type("tea");
  tcord.press("enter");
  await tcord.shows("2 results", "newest first");
  expect(last(tcord)).toMatchObject({ guildId: null, channelId: "700" });
  tcord.press("O");
  await tcord.shows("oldest first");
  await tcord.until("the order", () => last(tcord)?.order === "oldest");
  await tcord.shows("tea first");
  expect(tcord.find("tea first").y).toBeLessThan(tcord.find("tea second").y);
});

test("with a copy of messages, results are there at once and without a connection", async () => {
  await using tcord = await inGeneral({
    settings: (settings) => (settings.general.keep_messages = true),
  });
  expect(tcord.engine.keepsMessages).toBe(true);
  tcord.engine.offline = true;
  tcord.press("/");
  tcord.type("message 105");
  tcord.press("enter");
  await tcord.shows("From the copy on this computer: 10 messages", "Can't reach Discord");
  tcord.press("enter");
  await tcord.shows("▌  message 105");
  await tcord.app.change("general.keep_messages", false);
  expect(tcord.engine.keepsMessages).toBe(false);
});
