/** Loads the compiled bridge (crates/tcord-node). Nothing else may import it. */
import type { PreparedImage } from "./port.ts";

/** JSON in UTF-8. */
type Json = Uint8Array;

/** The class exported by crates/tcord-node/src/lib.rs. */
export interface NativeEngine {
  onChanges(receive: (changes: Json) => void): void;
  close(): void;
  auth(): Json;
  resume(): Promise<Json>;
  loginPassword(login: string, password: string): Promise<Json>;
  submitMfa(method: string, code: string): Promise<Json>;
  sendMfaSms(): Promise<Json>;
  startQr(): Promise<Json>;
  cancelQr(): void;
  setRememberSession(remember: boolean): Promise<Json>;
  logout(): Promise<Json>;
  connect(): Promise<void>;
  disconnect(): void;
  me(): Json;
  guilds(): Json;
  guildChannels(guildId: string): Json;
  privateChannels(): Json;
  unreadChannels(): Json;
  channel(channelId: string): Json;
  history(channelId: string): Json;
  typingUsers(channelId: string): Json;
  mentions(): Json;
  emojis(channelId: string): Json;
  mentionables(channelId: string, query: string): Json;
  findMembers(channelId: string, query: string): void;
  open(channelIds: readonly string[]): void;
  loadHistory(channelId: string, page: string, around: string | null): Promise<void>;
  search(request: string, more: boolean): Promise<void>;
  found(): Json;
  keepMessages(keep: boolean): void;
  memberList(channelId: string, start: number, count: number): Json;
  watchMembers(channelId: string | null, first: number, last: number): void;
  vote(channelId: string, messageId: string, answers: readonly number[]): Promise<void>;
  interact(
    channelId: string,
    messageId: string,
    customId: string,
    values: readonly string[],
  ): Promise<void>;
  presence(userId: string): Json;
  person(userId: string, guildId: string | null): Json;
  loadProfile(userId: string, guildId: string | null): Promise<Json>;
  pins(channelId: string): Json;
  loadPins(channelId: string, older: boolean): Promise<void>;
  pin(channelId: string, messageId: string, pinned: boolean): Promise<void>;
  loadMentions(older: boolean): Promise<void>;
  loadThreads(channelId: string, archived: boolean, offset: number): Promise<Json>;
  send(channelId: string, content: string, replyTo: string | null, files: string): Promise<void>;
  clipboard(picture: string): Promise<Json>;
  unsent(): Json;
  retry(nonce: string): Promise<void>;
  discard(nonce: string): void;
  edit(channelId: string, messageId: string, content: string): Promise<void>;
  delete(channelId: string, messageId: string): Promise<void>;
  react(channelId: string, messageId: string, emoji: string, added: boolean): Promise<void>;
  markRead(channelId: string, messageId: string): Promise<void>;
  markAllRead(channelIds: string[]): Promise<void>;
  markUnread(channelId: string, messageId: string): Promise<void>;
  muteGuild(guildId: string, seconds: number | null): Promise<void>;
  muteChannel(channelId: string, seconds: number | null): Promise<void>;
  typing(channelId: string): Promise<void>;
  notify(key: string, title: string, body: string): Promise<void>;
  prepareImage(request: string): Promise<PreparedImage>;
}

interface Native {
  Engine: new (options: string) => NativeEngine;
}

function load(): Native {
  try {
    // A literal path: the bundler puts the file into the executable.
    return require("../../build/tcord.node") as Native;
  } catch (cause) {
    // Bun explains what to do when the temporary folder forbids running the unpacked module.
    const { code, message } = cause as NodeJS.ErrnoException;
    const reason = code === "ERR_DLOPEN_FAILED" ? message : "run `bun run native` first";
    throw new Error(`Cannot load the engine: ${reason}`, { cause });
  }
}

export const native: Native = load();
