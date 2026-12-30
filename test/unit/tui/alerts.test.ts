import { expect, test } from "bun:test";
import type { Settings } from "../../../src/core/config/settings.ts";
import { TestApp } from "../../fakes/app.ts";
import { channel, message, user } from "../../fakes/build.ts";
import { DIRECT, FRIEND, GENERAL, GUILD, QUIET } from "../../fakes/world.ts";

/** Long enough for everything that arrived to be told. */
const settle = () => Bun.sleep(400);

test("mentions and direct messages reach the desktop with sender, place and text", async () => {
  await using tcord = await TestApp.online();
  tcord.engine.receive(GENERAL, "2000", "just talk");
  tcord.engine.receive(QUIET, "2001", "look **here**, it is ||the butler||", true);
  tcord.engine.receive(DIRECT, "2002", "hi");
  await tcord.until("both", () => tcord.engine.notified.length === 2);
  expect(tcord.engine.notified).toEqual([
    { key: QUIET, title: "A Friend (#quiet, Workshop)", body: "look here, it is ██████████" },
    { key: DIRECT, title: "A Friend", body: "hi" },
  ]);
  expect(tcord.bells).toBe(0);
});

test("the channel in view raises none while the window has the keyboard", async () => {
  await using tcord = await TestApp.online();
  tcord.app.session.open(DIRECT);
  await tcord.shows("hello");
  tcord.engine.receive(DIRECT, "2000", "seen");
  await settle();
  expect(tcord.engine.notified).toEqual([]);
  tcord.app.attention(false);
  void tcord.text;
  tcord.engine.receive(DIRECT, "2001", "one");
  tcord.engine.receive(DIRECT, "2002", "two");
  await settle();
  // Only the last of several at once.
  expect(tcord.engine.notified.map(({ body }) => body)).toEqual(["two"]);
});

test("many at once become one", async () => {
  await using tcord = await TestApp.online({
    engine: (engine) => {
      for (let id = 700; id < 705; id++) {
        engine.addChannel(channel(String(id), { name: `c${id}`, guildId: GUILD.id }));
      }
    },
  });
  for (let id = 700; id < 705; id++) tcord.engine.receive(String(id), `2${id}`, "you", true);
  await settle();
  expect(tcord.engine.notified).toEqual([
    { key: "tcord", title: "Tcord", body: "New messages for you in 5 channels" },
  ]);
});

const cases: [string, (settings: Settings) => void, object][] = [
  ["off", (settings) => (settings.notifications.alerts = "off"), { bells: 0, notified: [] }],
  ["bell", (settings) => (settings.notifications.alerts = "bell"), { bells: 1, notified: [] }],
  [
    "without text",
    (settings) => (settings.notifications.show_text = false),
    { bells: 0, notified: [{ key: DIRECT, title: "A Friend", body: "New message" }] },
  ],
];
test.each(cases)("the settings decide: %s", async (_, settings, expected) => {
  await using tcord = await TestApp.online({ settings });
  tcord.engine.receive(DIRECT, "2000", "secret");
  await settle();
  const { bells, engine } = tcord;
  expect({ bells, notified: engine.notified }).toEqual(expected as never);
});

test("without a desktop the bell rings, and that is said once", async () => {
  await using tcord = await TestApp.online();
  tcord.engine.noDesktop = true;
  tcord.engine.receive(DIRECT, "2000", "one");
  await tcord.shows("Desktop notifications do not work here");
  expect(tcord.bells).toBe(1);
  tcord.engine.noDesktop = false;
  tcord.engine.receive(DIRECT, "2001", "two");
  await tcord.until("the bell", () => tcord.bells === 2);
  expect(tcord.engine.notified).toEqual([]);
  // Whoever chooses it again wants another try.
  await tcord.app.change("notifications.alerts", "desktop");
  tcord.engine.receive(DIRECT, "2002", "three");
  await tcord.until("the notification", () => tcord.engine.notified.length === 1);
});

test("calls and other notices are told as sentences", async () => {
  const { alertText } = await import("../../../src/render/alert.ts");
  const { GLYPHS } = await import("../../../src/core/glyphs.ts");
  const friend = user(FRIEND);
  const options = { glyphs: GLYPHS.unicode, clock: "24h", now: 0, showText: true } as const;
  const group = channel("9", { kind: "groupDm", title: "Hikers" });
  const call = message("1", "9", friend, "", { kind: 3 });
  expect(alertText(call, group, { ...options, guild: null })).toEqual({
    title: "A Friend (Hikers)",
    body: "A Friend started a call.",
  });
  const long = message("2", "9", friend, `||${"secret ".repeat(200)}||`);
  const { body } = alertText(long, group, { ...options, guild: null });
  expect(body).not.toContain("secret");
  expect(Bun.stringWidth(body)).toBeLessThanOrEqual(240);
});
