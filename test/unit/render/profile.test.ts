import { expect, test } from "bun:test";
import { GLYPHS } from "../../../src/core/glyphs.ts";
import type { ProfileView } from "../../../src/engine/generated/ProfileView.ts";
import { lineWidth, plainText } from "../../../src/render/line.ts";
import type { MessageOptions } from "../../../src/render/page.ts";
import { profileRows } from "../../../src/render/profile.ts";
import { activity, user } from "../../fakes/build.ts";

const NOW = Date.UTC(2026, 0, 2, 12);
const options: MessageOptions = {
  width: 40,
  glyphs: GLYPHS.unicode,
  density: "cozy",
  timestamps: true,
  clock: "24h",
  now: NOW,
  background: "#101010",
  avatars: false,
  pictures: false,
  inline: false,
  cell: { width: 10, height: 20 },
  broken: () => false,
  reveal: false,
  guildId: "100",
  me: "1",
  retryHint: "",
  waitsUntil: null,
};
const profile: ProfileView = {
  user: user({ id: "2", username: "carla_dev" }),
  member: null,
  name: "Carla",
  color: 0x00ff00,
  roles: [
    { name: "Maintainer", color: 0x00ff00 },
    { name: "Reviewer", color: 0 },
  ],
  bio: "Rust, **terminals** and too much coffee.",
  pronouns: "she/her",
  tag: "TCRD",
  nameplate: null,
  badges: [],
  joinedAt: Date.UTC(2024, 2, 12, 12),
  mutualGuilds: ["Tcord Testers", "Rust Community"],
  mutualFriends: 1,
};
const text = (rows: ReturnType<typeof profileRows>): string[] =>
  rows.map(({ spans }) => plainText(spans).trimEnd());

test("a card tells who somebody is and what they do", () => {
  const song = activity({
    kind: "listening",
    name: "Spotify",
    details: "Night Drive",
    state: "One; Two",
    startedAt: NOW - 134_000,
    endsAt: NOW - 134_000 + 245_000,
  });
  const custom = activity({
    kind: "custom",
    name: "Custom Status",
    state: "busy",
    emoji: { id: null, name: "☕", animated: false },
  });
  const game = activity({ startedAt: NOW - 3_905_000 });
  const presence = { status: "dnd" as const, activities: [custom, song, game] };
  expect(text(profileRows(profile, presence, options))).toEqual([
    "Carla [TCRD]",
    "@carla_dev · she/her",
    "⊖ do not disturb",
    "☕ busy",
    "In this server since 2024-03-12",
    "On Discord since 2015-01-01",
    "",
    "Listening to Spotify",
    "Night Drive",
    "One, Two",
    "2:14 of 4:05",
    "",
    "Playing Chess",
    "for 1:05:05",
    "",
    "About",
    "Rust, terminals and too much coffee.",
    "",
    "Roles",
    "• Maintainer  • Reviewer",
    "",
    "In common: Tcord Testers, Rust Community",
    "1 friend in common",
  ]);
});

test("a nameplate colours the whole line, and an unknown one nothing", () => {
  const nameOf = (nameplate: string) =>
    profileRows({ ...profile, nameplate }, null, options)[0]?.spans ?? [];
  expect(lineWidth(nameOf("lemon"))).toBe(40);
  expect(nameOf("lemon").every(({ bg, fg }) => bg === "#f2ca1b" && fg === "#000000")).toBe(true);
  expect(nameOf("constructor").some(({ bg }) => bg)).toBe(false);
});

test("the picture stands beside the text, and nothing is wider than the card", () => {
  const wide = profileRows(
    { ...profile, name: "N".repeat(80), bio: "word ".repeat(40) },
    { status: "online", activities: [activity({ name: "G".repeat(90) })] },
    { ...options, avatars: true },
  );
  expect(wide.slice(0, 6).every(({ pictures }) => pictures?.length === 1)).toBe(true);
  expect(Math.max(...wide.map(({ spans }) => lineWidth(spans)))).toBeLessThanOrEqual(40);
});
