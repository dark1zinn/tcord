import { describe, expect, test } from "bun:test";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { channel, message, user } from "../../fakes/build.ts";
import { DIRECT, FRIEND, GENERAL, GUILD, ME, MESSAGE_IDS } from "../../fakes/world.ts";

async function writing(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online({
    ...options,
    engine: (engine) => {
      const emojis = [{ id: "77", name: "party_cat", animated: true }];
      engine.serverEmoji = [{ guildId: GUILD.id, guildName: GUILD.name, emojis }];
      engine.roles = [
        { kind: "role", id: "7", name: "Mods", username: null, color: 0xff0000 },
        { kind: "everyone", id: "everyone", name: "everyone", username: null, color: null },
      ];
      options.engine?.(engine);
    },
  });
  tcord.app.session.open(GENERAL);
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  tcord.press("i");
  return tcord;
}

const sent = (tcord: TestApp): string | undefined =>
  tcord.app.session.main.history.messages.at(-1)?.content;

/** Send and wait for what Discord got. */
async function send(tcord: TestApp): Promise<string | undefined> {
  const before = sent(tcord);
  tcord.press("enter");
  await tcord.until("the message", () => sent(tcord) !== before);
  return sent(tcord);
}

describe("people", () => {
  test("are written by name and sent by id", async () => {
    await using tcord = await writing();
    tcord.type("hey @fri");
    expect(tcord.row("@A Friend")).toContain("friend");
    expect(tcord.text).toContain("Enter insert");
    tcord.press("enter");
    expect(tcord.text).toContain("┃ hey @A Friend");
    expect(tcord.text).not.toContain("╭─");
    tcord.type("look");
    expect(await send(tcord)).toBe(`hey <@${FRIEND.id}> look`);
  });

  test("Discord is asked for those that are not known, once for each name", async () => {
    await using tcord = await writing();
    tcord.type("@be");
    await tcord.shows("@Beatriz", "@Bento");
    void tcord.text;
    expect(tcord.engine.calls.filter((call) => call.startsWith("find"))).toEqual([
      "findMembers be",
    ]);
    tcord.press("down", "tab");
    expect(tcord.text).toContain("┃ @Bento");
  });

  test("a part of a name that was changed is only text", async () => {
    await using tcord = await writing();
    tcord.type("@fri");
    tcord.press("enter", "backspace", "backspace");
    tcord.type(" x");
    expect(await send(tcord)).toBe("@A Frien x");
  });

  test("roles and everyone", async () => {
    await using tcord = await writing();
    tcord.type("@mod");
    expect(tcord.row("@Mods")).toContain("role");
    tcord.press("tab");
    tcord.type("@every");
    tcord.press("tab");
    expect(tcord.text).toContain("┃ @Mods @everyone");
    tcord.press("enter");
    await tcord.shows("everyone", "Cancel");
    tcord.press("enter");
    await tcord.until("the message", () => sent(tcord)?.trim() === "<@&7> @everyone");
  });
});

describe("the list", () => {
  test("closes with Esc until another word begins", async () => {
    await using tcord = await writing();
    tcord.type("@fri");
    tcord.press("escape");
    expect(tcord.text).not.toContain("@A Friend");
    tcord.type("e");
    expect(tcord.text).not.toContain("@A Friend");
    tcord.type(" @");
    expect(tcord.text).toContain("@A Friend");
  });

  test("is chosen from with the mouse", async () => {
    await using tcord = await writing();
    tcord.type("@");
    tcord.click("@Mods");
    expect(tcord.text).toContain("┃ @Mods");
    // What lies below it was not clicked.
    expect(tcord.app.session.drafts.current(GENERAL).marks).toHaveLength(1);
  });

  test("stays away from times, addresses, faces and code", async () => {
    await using tcord = await writing();
    for (const text of ["at 10:30", "me@fri", "https://a.b", "so :D", "a `x @fri", ":)"]) {
      tcord.type(text);
      expect(tcord.app.session.main.completer.candidates()).toEqual([]);
      tcord.press("ctrl+u");
    }
  });
});

test("channels are offered in servers", async () => {
  await using tcord = await writing();
  tcord.type("see #qui");
  expect(tcord.text).toContain("# quiet");
  tcord.press("tab");
  expect(tcord.text).toContain("┃ see #quiet");
  expect(await send(tcord)).toBe("see <#102> ");
  tcord.app.session.open(DIRECT);
  tcord.press("i");
  tcord.type("#qui");
  expect(tcord.app.session.main.completer.candidates()).toEqual([]);
});

describe("emoji", () => {
  test("are found by name; those of servers are sent with their id", async () => {
    await using tcord = await writing();
    tcord.type(":party_c");
    await tcord.shows("party_cat");
    tcord.press("enter");
    tcord.type(":thumbsu");
    await tcord.shows("thumbsup");
    tcord.press("enter");
    expect(tcord.text).toContain(":party_cat: 👍");
    expect(await send(tcord)).toBe("<a:party_cat:77> 👍 ");
    // They count as used.
    expect(tcord.app.session.recentEmoji.map(({ name }) => name)).toEqual(["👍", "party_cat"]);
  });

  test("a whole name in colons becomes the emoji", async () => {
    await using tcord = await writing();
    tcord.type(":tada");
    await tcord.shows("Party Popper".toLowerCase());
    tcord.type(":");
    expect(tcord.text).toContain("┃ 🎉");
    tcord.type(":nothing_like_it:");
    expect(tcord.text).toContain(":nothing_like_it:");
  });
});

test("editing a message shows names, and saves nothing when nothing changed", async () => {
  const me = user(ME);
  const content = `hello <@${FRIEND.id}>`;
  const names = [{ kind: "user" as const, id: FRIEND.id, name: "A Friend", color: null }];
  await using tcord = await writing({
    engine: (engine) =>
      engine.addChannel(channel("600", { name: "room", guildId: GUILD.id }), [
        message("1", "600", me, content, { names }),
      ]),
  });
  tcord.app.session.open("600");
  await tcord.shows("hello @A Friend");
  tcord.press("escape", "e");
  expect(tcord.text).toContain("┃ hello @A Friend");
  tcord.press("enter");
  await tcord.hides("Editing");
  expect(tcord.engine.calls.filter((call) => call.startsWith("edit"))).toEqual([]);
  tcord.press("escape", "e");
  tcord.type("!");
  tcord.press("enter");
  await tcord.until("the edit", () => tcord.engine.calls.some((call) => call.startsWith("edit")));
  await tcord.until("the text", () => sent(tcord) === `${content}!`);
});
