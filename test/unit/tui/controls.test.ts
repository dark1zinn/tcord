import { expect, test } from "bun:test";
import type { ChatMessage } from "../../../src/engine/generated/ChatMessage.ts";
import { TestApp } from "../../fakes/app.ts";
import { button, channel, message, select, user } from "../../fakes/build.ts";
import { FRIEND, GUILD } from "../../fakes/world.ts";

const ROOM = "600";

async function withMessage(fields: Partial<ChatMessage>): Promise<TestApp> {
  const tcord = await TestApp.online({
    engine: (engine) => {
      engine.addChannel(channel(ROOM, { name: "room", guildId: GUILD.id }), [
        message("601", ROOM, user(FRIEND), "look", fields),
      ]);
    },
  });
  tcord.app.session.open(ROOM);
  await tcord.shows("look");
  return tcord;
}

const said = (tcord: TestApp, start: string) =>
  tcord.engine.calls.filter((call) => call.startsWith(start));

const poll = (multiple: boolean, voted: number[] = []): NonNullable<ChatMessage["poll"]> => ({
  question: "Best bug?",
  answers: ["Ant", "Bee", "Moth"].map((text, index) => ({
    id: index + 1,
    text,
    emoji: null,
    votes: 1,
    voted: voted.includes(index + 1),
  })),
  ends: null,
  multiple,
  counted: true,
});

test("one answer takes one key, another replaces it, and the same one takes it back", async () => {
  await using tcord = await withMessage({ poll: poll(false) });
  tcord.press("x");
  await tcord.shows("○ Ant", "Enter vote");
  tcord.press("j", "enter");
  await tcord.shows("● Bee");
  tcord.press("x", "j", "enter");
  await tcord.shows("● Moth", "○ Bee");
  tcord.press("x", "enter");
  await tcord.shows("○ Moth");
  expect(said(tcord, "vote")).toEqual(["vote 601 2", "vote 601 3", "vote 601 "]);
});

test("several answers are chosen before the vote", async () => {
  await using tcord = await withMessage({ poll: poll(true, [1]) });
  tcord.press("x", "space", "j", "space", "j", "space");
  expect(said(tcord, "vote")).toEqual([]);
  tcord.press("enter");
  await tcord.shows("○ Ant", "● Bee", "● Moth");
  expect(said(tcord, "vote")).toEqual(["vote 601 2 3"]);
});

test("a click on an answer asks first, and Esc votes for nothing", async () => {
  await using tcord = await withMessage({ poll: poll(false) });
  tcord.click("Bee");
  await tcord.shows("Enter vote");
  tcord.press("escape");
  await tcord.hides("Enter vote");
  tcord.click("Bee");
  await tcord.shows("Enter vote");
  tcord.press("enter");
  await tcord.shows("● Bee");
  expect(said(tcord, "vote")).toEqual(["vote 601 2"]);
});

test("a poll that is over takes no votes", async () => {
  await using tcord = await withMessage({ poll: { ...poll(false), ends: 1000 } });
  tcord.press("x");
  await tcord.shows("It has no poll, buttons or menus.");
  tcord.click("Bee");
  expect(tcord.text).not.toContain("Enter vote");
});

test("buttons work with a click and from the keyboard", async () => {
  const components = [
    { type: "row" as const, components: [button("Go"), button("Off", { disabled: true })] },
  ];
  await using tcord = await withMessage({ components });
  tcord.click("[ Go ]");
  await tcord.shows("done: go");
  tcord.click("[ Off ]");
  tcord.press("x");
  await tcord.shows("Buttons and menus", "The app turned it off.");
  tcord.press("enter");
  await tcord.until("both", () => said(tcord, "interact").length === 2);
  expect(said(tcord, "interact")).toEqual(["interact 601 go", "interact 601 go"]);
});

test("a menu offers its options and keeps to its limits", async () => {
  const options = ["Red", "Green", "Blue"].map((label) => ({
    label,
    value: label.toLowerCase(),
    description: null,
    emoji: null,
    chosen: false,
  }));
  await using tcord = await withMessage({
    components: [select("Colours", { options, min: 2, max: 2 })],
  });
  tcord.press("x");
  await tcord.shows("○ Red");
  tcord.press("space", "enter");
  await tcord.shows("Choose at least 2.");
  tcord.press("j", "space", "j", "space");
  await tcord.shows("Choose at most 2.");
  tcord.press("enter");
  await tcord.shows("done: colours");
  expect(said(tcord, "interact")).toEqual(["interact 601 colours red green"]);
});

test("a menu of people finds them by name", async () => {
  await using tcord = await withMessage({
    components: [select("Who", { kind: "users" })],
  });
  tcord.press("x");
  await tcord.shows("type a name");
  tcord.type("bea");
  await tcord.shows("Beatriz");
  tcord.press("enter");
  await tcord.shows("done: who");
  expect(said(tcord, "interact")).toEqual(["interact 601 who 3"]);
});

test("the user hears why an app did nothing", async () => {
  await using tcord = await withMessage({ components: [button("Go")] });
  tcord.engine.appSays = "needsForm";
  tcord.click("[ Go ]");
  await tcord.shows("The app asks for a form.");
  tcord.engine.appSays = "appFailed";
  tcord.click("[ Go ]");
  await tcord.shows("The app did not respond.");
});
