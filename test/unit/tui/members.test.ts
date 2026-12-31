import { expect, test } from "bun:test";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { DIRECT, FRIEND, GENERAL } from "../../fakes/world.ts";

async function inGeneral(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online({ width: 140, ...options });
  tcord.app.session.open(GENERAL);
  await tcord.shows("message 1059");
  return tcord;
}

const asked = (tcord: TestApp) =>
  tcord.engine.calls.filter((call) => call.startsWith("watchMembers"));

test("the list shows groups, and loads what one scrolls to", async () => {
  await using tcord = await inGeneral();
  tcord.press("alt+m");
  await tcord.shows("Members", "online · 2", "● A Friend", "offline · 252", "○ Beatriz");
  expect(asked(tcord)).toHaveLength(1);
  tcord.press("G");
  await tcord.shows("○ member249");
  // Not every part on the way.
  expect(asked(tcord)).toHaveLength(2);
  tcord.press("alt+m");
  await tcord.hides("member249");
  expect(asked(tcord).at(-1)).toBe("watchMembers null 0 0");
});

test("Enter shows who somebody is, m mentions and w writes to them", async () => {
  await using tcord = await inGeneral();
  tcord.press("f8");
  await tcord.shows("● A Friend");
  tcord.press("j", "enter");
  await tcord.shows("@friend");
  tcord.press("escape", "m");
  await tcord.shows("@A Friend ");
  tcord.type("hi");
  tcord.press("enter");
  await tcord.until("the message", () =>
    tcord.app.session.view.history.messages.some(({ content }) => content === `<@${FRIEND.id}> hi`),
  );
  tcord.press("alt+m", "w");
  await tcord.until("the conversation", () => tcord.app.session.view.channel?.id === DIRECT);
});

test("the filter also finds who is not on screen", async () => {
  await using tcord = await inGeneral();
  tcord.press("alt+m");
  await tcord.shows("● A Friend");
  tcord.press("/");
  tcord.type("bea");
  await tcord.shows("○ Beatriz");
  await tcord.hides("A Friend");
  tcord.press("enter");
  await tcord.shows("@bia");
  tcord.press("escape", "escape");
  await tcord.shows("● A Friend", "offline · 252");
});

test("the mark stays on somebody who moves", async () => {
  await using tcord = await inGeneral({ width: 90 });
  tcord.press("alt+m");
  await tcord.shows("● A Friend");
  tcord.press("j", "j");
  await tcord.until("the mark", () => tcord.row("Beatriz").includes("▌"));
  tcord.engine.setPresence("3", { status: "idle", activities: [] });
  await tcord.shows("◐ Beatriz");
  expect(tcord.row("Beatriz")).toContain("▌");
});
