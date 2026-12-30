/** The words of a notification. */
import { t } from "../core/i18n.ts";
import { truncate } from "../core/text.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../engine/generated/ChatMessage.ts";
import type { MarkdownOptions } from "./markdown.ts";
import { quoteOf } from "./message.ts";
import { noticeText } from "./notice.ts";

/** Longer texts are cut; the desktop shows a few lines at most. */
const MOST = 240;

export interface AlertOptions extends Omit<MarkdownOptions, "names"> {
  /** Show what the message says. */
  showText: boolean;
  /** Name of the channel's server. */
  guild: string | null;
}

export function alertText(
  message: ChatMessage,
  { guildId, kind, title }: ChannelItem,
  { showText, guild, ...options }: AlertOptions,
): { title: string; body: string } {
  const { authorName, names } = message;
  const place = guild === null ? `#${title}` : `#${title}, ${guild}`;
  const where = guildId !== null ? place : kind === "groupDm" ? title : null;
  const heading = where === null ? authorName : `${authorName} (${where})`;
  if (!showText) {
    return { title: heading, body: guildId === null ? t("New message") : t("You were mentioned") };
  }
  const text = noticeText(message, options) ?? quoteOf(message, { ...options, names });
  return { title: heading, body: truncate(text || t("(no text)"), MOST) };
}
