/** Complete data from a few fields. */
import type { Activity } from "../../src/engine/generated/Activity.ts";
import type { Attachment } from "../../src/engine/generated/Attachment.ts";
import type { ChannelItem } from "../../src/engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../../src/engine/generated/ChatMessage.ts";
import type { Component } from "../../src/engine/generated/Component.ts";
import type { Embed } from "../../src/engine/generated/Embed.ts";
import type { Snapshot } from "../../src/engine/generated/Snapshot.ts";
import type { User } from "../../src/engine/generated/User.ts";
import * as world from "./world.ts";

type Button = Extract<Component, { type: "button" }>;
type Select = Extract<Component, { type: "menu" }>;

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
  quiet: false,
  muted: false,
  mutedHere: false,
  mutedUntil: null,
  accessible: true,
  writable: true,
  refusal: null,
  refusedUntil: null,
  slowmode: 0,
  nextMessageAt: null,
  reactable: true,
  pinnable: true,
  attachable: true,
  maxFileSize: 10 * 1024 * 1024,
  ...fields,
});

export const attachment = (filename: string, fields: Partial<Attachment> = {}): Attachment => ({
  filename,
  url: `https://cdn.discordapp.com/${encodeURIComponent(filename)}`,
  proxyUrl: null,
  size: 1,
  contentType: null,
  width: null,
  height: null,
  description: null,
  seconds: null,
  spoiler: false,
  ...fields,
});

export const embed = (fields: Partial<Embed>): Embed => ({
  kind: "rich",
  title: null,
  description: null,
  url: null,
  image: null,
  thumbnail: null,
  video: null,
  author: null,
  fields: [],
  footer: null,
  provider: null,
  color: null,
  timestamp: null,
  ...fields,
});

export const snapshot = (content: string, fields: Partial<Snapshot> = {}): Snapshot => ({
  content,
  timestamp: null,
  mentions: [],
  attachments: [],
  embeds: [],
  components: [],
  flags: 0,
  stickers: [],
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
  flags: 0,
  mentions: [],
  mentionRoleIds: [],
  mentionEveryone: false,
  mentionsMe: false,
  attachments: [],
  embeds: [],
  components: [],
  stickers: [],
  referenced: null,
  origin: null,
  snapshots: [],
  reactions: [],
  poll: null,
  call: null,
  subscription: null,
  productName: null,
  applicationName: null,
  thread: null,
  nonce: null,
  state: "sent",
  uploaded: null,
  pinned: false,
  ...fields,
});

export const button = (label: string, fields: Partial<Button> = {}): Button => ({
  type: "button",
  label,
  emoji: null,
  url: null,
  customId: label.toLowerCase(),
  disabled: false,
  ...fields,
});

export const select = (placeholder: string, fields: Partial<Select> = {}): Select => ({
  type: "menu",
  placeholder,
  customId: placeholder.toLowerCase(),
  kind: "options",
  options: [],
  min: 1,
  max: 1,
  disabled: false,
  ...fields,
});

export const activity = (fields: Partial<Activity>): Activity => ({
  kind: "playing",
  name: "Chess",
  details: null,
  state: null,
  emoji: null,
  startedAt: null,
  endsAt: null,
  ...fields,
});
