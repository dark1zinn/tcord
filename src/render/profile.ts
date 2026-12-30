/** A person as rows of text: who they are, whether they are there, and what they tell. */
import { fromNumber, type Hex, inkOn, readable } from "../core/color.ts";
import type { Glyphs } from "../core/glyphs.ts";
import { t, tn } from "../core/i18n.ts";
import { truncate, width } from "../core/text.ts";
import type { Activity } from "../engine/generated/Activity.ts";
import type { Presence } from "../engine/generated/Presence.ts";
import type { ProfileView } from "../engine/generated/ProfileView.ts";
import type { Status } from "../engine/generated/Status.ts";
import * as cdn from "./cdn.ts";
import { duration } from "./files.ts";
import type { Line, Picture, Row, Span, Token } from "./line.ts";
import { indented, Page, type MessageOptions, pictureRows, textRow } from "./page.ts";
import type { TextLine } from "./markdown.ts";
import { dayLabel, timeOf } from "./time.ts";

const AVATAR = { cols: 12, rows: 6 };

/** Close to what Discord paints behind names. */
const NAMEPLATES = new Map<string, Hex>(
  Object.entries({
    crimson: "#8f0a12",
    berry: "#8a3b96",
    sky: "#0a7eb3",
    teal: "#0b625f",
    forest: "#2f5209",
    bubble_gum: "#d6409a",
    violet: "#7012c2",
    cobalt: "#0a34bd",
    clover: "#0a7a24",
    lemon: "#f2ca1b",
    white: "#f5f5f5",
  } as const),
);

const STATUS: Record<Status, { glyph: keyof Glyphs; color: Token }> = {
  online: { glyph: "online", color: "success" },
  idle: { glyph: "idle", color: "mention" },
  dnd: { glyph: "busy", color: "error" },
  offline: { glyph: "offline", color: "muted" },
};

export const statusMark = (status: Status, glyphs: Glyphs): Span => ({
  text: glyphs[STATUS[status].glyph],
  fg: STATUS[status].color,
});

export function statusText(status: Status): string {
  switch (status) {
    case "online":
      return t("online");
    case "idle":
      return t("idle");
    case "dnd":
      return t("do not disturb");
    case "offline":
      return t("offline");
  }
}

/** What somebody does, in a few words. */
export function activityText({ kind, name, details, state, emoji }: Activity): string {
  switch (kind) {
    case "playing":
      return t("Playing {name}", { name });
    case "streaming":
      return t("Streaming {name}", { name: details ?? name });
    case "listening":
      return t("Listening to {name}", { name });
    case "watching":
      return t("Watching {name}", { name });
    case "competing":
      return t("Competing in {name}", { name });
    case "custom": {
      const mark = emoji?.id === null ? emoji.name : emoji && `:${emoji.name}:`;
      return [mark, state].filter(Boolean).join(" ");
    }
  }
}

/** How long it goes on, or how far a song is. */
function progress({ startedAt, endsAt }: Activity, now: number): string | null {
  if (startedAt === null || startedAt > now) return null;
  const past = duration((now - startedAt) / 1000);
  if (endsAt === null) return t("for {time}", { time: past });
  const whole = duration((endsAt - startedAt) / 1000);
  return now < endsAt ? t("{time} of {whole}", { time: past, whole }) : null;
}

/** Whether what is shown changes every second. */
export const isRunning = (presence: Presence | null): boolean =>
  presence?.activities.some(({ kind, startedAt }) => kind !== "custom" && startedAt !== null) ??
  false;

export function profileRows(
  profile: ProfileView,
  presence: Presence | null,
  options: MessageOptions,
): Row[] {
  const page = new Page(options, options.width, []);
  const blocks = [
    ...head(profile, presence, page),
    ...activities(presence, page),
    about(profile, page),
    roles(profile, page),
    common(profile, page),
  ];
  return blocks
    .filter((rows) => rows.length > 0)
    .flatMap((rows, index) => (index === 0 ? rows : [textRow(), ...rows]));
}

function head(profile: ProfileView, presence: Presence | null, page: Page): Row[][] {
  const { user, member, joinedAt, pronouns } = profile;
  const { options } = page;
  const withPicture = options.avatars && page.width >= 3 * AVATAR.cols;
  const text = withPicture ? page.narrower(AVATAR.cols + 2) : page;
  const rows = [
    nameRow(profile, text),
    ...text.flow([
      [{ text: `@${user.username}`, fg: "muted" }],
      ...(pronouns
        ? [[{ text: `${options.glyphs.separator} ${pronouns}`, fg: "muted" }] as Line]
        : []),
      ...(user.bot
        ? [[{ text: `${options.glyphs.separator} ${t("bot")}`, fg: "muted" }] as Line]
        : []),
    ]),
  ];
  if (presence) {
    rows.push(
      textRow(statusMark(presence.status, options.glyphs), {
        text: ` ${statusText(presence.status)}`,
      }),
    );
    for (const own of presence.activities.filter(({ kind }) => kind === "custom")) {
      rows.push(...text.layout([{ spans: [{ text: activityText(own) }], first: [], rest: [] }]));
    }
  }
  const day = (time: number): string => dayLabel(time, options.now);
  const dates = [t("On Discord since {day}", { day: day(timeOf(user.id)) })];
  if (joinedAt !== null) dates.unshift(t("In this server since {day}", { day: day(joinedAt) }));
  rows.push(...text.layout(dates.map(quiet)));
  if (!withPicture) return [rows];
  while (rows.length < AVATAR.rows) rows.push(textRow());
  const { cell } = options;
  const pixels = Math.max(AVATAR.cols * cell.width, AVATAR.rows * cell.height);
  const picture: Picture = {
    ...cdn.avatar(user, member, options.guildId, pixels),
    ...AVATAR,
    fit: "cover",
    ...(user.avatarDecoration && { decoration: cdn.avatarDecoration(user.avatarDecoration) }),
  };
  const beside = indented(rows, { text: " ".repeat(AVATAR.cols + 2) });
  pictureRows(picture).forEach(({ pictures = [] }, row) => {
    beside[row] = { ...(beside[row] ?? textRow()), pictures };
  });
  return [beside];
}

/** The name with the tag of a server, on the colour of the nameplate. */
function nameRow({ name, tag, color, nameplate }: ProfileView, page: Page): Row {
  const plate = nameplate === null ? undefined : NAMEPLATES.get(nameplate);
  const worn = tag ? ` [${tag}]` : "";
  const shown = truncate(name, page.width - width(worn) - 2);
  if (plate) {
    const style = { bg: plate, fg: inkOn(plate) };
    const rest = " ".repeat(Math.max(0, page.width - width(shown) - width(worn) - 1));
    return textRow({ ...style, text: ` ${shown}`, bold: true }, { ...style, text: worn + rest });
  }
  const fg = color ? readable(fromNumber(color), page.options.background) : ("text" as const);
  return textRow({ text: shown, fg, bold: true }, { text: worn, fg: "accent" });
}

function activities(presence: Presence | null, page: Page): Row[][] {
  const { now } = page.options;
  return (presence?.activities ?? [])
    .filter(({ kind }) => kind !== "custom")
    .map((activity) => {
      const { kind, details, state } = activity;
      // A song's artists come separated like this.
      const by = kind === "listening" ? state?.replaceAll("; ", ", ") : state;
      const lines = [kind === "streaming" ? null : details, by, progress(activity, now)];
      return [
        heading(truncate(activityText(activity), page.width)),
        ...lines
          .filter((line) => line !== null && line !== undefined)
          .map((line) => textRow({ text: truncate(line, page.width) })),
      ];
    });
}

const quiet = (text: string): TextLine => ({ spans: [{ text, fg: "muted" }], first: [], rest: [] });

const heading = (text: string): Row => textRow({ text, bold: true });

const about = ({ bio }: ProfileView, page: Page): Row[] =>
  bio ? [heading(t("About")), ...page.text(bio)] : [];

function roles({ roles: worn }: ProfileView, page: Page): Row[] {
  if (worn.length === 0) return [];
  const { glyphs, background } = page.options;
  const pieces = worn.map(({ name, color }): Line => [
    {
      text: `${glyphs.bullet} ${name} `,
      fg: color ? readable(fromNumber(color), background) : "text",
    },
  ]);
  return [heading(t("Roles")), ...page.flow(pieces)];
}

function common({ mutualGuilds, mutualFriends, badges }: ProfileView, page: Page): Row[] {
  const lines = [
    mutualGuilds.length > 0 && t("In common: {servers}", { servers: mutualGuilds.join(", ") }),
    mutualFriends > 0 && tn("{n} friend in common", "{n} friends in common", mutualFriends),
    badges.length > 0 && t("Badges: {badges}", { badges: badges.join(", ") }),
  ];
  return page.layout(lines.filter((line) => line !== false).map(quiet));
}
