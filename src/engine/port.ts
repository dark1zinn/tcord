/** What the app can ask of the engine. `client.ts` answers with Rust, `test/fakes/engine.ts` in tests. */
import type { AuthSnapshot } from "./generated/AuthSnapshot.ts";
import type { Change } from "./generated/Change.ts";
import type { ChannelItem } from "./generated/ChannelItem.ts";
import type { Clipboard } from "./generated/Clipboard.ts";
import type { Emoji } from "./generated/Emoji.ts";
import type { EmojiGroup } from "./generated/EmojiGroup.ts";
import type { ErrorCode } from "./generated/ErrorCode.ts";
import type { ErrorReport } from "./generated/ErrorReport.ts";
import type { FoundView } from "./generated/FoundView.ts";
import type { GuildItem } from "./generated/GuildItem.ts";
import type { HistoryView } from "./generated/HistoryView.ts";
import type { ImageRequest } from "./generated/ImageRequest.ts";
import type { MemberListView } from "./generated/MemberListView.ts";
import type { Mentionable } from "./generated/Mentionable.ts";
import type { MfaMethod } from "./generated/MfaMethod.ts";
import type { OutgoingFile } from "./generated/OutgoingFile.ts";
import type { PinsView } from "./generated/PinsView.ts";
import type { Presence } from "./generated/Presence.ts";
import type { ProfileView } from "./generated/ProfileView.ts";
import type { SearchRequest } from "./generated/SearchRequest.ts";
import type { ThreadsLoaded } from "./generated/ThreadsLoaded.ts";
import type { TypingUser } from "./generated/TypingUser.ts";
import type { Unsent } from "./generated/Unsent.ts";
import type { User } from "./generated/User.ts";

/**
 * Which part of a channel to fetch: `older` and `newer` continue what is there, the others take its
 * place.
 */
export type HistoryPage = "newest" | "older" | "newer" | { around: string };

/** The only error the engine's calls throw or reject with. */
export class EngineError extends Error {
  override readonly name = "EngineError";
  readonly report: ErrorReport;

  constructor(report: ErrorReport) {
    super(report.message);
    this.report = report;
  }

  get code(): ErrorCode {
    return this.report.code;
  }
}

export interface ImageFrame {
  /** Rows of RGBA bytes. */
  rgba: Uint8Array;
  /** How long it stays on screen; 0 for a still picture. */
  milliseconds: number;
}

export interface PreparedImage {
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  /** At least one, all of the same size. */
  frames: ImageFrame[];
}

/**
 * The engine owns the chat data. Reading is instant; actions return a promise, and what they
 * change arrives through `subscribe`, like everything that happens on Discord.
 */
export interface EnginePort {
  /** Receive every batch of changes from now on. Returns a function that ends this. */
  subscribe(listener: (changes: Change[]) => void): () => void;
  /** End the connection and every running call, which rejects with `cancelled`. */
  close(): void;

  auth(): AuthSnapshot;
  /** Log in with the session kept in the system keyring, if there is one. */
  resume(): Promise<AuthSnapshot>;
  /** A refused login is not an error: see `failure` in the answer. */
  loginPassword(login: string, password: string): Promise<AuthSnapshot>;
  submitMfa(method: MfaMethod, code: string): Promise<AuthSnapshot>;
  /** Returns the phone number the code went to, as far as Discord shows it. */
  sendMfaSms(): Promise<string | null>;
  /** Progress arrives as `auth` changes. */
  startQr(): Promise<AuthSnapshot>;
  cancelQr(): void;
  setRememberSession(remember: boolean): Promise<AuthSnapshot>;
  logout(): Promise<AuthSnapshot>;
  /** Connect to the gateway and fill the chat data. Later drops are repaired by the engine. */
  connect(): Promise<void>;
  /** Give up the connection, or the attempt to connect, and stay logged in. */
  disconnect(): void;

  /** The signed-in user, once connected. */
  me(): User | null;
  guilds(): GuildItem[];
  /** Channels and threads in display order. */
  guildChannels(guildId: string): ChannelItem[];
  /** Direct messages, most recent first. */
  privateChannels(): ChannelItem[];
  /** Everything unread or with mentions, direct messages first, then server by server. */
  unreadChannels(): ChannelItem[];
  channel(channelId: string): ChannelItem | null;
  history(channelId: string): HistoryView;
  typingUsers(channelId: string): TypingUser[];
  /** The servers' emoji the user may use in a channel, its own server first. */
  emojis(channelId: string): EmojiGroup[];
  /** Whom a message in a channel can mention, by a part of the name; the best match first. */
  mentionables(channelId: string, query: string): Mentionable[];
  /** Ask Discord for more members whose name starts like that. They arrive as `members` changes. */
  findMembers(channelId: string, query: string): void;
  /** What mentioned the user in servers in the last days; empty before `loadMentions`. */
  mentions(): HistoryView;

  /** Say which channel is on screen. */
  open(channelIds: readonly string[]): void;
  /** Fetch a page of a channel's messages, the newest one unless told otherwise. */
  loadHistory(channelId: string, page?: HistoryPage): Promise<void>;
  /**
   * Search through Discord, or with `more` fetch the next page of the last search. Rejects with
   * `notIndexed` while Discord prepares that. Until it answers, `found` has the results from the
   * copy on this computer, if there is one.
   */
  search(request: SearchRequest, more?: boolean): Promise<void>;
  /** Keep a copy of loaded messages on this computer for searching, or delete the one there is. */
  keepMessages(keep: boolean): void;
  /** What the last search found. */
  found(): FoundView;
  /** The pinned messages of a channel, as far as they were fetched. */
  pins(channelId: string): PinsView;
  /** Fetch the pinned messages, or with `older` the ones after those already here. */
  loadPins(channelId: string, older?: boolean): Promise<void>;
  /** Rows of the list of members beside a channel. */
  memberList(channelId: string, start: number, count: number): MemberListView;
  /** Say which rows of that list are on screen: only those are fetched. Null for none. */
  watchMembers(channelId: string | null, first: number, last: number): void;
  /** Whether somebody is there, and what they do; offline when Discord did not say. */
  presence(userId: string): Presence;
  /** What is known about somebody without asking Discord. */
  person(userId: string, guildId: string | null): ProfileView | null;
  /** Ask Discord about somebody, in general or in a server. */
  loadProfile(userId: string, guildId: string | null): Promise<ProfileView>;
  /** Pin a message, or take it off. Everybody in the channel sees that. */
  pin(channelId: string, messageId: string, pinned: boolean): Promise<void>;
  /** Replace the user's votes in a poll; none takes them back. */
  vote(channelId: string, messageId: string, answers: readonly number[]): Promise<void>;
  /**
   * Use a button of an app, or choose `values` in a menu. Rejects with `appFailed` when the app did
   * not answer, and with `needsForm` when it wants a form to be filled in.
   */
  interact(
    channelId: string,
    messageId: string,
    customId: string,
    values: readonly string[],
  ): Promise<void>;
  /** Fetch the newest mentions, or with `older` the ones before those already here. */
  loadMentions(older?: boolean): Promise<void>;
  loadThreads(channelId: string, archived: boolean, offset: number): Promise<ThreadsLoaded>;
  /**
   * The message shows up at once as pending, while its files are uploaded. When this rejects it
   * stays as failed. Only a missing file or an unknown `replyTo` rejects before.
   */
  send(
    channelId: string,
    content: string,
    replyTo?: string,
    files?: readonly OutgoingFile[],
  ): Promise<void>;
  /** The messages Discord does not have, oldest first: failed or on their way. */
  unsent(): Unsent[];
  /** Send a failed message again. */
  retry(nonce: string): Promise<void>;
  /** Drop a failed message. One whose files are on their way stops and counts as failed. */
  discard(nonce: string): void;
  edit(channelId: string, messageId: string, content: string): Promise<void>;
  delete(channelId: string, messageId: string): Promise<void>;
  /**
   * React to a message (`added`), or take that back. It shows at once, and is undone when this
   * rejects.
   */
  react(channelId: string, messageId: string, emoji: Emoji, added: boolean): Promise<void>;
  /** Everything up to `messageId` was seen. */
  markRead(channelId: string, messageId: string): Promise<void>;
  /** Everything in these channels was seen. */
  markAllRead(channelIds: string[]): Promise<void>;
  /** Count `messageId` and everything after it as unread again. */
  markUnread(channelId: string, messageId: string): Promise<void>;
  /**
   * Mute a server for some seconds, or with `Infinity` until the user ends it. Null ends it. It
   * applies in every Discord app.
   */
  muteGuild(guildId: string, seconds: number | null): Promise<void>;
  /** Like `muteGuild` for a channel, category, conversation or joined thread. */
  muteChannel(channelId: string, seconds: number | null): Promise<void>;
  /** Tell others that the user is typing. */
  typing(channelId: string): Promise<void>;
  /**
   * Show a notification on the desktop, instead of the last one with the same `key`. Rejects with
   * `desktop` when there is no desktop to show it.
   */
  notify(key: string, title: string, body: string): Promise<void>;
  /** What the desktop's clipboard holds. A picture is written to the new file `picture`. */
  clipboard(picture: string): Promise<Clipboard>;
  prepareImage(request: ImageRequest): Promise<PreparedImage>;
}
