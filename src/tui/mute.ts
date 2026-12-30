/** The menu that mutes a server, channel, conversation or thread, with the durations of Discord. */
import { msg, t } from "../core/i18n.ts";
import { dayAndTime } from "../render/time.ts";
import type { Host } from "./layer.ts";
import { Menu, type MenuItem } from "./menu.ts";

const MINUTE = 60;
const HOUR = 60 * MINUTE;

const DURATIONS: readonly (readonly [seconds: number, text: string])[] = [
  [15 * MINUTE, msg("For 15 minutes")],
  [HOUR, msg("For 1 hour")],
  [3 * HOUR, msg("For 3 hours")],
  [8 * HOUR, msg("For 8 hours")],
  [24 * HOUR, msg("For 24 hours")],
  [Infinity, msg("Until I turn it back on")],
];

export interface MuteTarget {
  kind: "server" | "channel";
  id: string;
  name: string;
  /** Muted itself, not through what it is in. */
  muted: boolean;
  until: number | null;
}

export function muteMenu(host: Host, { kind, id, name, muted, until }: MuteTarget): Menu {
  const mute = async (seconds: number | null): Promise<void> => {
    if (!(await host.session.mute(kind, id, seconds))) return;
    const isMuted = seconds !== null;
    host.notify(
      isMuted ? t("{name} is muted.", { name }) : t("{name} is no longer muted.", { name }),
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
  return new Menu(host, t("Mute {name}", { name }), items);
}
