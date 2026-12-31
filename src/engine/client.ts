/** The engine written in Rust, behind the app's interface. */
import type { AuthSnapshot } from "./generated/AuthSnapshot.ts";
import type { Change } from "./generated/Change.ts";
import type { ChannelItem } from "./generated/ChannelItem.ts";
import type { Clipboard } from "./generated/Clipboard.ts";
import type { Emoji } from "./generated/Emoji.ts";
import type { EmojiGroup } from "./generated/EmojiGroup.ts";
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
import { native, type NativeEngine } from "./native.ts";
import { EngineError, type EnginePort, type PreparedImage, type HistoryPage } from "./port.ts";

export interface EngineOptions {
  /** Addresses other than Discord's own: https and wss, or this machine. */
  apiBase?: string;
  gatewayUrl?: string;
  remoteAuthUrl?: string;
  /** Keep the login in memory instead of the system keyring. */
  memoryStore?: boolean;
  /** Such as `en-US`. */
  locale?: string;
  /** Where downloaded pictures are kept; without it they are not. */
  cacheDir?: string;
  /** For the copy of messages; deleted at the end of a session. */
  messagesFile?: string;
  logFile?: string;
  logLevel?: "error" | "warn" | "info" | "debug" | "trace";
}

const decoder = new TextDecoder();

/** Both sides come from one build, so the types are trusted. */
function read<T>(json: Uint8Array): T {
  return JSON.parse(decoder.decode(json)) as T;
}

/** The bridge puts an `ErrorReport` into the message of its errors. */
function toEngineError(error: unknown): EngineError {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const report = JSON.parse(message) as ErrorReport | null;
    if (report?.code) return new EngineError(report);
  } catch {
    // Not from the engine: a wrong argument type, for example.
  }
  return new EngineError({
    code: "internal",
    message,
    retryAfter: null,
    status: null,
    discordCode: null,
  });
}

function now<T>(call: () => T): T {
  try {
    return call();
  } catch (error) {
    throw toEngineError(error);
  }
}

async function later<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw toEngineError(error);
  }
}

/** Discord writes a mute without an end as -1. */
const toWindow = (seconds: number | null): number | null => (seconds === Infinity ? -1 : seconds);

class Client implements EnginePort {
  readonly #native: NativeEngine;
  readonly #listeners = new Set<(changes: Change[]) => void>();

  constructor(options: EngineOptions) {
    this.#native = now(() => new native.Engine(JSON.stringify(options)));
    this.#native.onChanges((json) => {
      const changes = read<Change[]>(json);
      for (const listener of this.#listeners) {
        try {
          listener(changes);
        } catch (error) {
          // A bug in one listener must not keep the others from hearing about the change.
          queueMicrotask(() => {
            throw error;
          });
        }
      }
    });
  }

  subscribe(listener: (changes: Change[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    now(() => this.#native.close());
  }

  #read<T>(call: () => Uint8Array): T {
    return read(now(call));
  }

  async #ask<T>(call: () => Promise<Uint8Array>): Promise<T> {
    return read(await later(call));
  }

  auth(): AuthSnapshot {
    return this.#read(() => this.#native.auth());
  }

  resume(): Promise<AuthSnapshot> {
    return this.#ask(() => this.#native.resume());
  }

  loginPassword(login: string, password: string): Promise<AuthSnapshot> {
    return this.#ask(() => this.#native.loginPassword(login, password));
  }

  submitMfa(method: MfaMethod, code: string): Promise<AuthSnapshot> {
    return this.#ask(() => this.#native.submitMfa(method, code));
  }

  sendMfaSms(): Promise<string | null> {
    return this.#ask(() => this.#native.sendMfaSms());
  }

  startQr(): Promise<AuthSnapshot> {
    return this.#ask(() => this.#native.startQr());
  }

  cancelQr(): void {
    now(() => this.#native.cancelQr());
  }

  setRememberSession(remember: boolean): Promise<AuthSnapshot> {
    return this.#ask(() => this.#native.setRememberSession(remember));
  }

  logout(): Promise<AuthSnapshot> {
    return this.#ask(() => this.#native.logout());
  }

  connect(): Promise<void> {
    return later(() => this.#native.connect());
  }

  disconnect(): void {
    now(() => this.#native.disconnect());
  }

  me(): User | null {
    return this.#read(() => this.#native.me());
  }

  guilds(): GuildItem[] {
    return this.#read(() => this.#native.guilds());
  }

  guildChannels(guildId: string): ChannelItem[] {
    return this.#read(() => this.#native.guildChannels(guildId));
  }

  privateChannels(): ChannelItem[] {
    return this.#read(() => this.#native.privateChannels());
  }

  unreadChannels(): ChannelItem[] {
    return this.#read(() => this.#native.unreadChannels());
  }

  channel(channelId: string): ChannelItem | null {
    return this.#read(() => this.#native.channel(channelId));
  }

  history(channelId: string): HistoryView {
    return this.#read(() => this.#native.history(channelId));
  }

  typingUsers(channelId: string): TypingUser[] {
    return this.#read(() => this.#native.typingUsers(channelId));
  }

  mentions(): HistoryView {
    return this.#read(() => this.#native.mentions());
  }

  emojis(channelId: string): EmojiGroup[] {
    return this.#read(() => this.#native.emojis(channelId));
  }

  mentionables(channelId: string, query: string): Mentionable[] {
    return this.#read(() => this.#native.mentionables(channelId, query));
  }

  findMembers(channelId: string, query: string): void {
    now(() => this.#native.findMembers(channelId, query));
  }

  open(channelIds: readonly string[]): void {
    now(() => this.#native.open(channelIds));
  }

  loadHistory(channelId: string, page: HistoryPage = "newest"): Promise<void> {
    const [kind, around] = typeof page === "string" ? [page, null] : ["around", page.around];
    return later(() => this.#native.loadHistory(channelId, kind, around));
  }

  search(request: SearchRequest, more = false): Promise<void> {
    return later(() => this.#native.search(JSON.stringify(request), more));
  }

  keepMessages(keep: boolean): void {
    now(() => this.#native.keepMessages(keep));
  }

  found(): FoundView {
    return this.#read(() => this.#native.found());
  }

  pins(channelId: string): PinsView {
    return this.#read(() => this.#native.pins(channelId));
  }

  memberList(channelId: string, start: number, count: number): MemberListView {
    return this.#read(() => this.#native.memberList(channelId, start, count));
  }

  watchMembers(channelId: string | null, first: number, last: number): void {
    now(() => this.#native.watchMembers(channelId, first, last));
  }

  vote(channelId: string, messageId: string, answers: readonly number[]): Promise<void> {
    return later(() => this.#native.vote(channelId, messageId, answers));
  }

  interact(
    channelId: string,
    messageId: string,
    customId: string,
    values: readonly string[],
  ): Promise<void> {
    return later(() => this.#native.interact(channelId, messageId, customId, values));
  }

  presence(userId: string): Presence {
    return this.#read(() => this.#native.presence(userId));
  }

  person(userId: string, guildId: string | null): ProfileView | null {
    return this.#read(() => this.#native.person(userId, guildId));
  }

  loadProfile(userId: string, guildId: string | null): Promise<ProfileView> {
    return this.#ask(() => this.#native.loadProfile(userId, guildId));
  }

  loadPins(channelId: string, older = false): Promise<void> {
    return later(() => this.#native.loadPins(channelId, older));
  }

  pin(channelId: string, messageId: string, pinned: boolean): Promise<void> {
    return later(() => this.#native.pin(channelId, messageId, pinned));
  }

  loadMentions(older = false): Promise<void> {
    return later(() => this.#native.loadMentions(older));
  }

  loadThreads(channelId: string, archived: boolean, offset: number): Promise<ThreadsLoaded> {
    return this.#ask(() => this.#native.loadThreads(channelId, archived, offset));
  }

  send(
    channelId: string,
    content: string,
    replyTo?: string,
    files: readonly OutgoingFile[] = [],
  ): Promise<void> {
    const list = JSON.stringify(files);
    return later(() => this.#native.send(channelId, content, replyTo ?? null, list));
  }

  clipboard(picture: string): Promise<Clipboard> {
    return this.#ask(() => this.#native.clipboard(picture));
  }

  unsent(): Unsent[] {
    return this.#read(() => this.#native.unsent());
  }

  retry(nonce: string): Promise<void> {
    return later(() => this.#native.retry(nonce));
  }

  discard(nonce: string): void {
    now(() => this.#native.discard(nonce));
  }

  edit(channelId: string, messageId: string, content: string): Promise<void> {
    return later(() => this.#native.edit(channelId, messageId, content));
  }

  delete(channelId: string, messageId: string): Promise<void> {
    return later(() => this.#native.delete(channelId, messageId));
  }

  react(channelId: string, messageId: string, emoji: Emoji, added: boolean): Promise<void> {
    return later(() => this.#native.react(channelId, messageId, JSON.stringify(emoji), added));
  }

  markRead(channelId: string, messageId: string): Promise<void> {
    return later(() => this.#native.markRead(channelId, messageId));
  }

  markAllRead(channelIds: string[]): Promise<void> {
    return later(() => this.#native.markAllRead(channelIds));
  }

  markUnread(channelId: string, messageId: string): Promise<void> {
    return later(() => this.#native.markUnread(channelId, messageId));
  }

  muteGuild(guildId: string, seconds: number | null): Promise<void> {
    return later(() => this.#native.muteGuild(guildId, toWindow(seconds)));
  }

  muteChannel(channelId: string, seconds: number | null): Promise<void> {
    return later(() => this.#native.muteChannel(channelId, toWindow(seconds)));
  }

  typing(channelId: string): Promise<void> {
    return later(() => this.#native.typing(channelId));
  }

  notify(key: string, title: string, body: string): Promise<void> {
    return later(() => this.#native.notify(key, title, body));
  }

  prepareImage(request: ImageRequest): Promise<PreparedImage> {
    return later(() => this.#native.prepareImage(JSON.stringify(request)));
  }
}

export function openEngine(options: EngineOptions = {}): EnginePort {
  return new Client(options);
}
