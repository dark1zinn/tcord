/** Muting and marking as read, for every pane and view that lists channels or servers. */
import { msg, t } from "../core/i18n.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { GuildItem } from "../engine/generated/GuildItem.ts";
import { dayAndTime } from "../render/time.ts";
import type { Host } from "./layer.ts";
import { Confirm, Menu, type MenuItem } from "./menu.ts";
import { channelLabel, isThread } from "./parts.ts";

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/** Those that Discord offers. */
const DURATIONS: readonly (readonly [seconds: number, text: string])[] = [
  [15 * MINUTE, msg("For 15 minutes")],
  [HOUR, msg("For 1 hour")],
  [3 * HOUR, msg("For 3 hours")],
  [8 * HOUR, msg("For 8 hours")],
  [24 * HOUR, msg("For 24 hours")],
  [Infinity, msg("Until I turn it back on")],
];

/** More channels are not marked as read without asking. */
const ASK_ABOVE = 5;

interface MuteTarget {
  kind: "server" | "channel";
  id: string;
  name: string;
  /** Muted itself, not through what it is in. */
  muted: boolean;
  until: number | null;
}

function showMenu(host: Host, { kind, id, name, muted, until }: MuteTarget): void {
  const mute = async (seconds: number | null): Promise<void> => {
    if (!(await host.session.mute(kind, id, seconds))) return;
    const isOver = seconds === null;
    host.notify(
      isOver ? t("{name} is no longer muted.", { name }) : t("{name} is muted.", { name }),
      "info",
    );
  };
  const items: MenuItem[] = DURATIONS.map(([seconds, text]) => ({
    text: t(text),
    run: () => void mute(seconds),
  }));
  if (muted) {
    const { time_format } = host.settings.appearance;
    const time = until === null ? "" : dayAndTime(until, Date.now(), time_format);
    const note = time && t("muted until {time}", { time });
    items.unshift({ text: t("End the mute"), note, run: () => void mute(null) });
  }
  host.push(new Menu(host, t("Mute {name}", { name }), items));
}

export const muteServer = (host: Host, { id, name, muted, mutedUntil }: GuildItem): void =>
  showMenu(host, { kind: "server", id, name, muted, until: mutedUntil });

export function muteChannel(host: Host, item: ChannelItem): void {
  const name = item.kind === "category" ? item.title : channelLabel(item);
  const { id, mutedHere: muted, mutedUntil: until } = item;
  showMenu(host, { kind: "channel", id, name, muted, until });
}

/** Mark whatever is unread among `items`, muted channels too. */
export function markRead(host: Host, items: readonly ChannelItem[]): void {
  const unread = items
    .filter((item) => item.unread || item.mentions > 0)
    // The user does not follow the others, so nobody sees whether they are read.
    .filter(({ kind, joined }) => joined || !isThread(kind))
    .map(({ id }) => id);
  if (unread.length === 0) return host.notify(t("Everything here is read."), "info");
  if (unread.length <= ASK_ABOVE) return host.session.markAllRead(unread);
  host.push(
    new Confirm(host, {
      title: t("Mark {n} channels as read?", { n: unread.length }),
      text: t("This cannot be undone."),
      yes: t("Mark as read"),
      run: () => host.session.markAllRead(unread),
    }),
  );
}
