import { describe, expect, test } from "bun:test";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { attachment, channel, message, snapshot, user } from "../../fakes/build.ts";
import type { FakeEngine } from "../../fakes/engine.ts";
import { DIRECT, FRIEND, GENERAL, GUILD, MESSAGE_IDS, QUIET } from "../../fakes/world.ts";

const friend = user(FRIEND);
const newest = `message ${MESSAGE_IDS.at(-1)}`;

/** Start in #general, with its messages on screen. */
async function inGeneral(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online(options);
  tcord.app.session.open(GENERAL);
  await tcord.shows(newest);
  return tcord;
}

/** The marked rows in the pane with the keyboard. */
function marked(tcord: TestApp): string {
  void tcord.text;
  const { accent } = tcord.app.theme;
  const rows = tcord.surface.cells().flatMap((row) => {
    const at = row.findIndex(({ text, fg }) => text === "▌" && fg === accent);
    const rest = row.slice(at + 1).map(({ text }) => text);
    return at < 0 ? [] : rest.join("").split("│")[0]!.trim();
  });
  return rows.join(" ");
}

/** Panes with a heavy line, which marks the keyboard: a title, or the text box. */
const focusMarks = (tcord: TestApp): number =>
  tcord.text.split("\n").filter((row) => /━ |┏━/.test(row)).length;

describe("panes", () => {
  test.each([40, 60, 80, 100, 120, 140])(
    "at %p columns every pane can have the keyboard and is then visible",
    async (width) => {
      await using tcord = await inGeneral({ width });
      const panes = { "alt+s": "Servers", "alt+c": GUILD.name, "alt+3": "#general" };
      for (const [key, title] of Object.entries(panes)) {
        tcord.press(key);
        expect(tcord.row("━ ")).toContain(`━ ${title} `);
        expect(focusMarks(tcord)).toBe(1);
      }
      tcord.press("i");
      expect(tcord.text).toContain("┃ Message #general");
      expect(focusMarks(tcord)).toBe(1);
      expect(tcord.cursor).not.toBeNull();
      // Moving through all panes never ends at one that is not there.
      for (let step = 0; step < 6; step++) {
        tcord.press("f6");
        expect(focusMarks(tcord)).toBe(1);
      }
    },
  );

  test("a window that gets smaller keeps the pane with the keyboard", async () => {
    await using tcord = await inGeneral({ width: 140 });
    tcord.press("alt+s");
    for (const width of [100, 60, 40]) {
      tcord.width = width;
      expect(tcord.text).toContain("━ Servers ━");
    }
  });

  test("h, l and Escape go from pane to pane", async () => {
    await using tcord = await inGeneral({ width: 140 });
    tcord.press("h");
    expect(tcord.row("━ ")).toContain(`━ ${GUILD.name} ━`);
    tcord.press("h");
    expect(tcord.row("━ ")).toContain("━ Servers ━");
    tcord.press("l");
    expect(tcord.row("━ ")).toContain(`━ ${GUILD.name} ━`);
    tcord.press("escape");
    expect(tcord.row("━ ")).toContain("━ #general ━");
  });

  test("the messages can take the whole width", async () => {
    await using tcord = await inGeneral({ width: 100 });
    expect(tcord.text).toContain("│");
    tcord.press("alt+z");
    expect(tcord.row("#general")).toStartWith("━ #general  Workshop ━");
  });

  test("the hints follow the pane and the user's keys", async () => {
    await using tcord = await inGeneral({
      settings: (settings) => (settings.keymap["message.reply"] = ["ctrl+r"]),
    });
    expect(tcord.row("Enter actions")).toContain("Ctrl+R reply   i write");
    tcord.press("i");
    expect(tcord.row("Enter send")).toContain("Ctrl+J new line   Esc messages");
    tcord.press("escape", "g");
    expect(tcord.text).toContain("g …");
  });
});

describe("the channel list", () => {
  const extra = (engine: FakeEngine): void => {
    const guildId = GUILD.id;
    engine.addChannel(channel("300", { kind: "category", name: "PROJECTS", guildId, position: 2 }));
    engine.addChannel(channel("301", { name: "tcord-dev", guildId, parentId: "300" }));
    engine.addChannel(
      channel("302", { kind: "voice", name: "Lounge", guildId, parentId: "300", readable: false }),
    );
    engine.addChannel(
      channel("303", { kind: "forum", name: "ideas", guildId, parentId: "300", readable: false }),
    );
    engine.addChannel(channel("304", { name: "secret", guildId, accessible: false }));
    engine.addServer("500", "Book Club");
    engine.addChannel(channel("501", { name: "reading", guildId: "500" }));
  };

  test("shows categories that can be folded", async () => {
    await using tcord = await inGeneral({ engine: extra });
    await tcord.shows("▾ PROJECTS", "# tcord-dev", "~ Lounge", "= ideas");
    expect(tcord.text).not.toContain("secret");
    tcord.press("alt+c", "j", "j");
    expect(marked(tcord)).toBe("▾ PROJECTS");
    tcord.press("h");
    expect(tcord.text).toContain("▸ PROJECTS");
    expect(tcord.text).not.toContain("tcord-dev");
    tcord.press("l", "j", "enter");
    expect(tcord.row("━ ")).toContain("━ #tcord-dev ━");
  });

  test("channels, conversations and servers can be muted", async () => {
    await using tcord = await inGeneral({ width: 140 });
    tcord.engine.receive(QUIET, "2000", "chatter");
    await tcord.shows("UNREAD");
    tcord.press("alt+c", "G", "z");
    await tcord.shows("Mute #quiet", "For 15 minutes", "Until I turn it back on");
    expect(tcord.text).not.toContain("End the mute");
    tcord.click("Until I turn it back on");
    await tcord.shows("#quiet is muted.");
    await tcord.hides("UNREAD");
    expect(tcord.row("# quiet")).toMatch(/# quiet +-/);
    // A mention gets through.
    tcord.engine.receive(QUIET, "2001", "you!", true);
    await tcord.shows("UNREAD", "@1");
    tcord.press("alt+s", "G", "z", "enter");
    await tcord.shows("Workshop is muted.");
    await tcord.until("the mark", () => /Workshop +- *│/.test(tcord.text));
    tcord.press("z");
    await tcord.shows("End the mute", "muted until Today");
    tcord.press("enter");
    await tcord.shows("Workshop is no longer muted.");
    tcord.press("g", "g", "z");
    expect(tcord.text).toContain("Conversations are muted one by one.");
    // In the messages it is about the open channel.
    tcord.press("alt+3", "z");
    expect(tcord.text).toContain("Mute #general");
  });

  test("explains what cannot be opened", async () => {
    await using tcord = await inGeneral({
      engine: extra,
      settings: (settings) => (settings.layout.show_inaccessible_channels = true),
    });
    tcord.press("alt+c");
    tcord.click("~ Lounge");
    expect(tcord.text).toContain("Voice channels aren't supported yet.");
    tcord.click("x secret");
    expect(tcord.text).toContain("You don't have access to this channel.");
    expect(tcord.app.session.main.channel?.id).toBe(GENERAL);
  });

  test("a forum opens into its posts, page by page", async () => {
    const post = (id: string, name: string) =>
      channel(id, { kind: "publicThread", name, guildId: GUILD.id, parentId: "303" });
    await using tcord = await inGeneral({
      engine: (engine) => {
        extra(engine);
        engine.posts.push([post("401", "dark mode")], [post("402", "old idea")]);
      },
    });
    tcord.click("= ideas");
    await tcord.shows("↳ dark mode", "Load more posts…");
    tcord.click("Load more posts…");
    await tcord.shows("↳ old idea");
    expect(tcord.text).not.toContain("Load more posts…");
    tcord.click("↳ dark mode");
    expect(tcord.row("━ ")).toContain("━ dark mode ━");
  });

  test("can be filtered by typing", async () => {
    await using tcord = await inGeneral({ engine: extra });
    tcord.press("alt+c", "/");
    tcord.type("dev");
    expect(tcord.text).toContain("# tcord-dev");
    expect(tcord.text).not.toContain("# quiet");
    // Letters that are keys elsewhere are text here.
    tcord.type("j");
    expect(tcord.text).toContain("Nothing matches.");
    tcord.press("backspace", "enter");
    expect(tcord.row("━ ")).toContain("━ #tcord-dev ━");
    tcord.press("alt+c", "/", "escape");
    expect(tcord.text).toContain("# quiet");
  });

  test("other servers are one key away", async () => {
    await using tcord = await inGeneral({ engine: extra, width: 140 });
    tcord.press("alt+s", "j", "enter");
    expect(marked(tcord)).toBe("# reading");
    tcord.press("ctrl+alt+down");
    expect(marked(tcord)).toBe("○ A Friend");
    tcord.press("enter");
    expect(tcord.row("━ ")).toContain("━ A Friend ━");
    await tcord.shows("hello");
  });
});

describe("reading", () => {
  test("j and k mark messages, and older ones are fetched at the top", async () => {
    await using tcord = await inGeneral();
    expect(marked(tcord)).toStartWith("message 1059");
    tcord.press("k", "k");
    expect(marked(tcord)).toBe("message 1057");
    tcord.press("j");
    expect(marked(tcord)).toBe("message 1058");
    // The first page has 50 messages.
    tcord.press("g", "g");
    expect(marked(tcord)).toEndWith("message 1010");
    await tcord.until("older messages", () => {
      void tcord.text;
      return tcord.app.session.main.history.messages.length === 60;
    });
    // They came above; what was on screen did not move.
    expect(marked(tcord)).toEndWith("message 1010");
    tcord.press("home");
    await tcord.shows("This is the beginning of #general", "message 1000");
    tcord.press("G");
    expect(marked(tcord)).toBe("message 1059");
  });

  test("scrolling keeps the marker on the screen", async () => {
    await using tcord = await inGeneral();
    for (const key of ["ctrl+u", "pageup", "pagedown", "ctrl+d", "pageup"]) {
      tcord.press(key);
      expect(marked(tcord)).toContain("message 10");
    }
  });

  test("a message higher than the window is shown part by part", async () => {
    const long = Array.from({ length: 60 }, (_, line) => `line ${line}`).join("\n");
    await using tcord = await inGeneral({ height: 24 });
    tcord.engine.receive(GENERAL, "2000", long);
    await tcord.shows("line 59");
    expect(tcord.text).not.toContain("line 20");
    const seen = new Set<string>();
    for (let step = 0; step < 20 && !tcord.text.includes(newest); step++) {
      for (const [line] of tcord.text.matchAll(/line \d+/g)) seen.add(line);
      tcord.press("k");
    }
    expect(seen.size).toBe(60);
    expect(tcord.text).toContain(newest);
  });

  test("news below the window are counted until they are seen", async () => {
    await using tcord = await inGeneral();
    tcord.press("pageup", "pageup");
    expect(tcord.text).toContain("↓ newer messages · G");
    const before = marked(tcord);
    tcord.engine.receive(GENERAL, "2000", "news");
    tcord.engine.receive(GENERAL, "2001", "more news");
    await tcord.shows("↓ 2 new · G");
    expect(marked(tcord)).toBe(before);
    tcord.press("G");
    await tcord.shows("more news");
    expect(tcord.text).not.toContain("↓");
  });

  test("a line shows where the news begin, and the channel opens there", async () => {
    await using tcord = await TestApp.online({ height: 24 });
    for (let id = 2000; id < 2040; id++) tcord.engine.receive(GENERAL, String(id), `news ${id}`);
    tcord.engine.receive(DIRECT, "2050", "are you there?");
    await tcord.shows("UNREAD", "@1  A Friend");
    // The direct message comes first.
    tcord.press("alt+a");
    await tcord.shows("are you there?");
    await tcord.until("that it is read", () => {
      void tcord.text;
      return tcord.engine.calls.includes(`markRead ${DIRECT}`);
    });
    tcord.press("alt+a");
    await tcord.shows("── 40 new since", "news 2000");
    expect(marked(tcord)).toContain("A Friend");
    expect(tcord.text).not.toContain("news 2039");
    tcord.press("end");
    await tcord.shows("news 2039");
    await tcord.until("all read", () => {
      void tcord.text;
      return tcord.engine.calls.includes(`markRead ${GENERAL}`);
    });
    tcord.press("alt+a");
    expect(tcord.text).toContain("All caught up.");
  });

  test("nothing is read while the user is elsewhere", async () => {
    await using tcord = await inGeneral();
    tcord.app.attention(false);
    tcord.engine.receive(GENERAL, "2000", "psst", true);
    await tcord.shows("psst");
    expect(tcord.title).toBe("(1) Tcord");
    expect(tcord.app.session.main.channel?.unread).toBe(true);
    // A popup over the messages counts as elsewhere, too.
    tcord.app.attention(true);
    tcord.press("enter");
    await Bun.sleep(1100);
    void tcord.text;
    expect(tcord.engine.calls).not.toContain(`markRead ${GENERAL}`);
    tcord.press("escape");
    await tcord.until("reading", () => {
      void tcord.text;
      return tcord.title === "Tcord";
    });
  });

  test("loading, failed and empty look different", async () => {
    await using tcord = await TestApp.online();
    await tcord.shows("No channel is open yet.");
    tcord.engine.failNextLoad();
    tcord.app.session.open(GENERAL);
    await tcord.shows("! Could not load messages", "Can't reach Discord", "Your draft is safe.");
    expect(tcord.text).not.toContain("beginning");
    expect(tcord.text).toContain("R try again");
    tcord.press("enter");
    await tcord.shows(newest);
    tcord.app.session.open(QUIET);
    await tcord.shows("This is the beginning of #quiet", "No messages yet.");
    tcord.engine.hang();
    tcord.app.session.open(DIRECT);
    expect(tcord.text).toContain("━ A Friend ━");
    expect(tcord.text).not.toContain("Loading");
    await tcord.shows("Loading messages…");
    expect(tcord.text).not.toContain("beginning");
  });

  test("a lost connection is announced over the text box", async () => {
    await using tcord = await inGeneral({ height: 20 });
    tcord.engine.drop(30);
    await tcord.shows("! OFFLINE · Reconnecting in 30s…", newest);
    tcord.engine.startOver();
    await tcord.hides("OFFLINE");
  });

  test("news, mentions and failures can be told apart without colours", async () => {
    await using tcord = await inGeneral({
      width: 140,
      settings: (settings) => (settings.appearance.theme = "mono"),
    });
    tcord.engine.receive(DIRECT, "2000", "hi");
    tcord.engine.receive(QUIET, "2001", "hi");
    await tcord.shows("@1  A Friend", "●   #quiet");
    tcord.engine.receive(GENERAL, "2002", "look here", true);
    await tcord.shows("look here");
    expect(tcord.row("look here")).toContain("@");
    tcord.engine.failNextSend();
    tcord.press("i");
    tcord.type("oops");
    tcord.press("enter");
    await tcord.shows("! Not sent. R tries again, d discards it.");
  });
});

test("pictures take their own rows, and a broken one leaves its name", async () => {
  const file = attachment("cat.png", {
    contentType: "image/png",
    size: 2048,
    width: 100,
    height: 60,
  });
  const pictures = { avatars: 2, attachment: 3 };
  for (const works of [true, false]) {
    await using tcord = await TestApp.online({
      pictures: "kitty",
      engine: (engine) => {
        engine.pictures = works;
        engine.addChannel(channel("600", { name: "art", guildId: GUILD.id }), [
          message("1", "600", friend, "look", { attachments: [file] }),
          message("3", "600", friend, "nice"),
        ]);
      },
    });
    tcord.app.session.open("600");
    await tcord.shows("nice");
    if (works) {
      const rows = (): number =>
        tcord.text.split("\n").filter((row) => row.includes("\u{10eeee}")).length;
      await tcord.until("the pictures", () => rows() === pictures.avatars + pictures.attachment);
      expect(tcord.text).not.toContain("cat.png");
    } else await tcord.shows("▣ cat.png (2.0 KB)");
    // The text stands beside the face, in the same column either way.
    void tcord.text;
    const texts = tcord.surface.cells().map((row) => row.map(({ text }) => text));
    const row = texts.find((cells) => cells.join("").includes("look"));
    expect(row?.slice(37, 41).join("")).toBe("look");
  }
});

describe("messages", () => {
  test("reactions appear without moving the marked message", async () => {
    await using tcord = await inGeneral();
    tcord.press("k", "k");
    const before = marked(tcord);
    tcord.engine.friendReacts(GENERAL, MESSAGE_IDS.at(-1)!, "👍", true);
    tcord.engine.friendReacts(GENERAL, MESSAGE_IDS.at(-3)!, "🎉", true);
    await tcord.shows("[👍 1]", "[🎉 1]");
    expect(marked(tcord)).toBe(`${before} [🎉 1]`);
    tcord.engine.friendReacts(GENERAL, MESSAGE_IDS.at(-1)!, "👍", false);
    await tcord.hides("[👍 1]");
  });

  test("reactions are added by name and taken back", async () => {
    await using tcord = await inGeneral({
      engine: (engine) => {
        const emojis = [{ id: "77", name: "party_cat", animated: false }];
        engine.serverEmoji = [{ guildId: GUILD.id, guildName: GUILD.name, emojis }];
      },
    });
    tcord.press("+");
    await tcord.shows("Add a reaction", "party_cat", "grinning");
    tcord.type("thumbsup");
    expect(tcord.row("👍 thumbsup")).toContain("▌ 👍 thumbsup");
    tcord.press("enter");
    await tcord.shows("[👍 1*]");
    // What is there already comes first, and one's own is taken back.
    tcord.press("+");
    await tcord.shows("yours, takes it back");
    tcord.press("enter");
    await tcord.hides("[👍");
    // The last one used is on top now.
    tcord.press("+");
    await tcord.shows("party_cat");
    expect(tcord.row("thumbsup")).toContain("▌ 👍");
    tcord.type(":party");
    tcord.press("enter");
    await tcord.shows("[:party_cat: 1*]");

    tcord.engine.failReactions = true;
    tcord.press("+");
    await tcord.shows("grinning");
    tcord.type("tada");
    tcord.press("enter");
    await tcord.shows("You don't have permission to do that.");
    await tcord.hides("[🎉");
  });

  test("where new reactions are not allowed, those that are there still can be used", async () => {
    await using tcord = await TestApp.online({
      engine: (engine) =>
        engine.addChannel(channel("600", { name: "rules", guildId: GUILD.id, reactable: false }), [
          message("1", "600", friend, "one"),
          message("2", "600", friend, "two"),
        ]),
    });
    tcord.app.session.open("600");
    await tcord.shows("two");
    tcord.press("+");
    expect(tcord.text).toContain("You don't have permission to do that.");
    tcord.engine.friendReacts("600", "2", "🎉", true);
    await tcord.shows("[🎉 1]");
    tcord.press("+");
    await tcord.shows("1 person");
    expect(tcord.text).not.toContain("grinning");
    tcord.press("enter");
    await tcord.shows("[🎉 2*]");
  });

  test("spoilers in files and forwards are shown on request", async () => {
    const secret = attachment("SPOILER_end.png", { contentType: "image/png" });
    await using tcord = await TestApp.online({
      engine: (engine) =>
        engine.addChannel(channel("600", { name: "art", guildId: GUILD.id }), [
          message("1", "600", friend, "", {
            snapshots: [snapshot("the ||butler||", { attachments: [secret] })],
          }),
        ]),
    });
    tcord.app.session.open("600");
    await tcord.shows("» Forwarded", "[spoiler: SPOILER_end.png]");
    expect(tcord.text).not.toContain("butler");
    tcord.press("enter");
    tcord.click("Show spoilers");
    expect(tcord.text).toContain("the butler");
    expect(tcord.text).not.toContain("[spoiler");
    tcord.press("y");
    expect(tcord.copied).toEqual(["the ||butler||"]);
  });

  test("every action can be reached with Enter and the arrow keys", async () => {
    await using tcord = await inGeneral();
    tcord.press("enter");
    for (const text of ["Message from A Friend", "Reply", "Copy the text", "It is not a reply."]) {
      expect(tcord.text).toContain(text);
    }
    expect(tcord.text).toContain("You can only delete your own messages");
    // Keys of the panes below do nothing now.
    tcord.press("J");
    expect(tcord.app.session.main.channel?.id).toBe(GENERAL);
    tcord.press("down", "down", "down", "enter");
    expect(tcord.copied).toEqual([newest]);
    expect(tcord.text).toContain("Copied.");
    expect(tcord.text).not.toContain("Message from");
  });

  test("replying keeps the draft and names who is answered", async () => {
    await using tcord = await inGeneral();
    tcord.press("i");
    tcord.type("draft");
    tcord.press("escape", "k", "r");
    expect(tcord.text).toContain("╭ Reply to A Friend: message 1058");
    expect(tcord.text).toContain("┃ draft");
    tcord.type("!");
    tcord.press("enter");
    await tcord.shows("╭ A Friend: message 1058", "draft!");
    expect(tcord.text).not.toContain("Reply to");
  });

  test("answering and deleting do not give spoilers away", async () => {
    await using tcord = await inGeneral();
    tcord.engine.receive(GENERAL, "2000", "it was ||the butler||");
    await tcord.shows("it was");
    tcord.press("r");
    expect(tcord.text).toContain("Reply to A Friend: it was");
    expect(tcord.text).not.toContain("butler");
    tcord.press("escape");
    tcord.type("me: ||the gardener||");
    tcord.press("enter");
    await tcord.until("the message", () => {
      const last = tcord.app.session.main.history.messages.at(-1);
      return last?.content === "me: ||the gardener||" && last.state === "sent";
    });
    tcord.press("escape", "d");
    expect(tcord.text).toContain("Delete this message?");
    expect(tcord.text).not.toContain("gardener");
  });

  test("editing sets the draft aside", async () => {
    await using tcord = await inGeneral();
    tcord.press("i");
    tcord.type("one");
    tcord.press("enter");
    await tcord.until("the message", () => {
      const last = tcord.app.session.main.history.messages.at(-1);
      return last?.content === "one" && last.state === "sent";
    });
    tcord.press("up");
    expect(tcord.text).toContain("✎ Editing your message from");
    tcord.type("!");
    tcord.press("enter");
    await tcord.shows("one!");
    tcord.type("draft");
    // With text in the box, Up only moves.
    tcord.press("up");
    expect(tcord.text).not.toContain("Editing");
    tcord.press("escape", "e");
    tcord.type("?");
    tcord.press("escape");
    expect(tcord.text).toContain("┃ draft");
  });

  test("deleting asks first, and only messages of one's own", async () => {
    await using tcord = await inGeneral();
    tcord.press("d");
    expect(tcord.text).toContain("You can only delete your own messages");
    tcord.press("i");
    tcord.type("mine");
    tcord.press("enter");
    await tcord.until("the message", () => {
      const last = tcord.app.session.main.history.messages.at(-1);
      return last?.content === "mine" && last.state === "sent";
    });
    tcord.press("escape", "d");
    expect(tcord.text).toContain("Delete this message?");
    tcord.press("escape");
    expect(tcord.text).toContain("mine");
    // Emptying an edit asks the same.
    tcord.press("e", "ctrl+u", "enter");
    expect(tcord.text).toContain("Delete this message?");
    tcord.press("enter");
    await tcord.hides("mine");
  });

  test("message keys do nothing in other panes", async () => {
    await using tcord = await inGeneral();
    tcord.press("alt+c", "r", "d", "e", "y", "o");
    expect(tcord.text).not.toContain("Reply to");
    expect(tcord.copied).toEqual([]);
  });

  test("links open in the browser, chosen from a list when there are several", async () => {
    await using tcord = await inGeneral();
    tcord.engine.receive(GENERAL, "2000", "see https://example.test/a");
    await tcord.shows("example.test/a");
    tcord.press("o");
    tcord.engine.receive(GENERAL, "2001", "https://example.test/b and https://example.test/c");
    await tcord.shows("example.test/c");
    tcord.press("o", "down", "enter");
    expect(tcord.opened).toEqual(["https://example.test/a", "https://example.test/c"]);
  });

  test("s goes to the message that was answered", async () => {
    const quoted = message("1056", GENERAL, friend, "message 1056");
    await using tcord = await inGeneral({
      engine: (engine) => {
        const reply = message("2", QUIET, friend, "answer", { referenced: quoted, kind: 19 });
        engine.addChannel(channel("600", { name: "talk", guildId: GUILD.id }), [
          ...Array.from({ length: 40 }, (_, index) =>
            message(String(1100 + index), "600", friend, `talk ${index}`),
          ),
          { ...reply, id: "1200", channelId: "600", referenced: { ...quoted, id: "1105" } },
        ]);
      },
    });
    tcord.app.session.open("600");
    await tcord.shows("answer");
    tcord.press("s");
    expect(marked(tcord)).toBe("talk 5");
  });
});

describe("writing", () => {
  test("every channel has its own draft", async () => {
    await using tcord = await inGeneral();
    tcord.press("i");
    tcord.type("secret plan");
    tcord.press("left", "alt+down");
    await tcord.shows("┃ Message #quiet");
    expect(tcord.text).not.toContain("secret plan");
    expect(tcord.row("# general")).toContain("✎");
    tcord.press("alt+up");
    expect(tcord.text).toContain("┃ secret plan");
    tcord.type("X");
    expect(tcord.text).toContain("┃ secret plaXn");
  });

  test("the box grows with the text, and the newest message stays visible", async () => {
    await using tcord = await inGeneral();
    tcord.press("i");
    for (let line = 0; line < 14; line++) {
      expect(tcord.text).toContain(newest);
      tcord.type(`line${line}`);
      tcord.press("ctrl+j");
    }
    const rows = tcord.text.split("\n");
    const top = rows.findIndex((row) => row.includes("┏━"));
    const bottom = rows.findIndex((row) => row.includes("┗━"));
    expect(bottom - top - 1).toBe(10);
    expect(tcord.text).toContain("line13");
  });

  test("a paste goes into the box and is never sent by itself", async () => {
    await using tcord = await inGeneral();
    tcord.app.paste("line\n".repeat(200));
    tcord.click("Insert the text");
    expect(tcord.app.session.drafts.current(GENERAL).text).toBe("line\n".repeat(200));
    expect(tcord.app.session.main.history.messages.at(-1)?.content).toBe(newest);
  });

  test("long, slash and everyone messages are not sent just like that", async () => {
    await using tcord = await inGeneral();
    tcord.app.paste("x".repeat(2001));
    tcord.click("Insert the text");
    expect(tcord.text).toContain("2001/2000");
    tcord.press("enter");
    expect(tcord.text).toContain("Messages can be at most 2000 characters.");
    tcord.press("ctrl+u");
    tcord.type("/shrug");
    tcord.press("enter");
    expect(tcord.text).toContain("Tcord can't run slash commands.");
    tcord.press("escape", "ctrl+u");
    tcord.type("hi @everyone");
    tcord.press("enter");
    expect(tcord.text).toContain("Notify everyone?");
    tcord.press("enter");
    await tcord.until("the message", () => {
      return tcord.app.session.main.history.messages.at(-1)?.content === "hi @everyone";
    });
  });

  test("a letter outside of the box says once how to write", async () => {
    await using tcord = await inGeneral();
    tcord.press("b");
    expect(tcord.text).toContain("Press i to write a message.");
  });

  test("a channel without the right to write says so", async () => {
    await using tcord = await inGeneral({
      engine: (engine) =>
        engine.addChannel(channel("700", { name: "rules", guildId: GUILD.id, writable: false })),
    });
    tcord.app.session.open("700");
    tcord.press("i");
    tcord.type("hey");
    expect(tcord.text).toContain("You don't have permission to write here.");
    expect(tcord.app.session.drafts.has("700")).toBe(false);
  });
});

test("text from others cannot break the screen", async () => {
  const hostile = "\x1b[31mred\x1b]0;title\x07\u202eabc 漢字 👩‍👩‍👧 \n\n".repeat(3);
  for (const width of [40, 100, 140]) {
    await using tcord = await inGeneral({
      width,
      engine: (engine) => {
        engine.addChannel(
          channel("800", { name: hostile, topic: hostile, guildId: GUILD.id, unread: true }),
          [message("900", "800", { ...friend, globalName: hostile }, hostile)],
        );
        engine.addServer("801", hostile);
      },
    });
    tcord.app.session.open("800");
    await tcord.until("the message", () => tcord.app.session.main.history.loaded);
    for (const key of ["alt+s", "alt+c", "alt+3", "enter"]) {
      tcord.press(key);
      expect(tcord.text).not.toMatch(/[^\P{C}\n\u200d]/u);
    }
  }
});

test("logging out leaves nothing of the account on screen", async () => {
  await using tcord = await inGeneral();
  tcord.press("enter");
  tcord.engine.expire();
  await tcord.shows("Your session expired.");
  expect(tcord.text).not.toContain(GUILD.name);
  expect(tcord.text).not.toContain("Message from");
});
