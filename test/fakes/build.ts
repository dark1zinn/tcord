/** Complete data from a few fields. */
import type { ChannelItem } from "../../src/engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../../src/engine/generated/ChatMessage.ts";
import type { User } from "../../src/engine/generated/User.ts";
import * as world from "./world.ts";

export const user = (raw: { id: string; username: string; global_name?: string }): User => ({
  id: raw.id,
  username: raw.username,
  globalName: raw.global_name ?? null,
  avatar: null,
  avatarDecoration: null,
  bot: false,
});

export const channel = (id: string, fields: Partial<ChannelItem>): ChannelItem => ({
  id,
  kind: "text",
  name: null,
  title: fields.name ?? "",
  guildId: null,
  position: 0,
  parentId: null,
  lastMessageId: null,
  lastReadId: null,
  readable: true,
  topic: null,
  recipients: [],
  ownerId: null,
  threadMetadata: null,
  messageCount: null,
  joined: false,
  unread: false,
  mentions: 0,
  accessible: true,
  writable: true,
  ...fields,
});

export const message = (
  id: string,
  channelId: string,
  author: User,
  content: string,
  fields: Partial<ChatMessage> = {},
): ChatMessage => ({
  id,
  channelId,
  guildId: channelId === world.DIRECT ? null : world.GUILD.id,
  author,
  authorName: author.globalName ?? author.username,
  authorColor: null,
  member: null,
  content,
  names: [],
  timestamp: Date.UTC(2026, 0, 1),
  editedTimestamp: null,
  kind: 0,
  mentions: [],
  mentionRoleIds: [],
  mentionEveryone: false,
  mentionsMe: false,
  attachments: [],
  embeds: [],
  stickers: [],
  referenced: null,
  thread: null,
  nonce: null,
  state: "sent",
  ...fields,
});
