import { describe, expect, test } from "bun:test";
import { loadSettings } from "../../../src/core/config/settings.ts";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { channel, message, user } from "../../fakes/build.ts";
import { FRIEND, GUILD } from "../../fakes/world.ts";

const friend = user(FRIEND);
const ROOM = "600";
const ADDRESS = "https://example.org/there";

/** In a channel with one message of everything a click can reach. */
async function inRoom(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online({
    width: 110,
    ...options,
    engine: (engine) => {
      const first = message("1", ROOM, friend, "one");
      engine.addChannel(channel(ROOM, { name: "room", guildId: GUILD.id }), [
        first,
        ...Array.from({ length: 40 }, (_, index) =>
          message(String(index + 2), ROOM, friend, `filler ${index}`),
        ),
        message("50", ROOM, friend, "an answer", { kind: 19, referenced: first }),
        message("51", ROOM, friend, `look [here](${ADDRESS}) and ||secret||`),
        message("52", ROOM, friend, "last"),
      ]);
    },
  });
  tcord.app.session.open(ROOM);
  await tcord.shows("last");
  return tcord;
}

describe("messages", () => {
  test("the message under the mouse offers what can be done with it", async () => {
    await using tcord = await inRoom();
    expect(tcord.text).not.toContain("+ react");
    tcord.hover("an answer");
    const row = tcord.row("+ react");
    // On its first line, whichever is under the mouse.
    expect(row).toContain("A Friend");
    expect(row).toContain("reply");
    expect(row).toContain("more");
    // Somebody else's message cannot be edited.
    expect(row).not.toContain("edit");
    tcord.click("reply");
    await tcord.shows("Reply to");
    expect(tcord.row("Reply to")).toContain("an answer");
    // Whoever types does not look at the mouse.
    tcord.press("x");
    expect(tcord.text).not.toContain("+ react");
  });

  test("the emoji used last are one click away, and so are the reactions there", async () => {
    await using tcord = await inRoom();
    tcord.press("+");
    await tcord.shows("grinning");
    tcord.type("tada");
    tcord.press("enter");
    await tcord.shows("[🎉 1*]");
    tcord.hover("an answer");
    tcord.click("🎉  + react");
    await tcord.until("both", () => tcord.text.split("[🎉 1*]").length === 3);
    tcord.click("[🎉 1*]");
    await tcord.until("one", () => tcord.text.split("[🎉 1*]").length === 2);
  });

  test("links show where they lead before they are opened", async () => {
    await using tcord = await inRoom();
    tcord.hover("here");
    expect(tcord.text.split("\n").at(-1)).toContain(ADDRESS);
    expect(tcord.opened).toEqual([]);
    tcord.click("here");
    expect(tcord.opened).toEqual([ADDRESS]);
  });

  test("spoilers open and answered messages are found by a click", async () => {
    await using tcord = await inRoom();
    expect(tcord.text).not.toContain("secret");
    const blocks = tcord.app.glyphs.hidden.repeat("secret".length);
    tcord.click(blocks);
    expect(tcord.text).toContain("secret");
    tcord.click(": one");
    await tcord.shows("the beginning of #room");
  });

  test("the right button opens the menu where the mouse is", async () => {
    await using tcord = await inRoom();
    const at = tcord.find("an answer");
    tcord.click("an answer", true);
    expect(tcord.text).toContain("Message from");
    expect(tcord.find("Copy the text").x).toBeGreaterThanOrEqual(at.x);
    // What lies under a menu is out of reach, and a click beside it closes it.
    tcord.click("# room");
    expect(tcord.text).not.toContain("Message from");
  });
});

describe("lists", () => {
  test("channels and servers have a menu of their own", async () => {
    await using tcord = await inRoom({ width: 140 });
    tcord.click("# general", true);
    expect(tcord.text).toContain("Mark as read");
    tcord.click("Copy the link to the channel");
    expect(tcord.copied.at(-1)).toStartWith(`https://discord.com/channels/${GUILD.id}/`);
    // The first is the title of its channels.
    tcord.click(`   ${GUILD.name}    │`, true);
    tcord.click("Mute…");
    expect(tcord.text).toContain("Until I turn it back on");
  });

  test("the line beside the channels moves, within its limits", async () => {
    await using tcord = await inRoom();
    const wall = "│";
    const before = tcord.find(wall).x;
    tcord.drag(wall, 5);
    expect(tcord.find(wall).x).toBe(before + 5);
    tcord.drag(wall, 200);
    expect(tcord.find(wall).x).toBe(48);
    await tcord.until("the settings", () => tcord.app.settings.layout.channel_list_width === 48);
    await tcord.app.close();
    const { settings } = await loadSettings(tcord.paths.settings);
    expect(settings.layout.channel_list_width).toBe(48);
  });
});

test("a click on a hint does what its keys do", async () => {
  await using tcord = await inRoom();
  tcord.click("F1 help");
  expect(tcord.text).toContain("Esc");
  tcord.click("Esc close");
  await tcord.shows("F1 help");
});

test("a click puts the cursor into the text", async () => {
  await using tcord = await inRoom();
  tcord.press("i");
  tcord.type("hello world");
  tcord.press("escape");
  tcord.click("world");
  tcord.type("my ");
  expect(tcord.text).toContain("┃ hello my world");
});

test("the mouse can be left to the terminal", async () => {
  await using tcord = await inRoom({ settings: (settings) => (settings.navigation.mouse = false) });
  tcord.hover("an answer");
  expect(tcord.text).not.toContain("+ react");
  await tcord.app.change("navigation.mouse", true);
  expect(tcord.usesMouse).toBe(true);
  tcord.hover("an answer");
  expect(tcord.text).toContain("+ react");
  await tcord.app.change("navigation.mouse", false);
  expect(tcord.usesMouse).toBe(false);
  expect(tcord.text).not.toContain("+ react");
});
