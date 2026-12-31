import { afterEach, describe, expect, test } from "bun:test";
import { SETTING_KEYS } from "../../../src/core/config/settings.ts";
import { useCatalogue } from "../../../src/core/i18n.ts";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { channel, user } from "../../fakes/build.ts";
import type { FakeEngine } from "../../fakes/engine.ts";
import { DIRECT, GENERAL, GUILD, QUIET } from "../../fakes/world.ts";

afterEach(() => useCatalogue(null));

const MARIA = user({ id: "9", username: "maria", global_name: "Mária" });

function world(engine: FakeEngine): void {
  const guildId = GUILD.id;
  engine.addChannel(channel("300", { kind: "category", name: "PROJECTS", guildId, position: 2 }));
  engine.addChannel(channel("301", { name: "help-python", guildId, parentId: "300" }));
  engine.addChannel(channel("302", { kind: "voice", name: "help desk", guildId, readable: false }));
  engine.addChannel(channel("303", { name: "help-secret", guildId, accessible: false }));
  engine.addChannel(channel("304", { kind: "forum", name: "ideas", guildId, readable: false }));
  engine.addServer("500", "Nix Users");
  engine.addChannel(channel("501", { name: "help", guildId: "500" }));
  engine.addChannel(channel("201", { kind: "dm", title: "Mária", recipients: [MARIA] }));
}

async function start(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online({ ...options, engine: world });
  tcord.app.session.open(GENERAL);
  await tcord.shows("message 1059");
  return tcord;
}

/** The rows of the popup, without its border. */
const popup = (tcord: TestApp): string[] =>
  tcord.text.split("\n").flatMap(
    (row) =>
      /┃(.*)┃/
        .exec(row)?.[1]
        ?.trim()
        .replace(/\s{2,}/g, "  ") ?? [],
  );

const openId = (tcord: TestApp): string | undefined => tcord.app.session.main.channel?.id;

describe("go to", () => {
  test("offers what waits first, then where the user was", async () => {
    await using tcord = await start();
    tcord.app.session.open(QUIET);
    tcord.engine.receive("501", "2000", "ping", true);
    await tcord.shows("@1  #help");
    // Also while typing.
    tcord.press("i", "ctrl+k");
    expect(popup(tcord).slice(2, 4)).toEqual(["▌@1  #help  Nix Users", "#general  Workshop"]);
    tcord.press("enter");
    expect(openId(tcord)).toBe("501");
    // And back with two more keys.
    tcord.press("ctrl+k", "enter");
    expect(openId(tcord)).toBe(QUIET);
  });

  test("finds by parts of the name and the server, without what cannot be opened", async () => {
    await using tcord = await start();
    tcord.press("ctrl+k");
    tcord.type("help");
    const found = popup(tcord).slice(2, 4);
    expect(found).toEqual(["▌  #help  Nix Users", "#help-python  Workshop"]);
    expect(tcord.text).not.toContain("help-secret");
    expect(tcord.text).not.toContain("help desk");
    tcord.type(" wor");
    expect(popup(tcord)[2]).toBe("▌  #help-python  Workshop");
    tcord.press("ctrl+u");
    tcord.type("maria");
    expect(popup(tcord)[2]).toContain("@Mária  direct message");
    tcord.press("ctrl+u");
    tcord.type("zzz");
    expect(tcord.text).toContain("Nothing matches.");
    tcord.press("enter", "escape");
    expect(tcord.text).not.toContain("Go to");
    expect(openId(tcord)).toBe(GENERAL);
  });

  test("finds people by their username, and tells namesakes apart", async () => {
    await using tcord = await TestApp.online({
      engine: (engine) => {
        const guildId = GUILD.id;
        const ana = user({ id: "8", username: "sunny_ana", global_name: "Ana" });
        engine.addChannel(channel("202", { kind: "dm", title: "Ana", recipients: [ana] }));
        for (const [id, name] of [
          ["310", "ART"],
          ["320", "MUSIC"],
        ] as const) {
          engine.addChannel(channel(id, { kind: "category", name, guildId }));
          engine.addChannel(channel(`${id}1`, { name: "showcase", guildId, parentId: id }));
        }
        const thread = { kind: "publicThread", guildId, joined: true } as const;
        engine.addChannel(channel("330", { ...thread, name: "vim keys", parentId: GENERAL }));
      },
    });
    const search = (text: string): string[] => {
      tcord.press("ctrl+k");
      tcord.type(text);
      const rows = popup(tcord).slice(2, 4);
      tcord.press("escape");
      return rows;
    };
    expect(search("sunny")[0]).toBe("▌  @Ana  direct message");
    const twins = ["▌  #showcase  ART · Workshop", "#showcase  MUSIC · Workshop"];
    expect(search("showcase")).toEqual(twins);
    expect(search("vim")[0]).toBe("▌  vim keys  #general · Workshop");
    expect(search("quiet")[0]).toBe("▌  #quiet  Workshop");
    // The one that was open lately comes first.
    tcord.app.session.open("3201");
    tcord.app.session.open(GENERAL);
    expect(search("showcase")[0]).toBe("▌  #showcase  MUSIC · Workshop");
  });

  test("a character in front asks for one kind only", async () => {
    await using tcord = await start();
    const first = (prefix: string): string => {
      tcord.press("ctrl+k");
      tcord.type(prefix);
      const row = popup(tcord)[2] ?? "";
      tcord.press("escape");
      return row;
    };
    expect(first("@")).toContain("direct message");
    expect(first("#")).toContain("#");
    expect(first("*")).toContain("server");
    tcord.press("ctrl+k");
    tcord.type("*nix");
    tcord.press("enter");
    expect(tcord.row("━ ")).toContain("━ Nix Users ━");
  });

  test("fits into a small window", async () => {
    await using tcord = await start({ width: 40, height: 12 });
    tcord.press("ctrl+k");
    expect(tcord.text).toContain("@ people   # channels");
    tcord.type("quiet");
    tcord.press("enter");
    expect(openId(tcord)).toBe(QUIET);
  });
});

describe("commands", () => {
  test("run by name, with their keys beside them", async () => {
    await using tcord = await start({
      settings: (settings) => (settings.keymap["message.reply"] = ["ctrl+r"]),
    });
    tcord.press("ctrl+p");
    tcord.type("reply");
    expect(popup(tcord)[2]).toContain("Reply  Ctrl+R");
    tcord.press("enter");
    expect(tcord.text).toContain("Reply to A Friend: message 1059");
  });

  test("logging out asks first", async () => {
    await using tcord = await start();
    tcord.press("i");
    tcord.type("draft");
    for (const answer of ["escape", "enter"]) {
      tcord.press("ctrl+p");
      tcord.type("log out");
      tcord.press("enter");
      expect(tcord.text).toContain("Log out of Tcord?");
      tcord.press(answer);
    }
    await tcord.shows("Email or phone number");
    expect(await Bun.file(tcord.paths.drafts).exists()).toBe(false);
  });
});

test("Space shows the next keys and waits", async () => {
  await using tcord = await start();
  tcord.press("space");
  expect(tcord.text).toContain("┏━ Space … ━");
  tcord.press("q");
  expect(tcord.text).toContain("┏━ Space … ━");
  tcord.press("d");
  expect(tcord.row("━ ")).toContain("━ Direct messages ━");
  tcord.press("space", "space");
  expect(tcord.text).toContain("┏━ Go to ━");
  tcord.press("escape", "space", "escape");
  expect(tcord.text).not.toContain("┏━ Space");
  // Not while writing.
  tcord.press("i", "space");
  expect(tcord.text).not.toContain("┏━ Space");
});

describe("help", () => {
  test("lists the keys that are in use", async () => {
    await using tcord = await start({
      settings: (settings) => {
        settings.navigation.preset = "vim";
        settings.keymap["message.reply"] = ["ctrl+r"];
      },
    });
    tcord.press("f1");
    expect(tcord.text).toContain("preset: vim");
    tcord.type("ctrl+r");
    expect(tcord.row("Ctrl+R")).toContain("Reply");
    for (let index = 0; index < 6; index++) tcord.press("backspace");
    tcord.type("delete your");
    expect(tcord.row("Delete your message")).toContain("d d, Delete");
    tcord.press("escape");
    expect(tcord.text).not.toContain("preset");
  });

  test("scrolls to the end in a small window", async () => {
    await using tcord = await start({ width: 60, height: 16 });
    tcord.press("?");
    for (let index = 0; index < 20; index++) tcord.press("pagedown");
    expect(tcord.text).toContain("Messages in full width");
    expect(tcord.text).not.toContain("In the messages");
  });
});

describe("settings", () => {
  test("every one is shown whole at 60 columns, in all languages", async () => {
    await using tcord = await start({ width: 60, height: 60 });
    tcord.press("f2");
    for (const language of ["en", "pt_BR", "es"]) {
      await tcord.app.change("general.language", language);
      const values = tcord.text.split("\n").filter((row) => /< .+ >/.test(row));
      expect(values).toHaveLength(SETTING_KEYS.length);
      // Name and value do not touch, so neither covers the other.
      for (const row of values) expect(row).toMatch(/\S\s{2,}< [^…]+ >$/);
    }
    expect(tcord.text).toContain("━ Ajustes");
  });

  test("the login form fits into 80x24 in all languages", async () => {
    await using tcord = await TestApp.start({ width: 80, height: 24 });
    await tcord.shows("Password");
    for (const language of ["pt_BR", "es"]) {
      await tcord.app.change("general.language", language);
      tcord.press("tab", "tab", "tab", "enter");
      expect(tcord.text.split("\n").filter((row) => row.includes("…"))).toEqual([]);
      expect(tcord.text).toContain("[x]");
    }
  });

  test("a change applies at once, is saved and can be taken back", async () => {
    await using tcord = await start();
    tcord.press("f2", "/");
    tcord.type("theme");
    tcord.press("enter", "right", "right");
    expect(tcord.row("Theme")).toContain("< tcord-light >");
    expect(tcord.app.theme.background).toBe("#ffffff");
    await tcord.app.change("general.save_drafts", true);
    expect(await Bun.file(tcord.paths.settings).text()).toContain('theme = "tcord-light"');
    tcord.press("u", "u");
    expect(tcord.row("Theme")).toContain("< Automatic >");
    expect(tcord.app.theme.background).toBe("#1e1f22");
  });

  test("another preset changes the keys at once", async () => {
    await using tcord = await start();
    tcord.press("f2", "G", "k", "k");
    expect(tcord.row("Key preset")).toContain("▌");
    tcord.press("l", "l", "escape");
    expect(tcord.app.settings.navigation.preset).toBe("helix");
    // Editing is `c` there.
    tcord.press("enter");
    expect(tcord.row("Edit your message")).toContain("c  Edit");
  });

  test("the lists and pictures follow their settings", async () => {
    await using tcord = await start({ width: 140 });
    expect(tcord.text).toContain("─ Servers ─");
    await tcord.app.change("layout.show_server_rail", false);
    await tcord.app.change("layout.show_channel_list", false);
    await tcord.app.change("appearance.image_protocol", "halfblock");
    await tcord.app.change("appearance.ascii_only", true);
    expect(tcord.text).not.toContain("Servers");
    expect(tcord.text).toContain("= #general");
    expect(tcord.app.pictures.protocol).toBe("halfblock");
  });

  test("open from the login screen, too", async () => {
    await using tcord = await TestApp.start({ width: 80, height: 24 });
    await tcord.shows("Password");
    tcord.press("f2");
    expect(tcord.text).toContain("━ Settings");
    tcord.press("escape", "ctrl+k");
    expect(tcord.text).not.toContain("Go to");
  });
});

test("messages are not read behind a popup, and the keyboard returns to where it was", async () => {
  await using tcord = await start();
  tcord.press("alt+c", "f2", "escape");
  expect(tcord.row("━ ")).toContain(`━ ${GUILD.name} ━`);
  tcord.press("ctrl+k");
  void tcord.text;
  tcord.engine.receive(DIRECT, "2000", "hi");
  tcord.press("escape");
  await tcord.shows("@1  A Friend");
});
