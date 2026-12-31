/** Small things that several panes and popups draw the same way. */
import type { Glyphs } from "../core/glyphs.ts";
import { t } from "../core/i18n.ts";
import { truncate, width } from "../core/text.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { ChannelKind } from "../engine/generated/ChannelKind.ts";
import type { Emoji } from "../engine/generated/Emoji.ts";
import * as cdn from "../render/cdn.ts";
import type { Color, Row, Target } from "../render/line.ts";
import type { MessageOptions } from "../render/page.ts";
import type { Canvas, Rect } from "./canvas.ts";
import type { Host } from "./layer.ts";

/** The line on top of a pane; heavy and coloured for the one with the keyboard. */
export function paintTitle(
  canvas: Canvas,
  rect: Rect,
  title: string,
  focused: boolean,
  { about = "", right = "" } = {},
): void {
  const { x, y, w } = rect;
  const { glyphs } = canvas;
  canvas.rule(x, y, w, focused ? glyphs.heavyLine : glyphs.line, focused ? "accent" : "border");
  const end = right
    ? canvas.textRight(x + w - 2, y, ` ${right} `, "mention", { bold: true })
    : x + w;
  const room = end - x - 5;
  const name = truncate(title, room);
  const used = canvas.text(x + 1, y, ` ${name} `, focused ? "accent" : "text", { bold: true });
  const left = room - used;
  if (about && left > 8) canvas.text(x + 1 + used, y, ` ${truncate(about, left)} `, "muted");
}

/** Marks the row that keys act on; quiet in panes without the keyboard. */
export function paintMarker(canvas: Canvas, rect: Rect, focused: boolean): void {
  if (focused) canvas.fill(rect, "selection");
  for (let row = 0; row < rect.h; row++) {
    canvas.text(rect.x, rect.y + row, canvas.glyphs.marker, focused ? "accent" : "muted");
  }
}

/** `@3` for mentions, a dot for other news, in three cells. */
export function paintBadge(
  canvas: Canvas,
  x: number,
  y: number,
  { mentions, unread }: { mentions: number; unread: boolean },
): void {
  if (mentions > 0) canvas.text(x, y, badge(mentions), "mention", { bold: true });
  else if (unread) canvas.text(x, y, canvas.glyphs.unread, "text", { bold: true });
}

export const badge = (mentions: number): string => `@${Math.min(mentions, 99)}`;

/** The first row to show of a list so that `cursor` is visible, moving as little as possible. */
export function scrollTo(top: number, cursor: number, count: number, height: number): number {
  const margin = height > 4 ? 1 : 0;
  const lowest = cursor - height + 1 + margin;
  const wanted = Math.max(lowest, Math.min(top, cursor - margin));
  return Math.max(0, Math.min(wanted, count - height));
}

const PICTURE = { cols: 2, rows: 1 };

/** Returns the cells it takes: always the same, so that names beside it stand in a column. */
export function paintEmoji(
  canvas: Canvas,
  { pictures, settings }: Host,
  x: number,
  y: number,
  { id, name, animated }: Emoji,
): number {
  if (id === null) canvas.text(x, y, name, "text");
  else if (pictures.protocol === "kitty" && settings.appearance.show_images) {
    const remote = cdn.emoji(id, animated, 2 * pictures.cell.width);
    pictures.draw(canvas, { ...remote, ...PICTURE, fit: "contain" }, 0, x, y);
  } else canvas.text(x, y, "::", "muted");
  return PICTURE.cols;
}

export const isThread = (kind: ChannelKind): boolean =>
  kind === "publicThread" || kind === "privateThread" || kind === "announcementThread";

export const isForum = (kind: ChannelKind): boolean => kind === "forum" || kind === "media";

const ICONS: Record<ChannelKind, keyof Glyphs> = {
  text: "text",
  dm: "text",
  groupDm: "text",
  voice: "voice",
  stage: "voice",
  announcement: "announcement",
  forum: "forum",
  media: "forum",
  publicThread: "thread",
  privateThread: "thread",
  announcementThread: "thread",
  category: "expanded",
  other: "text",
};

export const channelIcon = (item: ChannelItem, glyphs: Glyphs): string =>
  item.accessible ? glyphs[ICONS[item.kind]] : glyphs.locked;

/** How a channel is called in a sentence: `#general`, or the people of a direct message. */
export function channelLabel(item: ChannelItem): string {
  const title = item.title || t("Unnamed conversation");
  return item.guildId === null || isThread(item.kind) ? title : `#${title}`;
}

/** How messages and profiles are written in `columns` cells. */
export function textOptions(host: Host, canvas: Canvas, columns: number): MessageOptions {
  const { settings, pictures, keys, session } = host;
  const { appearance } = settings;
  const { protocol } = pictures;
  const key = (id: "message.retry" | "message.delete"): string => keys.keymap.hint(id, "messages");
  return {
    width: columns,
    glyphs: canvas.glyphs,
    density: appearance.message_density,
    timestamps: appearance.show_timestamps,
    clock: appearance.time_format,
    now: Date.now(),
    background: canvas.theme.background,
    // A few half blocks do not make a face.
    avatars: appearance.show_avatars && protocol === "kitty",
    pictures: appearance.show_images && protocol !== "off",
    inline: appearance.show_images && protocol === "kitty",
    cell: pictures.cell,
    broken: pictures.broken,
    reveal: false,
    waitsUntil: null,
    guildId: session.main.channel?.guildId ?? null,
    me: session.connection.auth.user?.id ?? null,
    retryHint: t("{retry} tries again, {discard} discards it.", {
      retry: key("message.retry"),
      discard: key("message.delete"),
    }),
  };
}

interface SpanOptions {
  /** For text without a colour of its own. */
  base?: Color;
  /** Milliseconds since moving pictures began to; null while they stand still. */
  playing?: number | null;
  /** A click on something that is not a link. */
  follow?(target: Target): void;
}

/** A row of formatted text with its pictures and links. */
export function paintSpans(
  canvas: Canvas,
  host: Host,
  row: Row,
  x: number,
  y: number,
  { base = "text", playing = null, follow }: SpanOptions = {},
): void {
  canvas.line(x, y, row.spans, base);
  for (const part of row.pictures ?? []) {
    host.pictures.draw(canvas, part.picture, part.row, x + part.x, y, playing);
    const { link, cols } = part.picture;
    if (link) paintLink(canvas, host, { x: x + part.x, y, w: cols, h: 1 }, link);
  }
  let column = x;
  for (const span of row.spans) {
    if (span.picture) host.pictures.draw(canvas, span.picture, 0, column, y, playing);
    const { link, target } = span;
    const rect = { x: column, y, w: width(span.text), h: 1 };
    if (link) paintLink(canvas, host, rect, link);
    else if (target && follow) canvas.hit({ rect, click: () => follow(target) });
    column += rect.w;
  }
}

/** The address is shown before the click: the text can say something else. */
function paintLink(canvas: Canvas, host: Host, rect: Rect, link: string): void {
  if (canvas.isOver(rect)) canvas.tip = link;
  canvas.hit({ rect, click: () => host.openUrl(link) });
}
