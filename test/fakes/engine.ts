/** An engine without Rust or network, for tests of the app. test/unit/engine keeps it honest. */
import { rm } from "node:fs/promises";
import type { AuthSnapshot } from "../../src/engine/generated/AuthSnapshot.ts";
import type { Change } from "../../src/engine/generated/Change.ts";
import type { ChannelItem } from "../../src/engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../../src/engine/generated/ChatMessage.ts";
import type { Emoji } from "../../src/engine/generated/Emoji.ts";
import type { EmojiGroup } from "../../src/engine/generated/EmojiGroup.ts";
import type { Clipboard } from "../../src/engine/generated/Clipboard.ts";
import type { ErrorCode } from "../../src/engine/generated/ErrorCode.ts";
import type { OutgoingFile } from "../../src/engine/generated/OutgoingFile.ts";
import type { FoundView } from "../../src/engine/generated/FoundView.ts";
import type { GuildItem } from "../../src/engine/generated/GuildItem.ts";
import type { HistoryView } from "../../src/engine/generated/HistoryView.ts";
import type { ImageRequest } from "../../src/engine/generated/ImageRequest.ts";
import type { MemberListView } from "../../src/engine/generated/MemberListView.ts";
import type { Mentionable } from "../../src/engine/generated/Mentionable.ts";
import type { MfaMethod } from "../../src/engine/generated/MfaMethod.ts";
import type { PinsView } from "../../src/engine/generated/PinsView.ts";
import type { Presence } from "../../src/engine/generated/Presence.ts";
import type { ProfileView } from "../../src/engine/generated/ProfileView.ts";
import type { SearchRequest } from "../../src/engine/generated/SearchRequest.ts";
import type { ThreadsLoaded } from "../../src/engine/generated/ThreadsLoaded.ts";
import type { TypingUser } from "../../src/engine/generated/TypingUser.ts";
import type { Unsent } from "../../src/engine/generated/Unsent.ts";
import type { User } from "../../src/engine/generated/User.ts";
import {
  EngineError,
  type EnginePort,
  type HistoryPage,
  type PreparedImage,
} from "../../src/engine/port.ts";
import { attachment, channel, message, user } from "./build.ts";
import * as world from "./world.ts";

const PAGE = 50;
const MENTIONS_PAGE = 25;
const RESULTS_PAGE = 25;

const fail = (code: ErrorCode, message: string = code, status: number | null = null): EngineError =>
  new EngineError({ code, message, retryAfter: null, status, discordCode: null });

const ME = user(world.ME);
const FRIEND = user(world.FRIEND);

const byId = (left: ChatMessage, right: ChatMessage): number =>
  Number(left.state !== "sent") - Number(right.state !== "sent") ||
  Number(left.id) - Number(right.id);

export class FakeEngine implements EnginePort, world.World {
  readonly #listeners = new Set<(changes: Change[]) => void>();
  readonly #closed = Promise.withResolvers<never>();
  #isClosed = false;
  #queued: Change[] = [];
  #auth: AuthSnapshot = {
    version: 0,
    kind: "loggedOut",
    mfaMethods: [],
    qrUrl: null,
    qrExpiresAt: null,
    qrUser: null,
    user: null,
    failure: null,
    retryAfter: null,
    sessionPersisted: false,
    revokeFailed: false,
  };
  #connected = false;
  /** What Discord has. */
  readonly #remote = new Map<string, ChatMessage[]>([
    [
      world.GENERAL,
      world.MESSAGE_IDS.map((id) => message(id, world.GENERAL, FRIEND, `message ${id}`)),
    ],
    [world.QUIET, []],
    [world.DIRECT, [message("900", world.DIRECT, FRIEND, "hello")]],
  ]);
  #histories = new Map<string, HistoryView>();
  #channels = new Map<string, ChannelItem>();
  /** How many mentions were asked for. */
  #mentions = 0;
  #typing = new Set<string>();
  /** When the mutes of channels and servers end, null for never. */
  readonly #mutes = new Map<string, number | null>();
  #nextId = 5000;
  #failNextSend = false;
  #failNextLoad = false;
  #hanging = false;
  /** Ends an attempt to connect. */
  #giveUp: ((error: EngineError) => void) | null = null;
  /** The system keyring has a login. */
  remembered = false;
  /** Ask for one of these after the password; the right code is 123456. */
  secondFactors: MfaMethod[] = [];
  /** Channels and servers besides those of the world; add them before connecting. */
  readonly #more: ChannelItem[] = [];
  readonly #servers = [world.GUILD];
  serverEmoji: EmojiGroup[] = [];
  roles: Mentionable[] = [];
  /** Members that were looked for. */
  readonly #found: User[] = [];
  failReactions = false;
  /** Discord is out of reach. */
  offline = false;
  /** Null when there is no desktop. */
  clipboardHolds: Clipboard | null = null;
  #holdUploads = false;
  #upload: PromiseWithResolvers<void> | null = null;
  /** By the nonce of their message. */
  readonly #files = new Map<string, OutgoingFile[]>();
  readonly searches: SearchRequest[] = [];
  /** Searches that Discord is not ready for. */
  notIndexed = 0;
  #results: FoundView = { messages: [], total: 0, fromCopy: false, hasMore: false };
  keepsMessages = false;
  readonly presences = new Map<string, Presence>();
  /** How apps fail. */
  appSays: "appFailed" | "needsForm" | null = null;
  /** The parts of the list of members that are here. */
  #watched: Set<number> | null = null;
  /** What everybody's profile says besides. */
  profile: Partial<ProfileView> = {};
  /** The channel whose pins were fetched. */
  #pinsLoaded: string | null = null;
  /** What the desktop would show. */
  readonly notified: { key: string; title: string; body: string }[] = [];
  noDesktop = false;
  /** Every address has a grey picture. */
  pictures = false;
  /** Posts that the next page of a forum brings. */
  readonly posts: ChannelItem[][] = [];
  /** Every call that Discord would notice, with its first argument. */
  readonly calls: string[] = [];

  constructor() {
    // Only running calls look at this.
    this.#closed.promise.catch(() => {});
  }

  // ----- what tests can make happen ----------------------------------------------------------

  receive(channelId: string, id: string, content: string, mentionsMe = false): void {
    const mentions = mentionsMe ? [ME] : [];
    const received = message(id, channelId, FRIEND, content, { mentions, mentionsMe });
    this.#remote.get(channelId)?.push(received);
    const known = this.#channels.get(channelId);
    if (!known) return;
    known.lastMessageId = id;
    known.unread = true;
    const counts = known.guildId === null && !this.#seen(known).muted;
    if (mentionsMe || counts) known.mentions += 1;
    if (this.#typing.delete(channelId)) this.#emit({ type: "typing", channelId });
    const history = this.#histories.get(channelId);
    if (history && !history.hasMoreAfter) this.#upsert(received);
    this.#emit({ type: "unread", channelIds: [channelId] });
    if (mentionsMe) this.#emit({ type: "mentions" });
    const channel = this.#seen(known);
    if ((mentionsMe || known.guildId === null) && !channel.muted) {
      this.#emit({ type: "alert", message: structuredClone(received), channel });
    }
  }

  friendReacts(channelId: string, messageId: string, name: string, added: boolean): void {
    this.#count(channelId, messageId, { id: null, name, animated: false }, added, false);
  }

  #count(channelId: string, messageId: string, emoji: Emoji, added: boolean, own: boolean): void {
    const messages = this.#histories.get(channelId)?.messages;
    const reacted = messages?.find(({ id }) => id === messageId);
    if (!reacted) return;
    const reactions = structuredClone(reacted.reactions);
    const isThis = (other: Emoji): boolean => other.id === emoji.id && other.name === emoji.name;
    let known = reactions.find((other) => isThis(other.emoji));
    if (!known) reactions.push((known = { emoji, count: 0, me: false }));
    if (own && known.me === added) return;
    known.count += added ? 1 : -1;
    if (own) known.me = added;
    this.#upsert({ ...reacted, reactions: reactions.filter(({ count }) => count > 0) });
  }

  addServer(id: string, name: string): void {
    this.#servers.push({ id, name });
  }

  addChannel(item: ChannelItem, messages: ChatMessage[] = []): void {
    this.#more.push(item);
    this.#remote.set(item.id, messages);
  }

  friendTypes(channelId: string): void {
    this.#typing.add(channelId);
    this.#emit({ type: "typing", channelId });
  }

  failNextSend(): void {
    this.#failNextSend = true;
  }

  hang(): void {
    this.#hanging = true;
  }

  /** Answer again. Requests that got no answer stay without one. */
  recover(): void {
    this.#hanging = false;
  }

  /** Refuse the next request for a history. */
  failNextLoad(): void {
    this.#failNextLoad = true;
  }

  /** The same session goes on. */
  reconnect(): void {
    this.offline = false;
    this.#emit({ type: "connection", status: "connected", retryIn: null });
  }

  /** The connection drops. */
  drop(retryIn: number): void {
    this.#emit({ type: "connection", status: "reconnecting", retryIn });
  }

  /** The connection is back, but Discord started a new session, so the engine starts over. */
  startOver(): void {
    for (const history of this.#histories.values()) {
      history.messages = history.messages.filter((other) => other.state !== "sent");
      history.loaded = false;
    }
    this.#emit({ type: "connection", status: "connected", retryIn: null });
    this.#emit({ type: "reset" });
  }

  /** The state of the login changes by itself, as it does for QR codes. */
  progress(fields: Partial<AuthSnapshot>): void {
    this.#setAuth(fields);
  }

  /** Something about a channel is different now. */
  change(channelId: string, fields: Partial<ChannelItem>): void {
    Object.assign(this.#channels.get(channelId) ?? {}, fields);
    this.#emit({ type: "unread", channelIds: [channelId] });
  }

  /** Discord no longer accepts the login. */
  expire(): void {
    this.#signOut({ kind: "loggedOut", user: null, failure: "sessionExpired" });
  }

  // ----- the engine --------------------------------------------------------------------------

  subscribe(listener: (changes: Change[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Changes arrive in batches and never during a call, like the real ones. */
  #emit(change: Change): void {
    if (this.#queued.push(change) > 1) return;
    setTimeout(() => {
      const changes = this.#queued;
      this.#queued = [];
      if (!this.#isClosed) for (const listener of this.#listeners) listener(changes);
    }, 0);
  }

  close(): void {
    this.#isClosed = true;
    this.#closed.reject(fail("cancelled"));
  }

  /** Discord answers a moment later, or never. */
  async #request(): Promise<void> {
    if (this.#isClosed) throw fail("cancelled");
    const answer = this.#hanging ? new Promise<void>(() => {}) : Bun.sleep(1);
    await Promise.race([answer, this.#closed.promise]);
    if (this.offline) throw fail("network");
  }

  async #signedIn(): Promise<void> {
    if (this.#isClosed) throw fail("cancelled");
    if (this.#auth.kind !== "authenticated") throw fail("unauthorized");
    await this.#request();
  }

  #setAuth(fields: Partial<AuthSnapshot>): AuthSnapshot {
    this.#auth = { ...this.#auth, failure: null, ...fields, version: this.#auth.version + 1 };
    this.#emit({ type: "auth", snapshot: this.#auth });
    return this.#auth;
  }

  auth(): AuthSnapshot {
    return this.#auth;
  }

  async resume(): Promise<AuthSnapshot> {
    if (this.#isClosed) throw fail("cancelled");
    if (!this.remembered) return this.#setAuth({ kind: "waitingForCredentials" });
    this.#setAuth({ kind: "restoring" });
    await this.#request();
    return this.#setAuth({ kind: "authenticated", user: ME, sessionPersisted: true });
  }

  async loginPassword(login: string, password: string): Promise<AuthSnapshot> {
    if (!login.trim() || !password) throw fail("invalidInput");
    this.#setAuth({ kind: "waitingForCredentials", mfaMethods: [] });
    await this.#request();
    if (login !== world.LOGIN.login || password !== world.LOGIN.password) {
      return this.#setAuth({ failure: "invalidCredentials" });
    }
    if (this.secondFactors.length > 0) {
      return this.#setAuth({ kind: "waitingForMfa", mfaMethods: this.secondFactors });
    }
    return this.#setAuth({ kind: "authenticated", user: ME, sessionPersisted: true });
  }

  async submitMfa(method: MfaMethod, code: string): Promise<AuthSnapshot> {
    if (this.#auth.kind !== "waitingForMfa") {
      throw fail("invalidInput", "no MFA challenge is pending");
    }
    this.calls.push(`submitMfa ${method}`);
    await this.#request();
    if (code !== "123456") return this.#setAuth({ failure: "invalidCode" });
    return this.#setAuth({ kind: "authenticated", user: ME, sessionPersisted: true });
  }

  async sendMfaSms(): Promise<string | null> {
    if (!this.#auth.mfaMethods.includes("sms")) {
      throw fail("invalidInput", "SMS verification is not available");
    }
    await this.#request();
    return "+******89";
  }

  async startQr(): Promise<AuthSnapshot> {
    this.calls.push("startQr");
    return this.#setAuth({ kind: "waitingForQr", qrUrl: null, qrUser: null });
  }

  cancelQr(): void {
    if (this.#auth.kind === "waitingForQr") this.#setAuth({ kind: "waitingForCredentials" });
  }

  async setRememberSession(remember: boolean): Promise<AuthSnapshot> {
    return this.#setAuth({ sessionPersisted: remember && this.#auth.user !== null });
  }

  async logout(): Promise<AuthSnapshot> {
    await this.#request();
    return this.#signOut({ kind: "loggedOut", user: null, sessionPersisted: false });
  }

  #signOut(fields: Partial<AuthSnapshot>): AuthSnapshot {
    this.#connected = false;
    this.#channels.clear();
    this.#histories.clear();
    this.#mentions = 0;
    this.#emit({ type: "sessionEnded" });
    return this.#setAuth(fields);
  }

  disconnect(): void {
    this.#giveUp?.(fail("cancelled"));
    this.#emit({ type: "connection", status: "disconnected", retryIn: null });
  }

  async connect(): Promise<void> {
    this.#emit({ type: "connection", status: "connecting", retryIn: null });
    const { promise: givenUp, reject } = Promise.withResolvers<never>();
    this.#giveUp = reject;
    await Promise.race([this.#signedIn(), givenUp]);
    this.#connected = true;
    const last = (id: string) => this.#remote.get(id)?.at(-1)?.id ?? null;
    const guildId = world.GUILD.id;
    this.#channels = new Map(
      [
        channel(world.GENERAL, {
          name: "general",
          guildId,
          lastMessageId: last(world.GENERAL),
          lastReadId: last(world.GENERAL),
        }),
        channel(world.QUIET, { name: "quiet", guildId, position: 1 }),
        channel(world.DIRECT, {
          kind: "dm",
          title: FRIEND.globalName ?? "",
          recipients: [FRIEND],
          lastMessageId: last(world.DIRECT),
          lastReadId: last(world.DIRECT),
        }),
        ...structuredClone(this.#more),
      ].map((item) => [item.id, item]),
    );
    this.#histories.clear();
    this.#emit({ type: "connection", status: "connected", retryIn: null });
    this.#emit({ type: "reset" });
  }

  emojis(): EmojiGroup[] {
    return this.serverEmoji;
  }

  mentionables(channelId: string, query: string): Mentionable[] {
    const inServer = this.#channels.get(channelId)?.guildId !== null;
    const wanted = query.toLowerCase();
    return [FRIEND, ...(inServer ? this.#found : [])]
      .map(({ id, username, globalName }): Mentionable => {
        return { kind: "user", id, name: globalName ?? username, username, color: null };
      })
      .concat(inServer ? this.roles : [])
      .filter(({ name, username }) =>
        [name, username ?? ""].some((own) => own.toLowerCase().includes(wanted)),
      );
  }

  findMembers(channelId: string, query: string): void {
    this.calls.push(`findMembers ${query}`);
    const guildId = this.#channels.get(channelId)?.guildId;
    if (!guildId) return;
    const found = world.MEMBERS.map(user).filter(({ username, globalName }) =>
      [username, globalName ?? ""].some((name) => name.toLowerCase().startsWith(query)),
    );
    this.#found.push(...found.filter(({ id }) => !this.#found.some((known) => known.id === id)));
    this.#emit({ type: "members", guildId });
  }

  async react(channelId: string, messageId: string, emoji: Emoji, added: boolean): Promise<void> {
    this.calls.push(`react ${messageId} ${emoji.name} ${added}`);
    this.#count(channelId, messageId, emoji, added, true);
    try {
      await this.#signedIn();
      if (this.failReactions) throw fail("forbidden");
    } catch (error) {
      this.#count(channelId, messageId, emoji, !added, true);
      throw error;
    }
  }

  mentions(): HistoryView {
    const messages = [...this.#remote.values()]
      .flat()
      .filter(({ mentionsMe, guildId }) => mentionsMe && guildId !== null)
      .sort(byId);
    const loaded = this.#mentions > 0;
    return structuredClone({
      messages: loaded ? messages.slice(-this.#mentions) : [],
      hasMoreBefore: !loaded || messages.length > this.#mentions,
      hasMoreAfter: false,
      loaded,
    });
  }

  async loadMentions(older = false): Promise<void> {
    await this.#signedIn();
    if (this.#failNextLoad) {
      this.#failNextLoad = false;
      throw fail("network");
    }
    this.#mentions = older ? this.#mentions + MENTIONS_PAGE : MENTIONS_PAGE;
    this.#emit({ type: "mentions" });
  }

  async markAllRead(channelIds: string[]): Promise<void> {
    for (const id of channelIds) {
      this.calls.push(`markRead ${id}`);
      const item = this.#channels.get(id);
      if (item) Object.assign(item, { unread: false, mentions: 0, lastReadId: item.lastMessageId });
    }
    this.#emit({ type: "unread", channelIds });
    await this.#signedIn();
  }

  async markUnread(channelId: string, messageId: string): Promise<void> {
    this.calls.push(`markUnread ${channelId} ${messageId}`);
    const item = this.#channels.get(channelId);
    if (item) {
      const after = this.#known(channelId).filter(({ id }) => Number(id) >= Number(messageId));
      item.mentions = after.filter(({ mentionsMe }) => mentionsMe).length;
      item.lastReadId = String(Number(messageId) - 1);
      item.unread = true;
    }
    this.#emit({ type: "unread", channelIds: [channelId] });
    await this.#signedIn();
  }

  /** Mute a channel or server, or with null end its mute. */
  async #mute(id: string, guildId: string | null, seconds: number | null): Promise<void> {
    await this.#signedIn();
    if (seconds === null) this.#mutes.delete(id);
    else this.#mutes.set(id, seconds === Infinity ? null : Date.now() + seconds * 1000);
    this.#emit({ type: "channels", guildId });
  }

  async muteGuild(guildId: string, seconds: number | null): Promise<void> {
    await this.#mute(guildId, guildId, seconds);
  }

  async muteChannel(channelId: string, seconds: number | null): Promise<void> {
    const item = this.#channels.get(channelId);
    if (!item) throw fail("notFound");
    await this.#mute(channelId, item.guildId, seconds);
  }

  /** A channel with what the mutes mean for it. */
  #seen(item: ChannelItem): ChannelItem {
    const { id, parentId, guildId } = item;
    const muted = [id, parentId, guildId].some((place) => place && this.#mutes.has(place));
    return {
      ...structuredClone(item),
      muted,
      quiet: muted || item.quiet,
      mutedHere: this.#mutes.has(id),
      mutedUntil: this.#mutes.get(id) ?? null,
    };
  }

  me(): User | null {
    return this.#connected ? ME : null;
  }

  guilds(): GuildItem[] {
    if (!this.#connected) return [];
    return this.#servers.map((server) => {
      const channels = this.guildChannels(server.id);
      return {
        ...server,
        icon: null,
        unavailable: false,
        muted: this.#mutes.has(server.id),
        mutedUntil: this.#mutes.get(server.id) ?? null,
        unread: channels.some((item) => item.unread && !item.quiet),
        mentions: channels.reduce((sum, item) => sum + item.mentions, 0),
      };
    });
  }

  guildChannels(guildId: string): ChannelItem[] {
    const own = [...this.#channels.values()].filter((item) => item.guildId === guildId);
    return own.map((item) => this.#seen(item));
  }

  privateChannels(): ChannelItem[] {
    const direct = [...this.#channels.values()].filter((item) => item.guildId === null);
    return direct.map((item) => this.#seen(item));
  }

  unreadChannels(): ChannelItem[] {
    return [...this.#channels.values()]
      .map((item) => this.#seen(item))
      .filter((item) => (item.unread && !item.quiet) || item.mentions > 0)
      .sort((one, other) => Number(!!one.guildId) - Number(!!other.guildId));
  }

  channel(channelId: string): ChannelItem | null {
    const item = this.#channels.get(channelId);
    return item ? this.#seen(item) : null;
  }

  history(channelId: string): HistoryView {
    const known = this.#histories.get(channelId);
    return structuredClone(
      known ?? { messages: [], hasMoreBefore: true, hasMoreAfter: false, loaded: false },
    );
  }

  typingUsers(channelId: string): TypingUser[] {
    const name = FRIEND.globalName ?? FRIEND.username;
    return this.#typing.has(channelId) ? [{ id: FRIEND.id, name }] : [];
  }

  open(_channelIds: readonly string[]): void {}

  #opened(channelId: string): HistoryView {
    let history = this.#histories.get(channelId);
    if (!history) {
      history = { messages: [], hasMoreBefore: true, hasMoreAfter: false, loaded: false };
      this.#histories.set(channelId, history);
    }
    return history;
  }

  #upsert(changed: ChatMessage): void {
    const { messages } = this.#opened(changed.channelId);
    const known = messages.findIndex((other) => other.id === changed.id);
    if (known >= 0) messages.splice(known, 1);
    messages.push(changed);
    messages.sort(byId);
    const afterId = messages[messages.indexOf(changed) - 1]?.id ?? null;
    this.#emit({
      type: "messageUpserted",
      channelId: changed.channelId,
      message: structuredClone(changed),
      afterId,
    });
  }

  #remove(channelId: string, messageId: string): void {
    const history = this.#histories.get(channelId);
    const at = history?.messages.findIndex((other) => other.id === messageId) ?? -1;
    if (!history || at < 0) return;
    history.messages.splice(at, 1);
    this.#emit({ type: "messageRemoved", channelId, messageId });
  }

  #known(channelId: string): ChatMessage[] {
    const messages = this.#remote.get(channelId);
    if (!messages) throw fail("notFound");
    return messages;
  }

  async loadHistory(channelId: string, page: HistoryPage = "newest"): Promise<void> {
    this.calls.push(`loadHistory ${channelId}`);
    await this.#signedIn();
    if (this.#failNextLoad) {
      this.#failNextLoad = false;
      throw fail("network");
    }
    const remote = this.#known(channelId);
    const history = this.#opened(channelId);
    const sent = history.messages.filter(({ state }) => state === "sent");
    const unsent = history.messages.filter(({ state }) => state !== "sent");
    const from =
      page === "older"
        ? remote.findIndex(({ id }) => id === sent[0]?.id) - PAGE
        : page === "newer"
          ? remote.findIndex(({ id }) => id === sent.at(-1)?.id) + 1
          : page === "newest"
            ? remote.length - PAGE
            : remote.filter(({ id }) => Number(id) < Number(page.around)).length - PAGE / 2;
    const start = Math.max(0, from);
    const end = Math.max(0, from + PAGE);
    const found = remote.slice(start, end);
    const isMore = page === "older" || page === "newer";
    history.messages = [...(isMore ? sent : []), ...found, ...unsent].sort(byId);
    if (page !== "newer") history.hasMoreBefore = start > 0;
    if (page !== "older") history.hasMoreAfter = end < remote.length;
    history.loaded = true;
    this.#emit({ type: "history", channelId });
  }

  async search(request: SearchRequest, more = false): Promise<void> {
    this.searches.push(request);
    if (!more) {
      this.#results = { messages: [], total: 0, fromCopy: false, hasMore: false };
      this.#emit({ type: "found" });
    }
    if (this.keepsMessages && !more) {
      const messages = [...this.#histories.values()].flatMap((history) => history.messages);
      const known = messages.filter(({ content }) => content.includes(request.content));
      this.#results = { messages: known, total: known.length, fromCopy: true, hasMore: false };
      this.#emit({ type: "found" });
    }
    await this.#signedIn();
    if (this.notIndexed > 0) {
      this.notIndexed -= 1;
      throw fail("notIndexed");
    }
    const { guildId, channelId, content, authorIds, channelIds, minId, maxId, order } = request;
    const all = [...this.#remote.values()]
      .flat()
      .filter((message) =>
        guildId ? message.guildId === guildId : message.channelId === channelId,
      )
      .filter((message) => message.content.toLowerCase().includes(content.toLowerCase()))
      .filter(({ author }) => authorIds.length === 0 || authorIds.includes(author.id))
      .filter((message) => channelIds.length === 0 || channelIds.includes(message.channelId))
      .filter(({ id }) => BigInt(id) > BigInt(minId ?? 0) && (!maxId || BigInt(id) < BigInt(maxId)))
      .sort(byId);
    if (order !== "oldest") all.reverse();
    const start = more ? this.#results.messages.length : 0;
    this.#results = {
      messages: structuredClone(all.slice(0, start + RESULTS_PAGE)),
      total: all.length,
      fromCopy: false,
      hasMore: start + RESULTS_PAGE < all.length,
    };
    this.#emit({ type: "found" });
  }

  keepMessages(keep: boolean): void {
    this.keepsMessages = keep;
  }

  found(): FoundView {
    return structuredClone(this.#results);
  }

  pins(channelId: string): PinsView {
    const messages = this.#pinsLoaded === channelId ? this.#pinned(channelId) : [];
    return structuredClone({
      items: messages.map((message) => ({ message, pinnedAt: message.timestamp })),
      hasMore: false,
      loaded: this.#pinsLoaded === channelId,
    });
  }

  #pinned(channelId: string): ChatMessage[] {
    return (this.#remote.get(channelId) ?? []).filter(({ pinned }) => pinned).toReversed();
  }

  memberList(channelId: string, start: number, count: number): MemberListView {
    if (!this.#channels.get(channelId)?.guildId || !this.#watched) {
      return { rows: [], total: 0, members: 0, loaded: false };
    }
    const parts = this.#watched;
    return {
      rows: world.ROWS.slice(start, start + count).map((row, index) => {
        if (!parts.has(Math.floor((start + index) / world.PART))) return { type: "missing" };
        if (!row.person) return { type: "group", id: row.group, name: "", count: row.count };
        const { id, username, globalName, bot } = user(row.person);
        const presence = this.presences.get(id);
        return {
          type: "member",
          id,
          name: globalName ?? username,
          username,
          color: null,
          bot,
          presence: presence ?? { status: row.group as "online" | "offline", activities: [] },
        };
      }),
      total: world.ROWS.length,
      members: world.ROWS.length - world.GROUPS.length,
      loaded: true,
    };
  }

  watchMembers(channelId: string | null, first: number, last: number): void {
    this.calls.push(`watchMembers ${channelId} ${first} ${last}`);
    const parts = [0, first, last].map((row) => Math.floor(row / world.PART));
    this.#watched = channelId === null ? null : new Set(parts);
    queueMicrotask(() => this.#emit({ type: "memberList" }));
  }

  async vote(channelId: string, messageId: string, answers: readonly number[]): Promise<void> {
    this.calls.push(`vote ${messageId} ${answers.join(" ")}`);
    await this.#signedIn();
    const known = this.#known(channelId).find(({ id }) => id === messageId);
    if (!known?.poll) throw fail("notFound");
    known.poll = {
      ...known.poll,
      answers: known.poll.answers.map((answer) => {
        const voted = answers.includes(answer.id);
        return { ...answer, voted, votes: answer.votes + Number(voted) - Number(answer.voted) };
      }),
    };
    this.#upsert({ ...known });
  }

  async interact(
    channelId: string,
    messageId: string,
    customId: string,
    values: readonly string[],
  ): Promise<void> {
    this.calls.push([`interact ${messageId} ${customId}`, ...values].join(" "));
    await this.#signedIn();
    const known = this.#known(channelId).find(({ id }) => id === messageId);
    if (!known) throw fail("notFound");
    if (this.appSays) throw fail(this.appSays);
    known.content = `done: ${customId}`;
    this.#upsert({ ...known });
  }

  presence(userId: string): Presence {
    return this.presences.get(userId) ?? { status: "offline", activities: [] };
  }

  /** Somebody comes, leaves or does something. */
  setPresence(userId: string, presence: Presence): void {
    this.presences.set(userId, presence);
    this.#emit({ type: "presences" });
  }

  person(userId: string, guildId: string | null): ProfileView | null {
    const known = [world.ME, world.FRIEND, ...world.MEMBERS].find(({ id }) => id === userId);
    if (!known) return null;
    const own = user(known);
    return {
      user: own,
      member: null,
      name: own.globalName ?? own.username,
      color: null,
      roles: [],
      bio: null,
      pronouns: null,
      tag: null,
      nameplate: null,
      badges: [],
      joinedAt: guildId === null ? null : Date.UTC(2024, 2, 12, 12),
      mutualGuilds: [],
      mutualFriends: 0,
    };
  }

  async loadProfile(userId: string, guildId: string | null): Promise<ProfileView> {
    this.calls.push(`loadProfile ${userId} ${guildId}`);
    await this.#signedIn();
    const known = this.person(userId, guildId);
    if (!known) throw fail("notFound");
    return { ...known, bio: world.BIO, mutualGuilds: [world.GUILD.name], ...this.profile };
  }

  async loadPins(channelId: string): Promise<void> {
    await this.#signedIn();
    this.#known(channelId);
    this.#pinsLoaded = channelId;
    this.#emit({ type: "pins", channelId });
  }

  async pin(channelId: string, messageId: string, pinned: boolean): Promise<void> {
    await this.#signedIn();
    const known = this.#known(channelId).find(({ id }) => id === messageId);
    if (!known) throw fail("notFound");
    known.pinned = pinned;
    const shown = this.#histories.get(channelId)?.messages.some(({ id }) => id === messageId);
    if (shown) this.#upsert({ ...known });
    this.#emit({ type: "pins", channelId });
  }

  async loadThreads(channelId: string): Promise<ThreadsLoaded> {
    await this.#signedIn();
    this.#known(channelId);
    const page = this.posts.shift() ?? [];
    for (const post of page) {
      this.#channels.set(post.id, post);
      this.#remote.set(post.id, []);
    }
    this.#emit({ type: "channels", guildId: this.#channels.get(channelId)?.guildId ?? null });
    return { hasMore: false, nextOffset: 0 };
  }

  async clipboard(picture: string): Promise<Clipboard> {
    if (!this.clipboardHolds) throw fail("desktop");
    if (this.clipboardHolds.kind !== "picture") return this.clipboardHolds;
    await Bun.write(picture, "a picture");
    return { kind: "picture", path: picture };
  }

  async send(
    channelId: string,
    content: string,
    replyTo?: string,
    files: readonly OutgoingFile[] = [],
  ): Promise<void> {
    if (!content.trim() && (content || files.length === 0)) throw fail("invalidInput");
    if (!this.#connected) throw fail("unauthorized");
    const referenced = this.#histories
      .get(channelId)
      ?.messages.find((other) => other.id === replyTo);
    if (replyTo !== undefined && !referenced) throw fail("notFound");
    this.#nextId += 1;
    const nonce = `9${this.#nextId}`;
    const attachments = [];
    for (const { path, name } of files) {
      const file = Bun.file(path);
      if (!(await file.exists())) throw fail("file");
      attachments.push(attachment(name, { url: "", size: file.size }));
    }
    this.#files.set(nonce, [...files]);
    const kind = referenced ? 19 : 0;
    const timestamp = Date.now();
    const fields = { nonce, attachments, timestamp, referenced: referenced ?? null, kind };
    await this.#deliver(message(nonce, channelId, ME, content, fields));
  }

  unsent(): Unsent[] {
    return [...this.#histories.values()]
      .flatMap(({ messages }) => messages)
      .filter(({ state }) => state !== "sent")
      .sort(byId)
      .map((message) => ({ message, files: this.#files.get(message.id) ?? [] }));
  }

  async #deliver(outgoing: ChatMessage): Promise<void> {
    const hasFiles = outgoing.attachments.length > 0;
    const held = hasFiles && this.#holdUploads ? Promise.withResolvers<void>() : null;
    if (held) {
      this.#holdUploads = false;
      // Before anybody can see the message, and stop it.
      this.#upload = held;
      held.promise.catch(() => {});
    }
    this.#upsert({ ...outgoing, state: "pending", uploaded: hasFiles ? 0 : null });
    try {
      await this.#signedIn();
      if (held) {
        this.#upsert({ ...outgoing, state: "pending", uploaded: 40 });
        await held.promise;
      }
      const remote = this.#known(outgoing.channelId);
      if (this.#failNextSend) {
        this.#failNextSend = false;
        throw fail("http", "internal", 500);
      }
      this.#nextId += 1;
      const sent: ChatMessage = { ...outgoing, id: String(this.#nextId), state: "sent" };
      remote.push(sent);
      await this.#deleteMade(outgoing.id);
      const known = this.#channels.get(sent.channelId);
      if (known) known.lastMessageId = known.lastReadId = sent.id;
      this.#remove(outgoing.channelId, outgoing.id);
      this.#upsert(sent);
    } catch (error) {
      this.#upsert({ ...outgoing, state: "failed" });
      throw error;
    }
  }

  #failed(nonce: string): ChatMessage | undefined {
    return [...this.#histories.values()]
      .flatMap((history) => history.messages)
      .find((other) => other.id === nonce && other.state === "failed");
  }

  async retry(nonce: string): Promise<void> {
    const failed = this.#failed(nonce);
    if (!failed) throw fail("notFound");
    await this.#deliver(failed);
  }

  discard(nonce: string): void {
    const failed = this.#failed(nonce);
    if (failed) {
      void this.#deleteMade(nonce);
      this.#remove(failed.channelId, nonce);
    } else this.#upload?.reject(fail("cancelled"));
  }

  async #deleteMade(nonce: string): Promise<void> {
    const made = (this.#files.get(nonce) ?? []).filter(({ temporary }) => temporary);
    await Promise.all(made.map(({ path }) => rm(path, { force: true })));
  }

  holdUploads(held = true): void {
    this.#holdUploads = held;
  }

  async edit(channelId: string, messageId: string, content: string): Promise<void> {
    this.calls.push(`edit ${messageId}`);
    if (!content.trim()) throw fail("invalidInput");
    await this.#signedIn();
    const remote = this.#known(channelId);
    const at = remote.findIndex((other) => other.id === messageId);
    const known = remote[at];
    if (!known) throw fail("notFound");
    const edited = { ...known, content };
    remote[at] = edited;
    this.#upsert(edited);
  }

  async delete(channelId: string, messageId: string): Promise<void> {
    await this.#signedIn();
    const remote = this.#known(channelId);
    const at = remote.findIndex((other) => other.id === messageId);
    if (at < 0) throw fail("notFound");
    remote.splice(at, 1);
    this.#remove(channelId, messageId);
  }

  async markRead(channelId: string, messageId: string): Promise<void> {
    const known = this.#channels.get(channelId);
    if (!known?.unread) return;
    this.calls.push(`markRead ${channelId}`);
    known.lastReadId = messageId;
    known.unread = false;
    known.mentions = 0;
    this.#emit({ type: "unread", channelIds: [channelId] });
    await this.#signedIn();
  }

  async typing(channelId: string): Promise<void> {
    this.calls.push(`typing ${channelId}`);
    await this.#signedIn();
    this.#known(channelId);
  }

  async notify(key: string, title: string, body: string): Promise<void> {
    if (this.noDesktop) throw fail("desktop");
    this.notified.push({ key, title, body });
  }

  async prepareImage({ url, width, height }: ImageRequest): Promise<PreparedImage> {
    this.calls.push(`prepareImage ${url}`);
    if (!this.pictures) throw fail("notFound");
    const rgba = new Uint8Array(width * height * 4).fill(200);
    const frames = [{ rgba, milliseconds: 0 }];
    return { width, height, sourceWidth: width, sourceHeight: height, frames };
  }
}
