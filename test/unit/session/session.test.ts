/** The app's behaviour with the fake engine and no screen: above all, that text is never lost. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TextStore } from "../../../src/session/drafts.ts";
import { Session, type SessionOptions } from "../../../src/session/session.ts";
import { FakeEngine } from "../../fakes/engine.ts";
import { DIRECT, GENERAL, HISTORY, LOGIN, MESSAGE_IDS, QUIET } from "../../fakes/world.ts";

class MemoryStore implements TextStore {
  text: string | null = null;
  read = async (): Promise<string | null> => this.text;
  write = async (text: string | null): Promise<void> => void (this.text = text);
}

let engine: FakeEngine;
let session: Session;
let notices: string[];
let drafts: MemoryStore;
let state: MemoryStore;

function start(options: Partial<SessionOptions> = {}): void {
  engine = new FakeEngine();
  notices = [];
  session = new Session({
    engine,
    drafts,
    state,
    files: join(tmpdir(), "tcord-session-files"),
    saveDrafts: true,
    keepMessages: false,
    resend: () => ({ resend: "automatic", resend_minutes: 10 }),
    remember: true,
    notify: (text) => notices.push(text),
    alert: () => {},
    changed: () => {},
    log: (event, error) => {
      throw new Error(event, { cause: error });
    },
    ...options,
  });
}

beforeEach(() => {
  drafts = new MemoryStore();
  state = new MemoryStore();
  start();
});
afterEach(() => session.close());

async function until(what: string, holds: () => boolean): Promise<void> {
  const deadline = performance.now() + 3000;
  while (!holds()) {
    if (performance.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(1);
  }
}

const online = () => until("online", () => session.connection.stage.kind === "online");

async function signIn(): Promise<void> {
  await session.start();
  await session.connection.loginPassword(LOGIN.login, LOGIN.password);
  await online();
  await until("a user", () => engine.me() !== null && session.view.guilds.length > 0);
}

async function open(channelId: string): Promise<void> {
  expect(session.open(channelId)).toBe(true);
  await until("the history", () => session.main.history.loaded);
}

const type = (text: string) => session.main.type(text, text.length);
const typed = () => session.drafts.current(session.main.channel!.id).text;
const contents = () => session.main.history.messages.map(({ content }) => content);
const states = () => session.main.history.messages.map((message) => message.state);

describe("connecting", () => {
  test("without a saved login the login screen comes, and the login connects", async () => {
    expect(session.connection.stage.kind).toBe("restoring");
    await session.start();
    expect(session.connection.stage.kind).toBe("signedOut");
    await session.connection.loginPassword(LOGIN.login, "wrong");
    expect(session.connection.auth.failure).toBe("invalidCredentials");
    expect(session.connection.stage.kind).toBe("signedOut");
    await session.connection.loginPassword(LOGIN.login, LOGIN.password);
    await online();
  });

  test("a saved login connects by itself", async () => {
    engine.remembered = true;
    await session.start();
    await online();
  });

  test("an unreachable server can be given up and tried again", async () => {
    engine.remembered = true;
    await session.start();
    engine.hang();
    await online();
    void session.connection.connect();
    expect(session.connection.stage.kind).toBe("connecting");
    await Bun.sleep(5);
    session.connection.giveUp();
    await until("a failure", () => session.connection.stage.kind === "failed");
    expect(session.connection.stage).toEqual({
      kind: "failed",
      during: "connecting",
      reason: null,
    });
    engine.recover();
    await session.connection.retry();
    expect(session.connection.stage.kind).toBe("online");
  });

  test("an expired login leads back to the login screen and keeps the drafts", async () => {
    await signIn();
    await open(GENERAL);
    type("unsent");
    engine.expire();
    await until("the login screen", () => session.connection.stage.kind === "signedOut");
    expect(session.connection.auth.failure).toBe("sessionExpired");
    expect(session.main.channel).toBeNull();
    await session.connection.loginPassword(LOGIN.login, LOGIN.password);
    await until("the channel is open again", () => session.main.channel?.id === GENERAL);
    expect(typed()).toBe("unsent");
  });

  test("a dropped connection says when it is tried again", async () => {
    await signIn();
    await until("connected", () => session.connection.status === "connected");
    expect(session.connection.offline).toBe(false);
    engine.drop(12);
    await until("offline", () => session.connection.offline);
    expect(session.connection.retryAt! - Date.now()).toBeGreaterThan(10_000);
  });
});

describe("channels", () => {
  beforeEach(signIn);

  test("the history is fetched once and older messages on demand", async () => {
    await open(GENERAL);
    expect(contents()).toHaveLength(50);
    session.main.loadOlder();
    session.main.loadOlder();
    await until("all messages", () => contents().length === HISTORY);
    session.main.loadOlder();
    await open(QUIET);
    await open(GENERAL);
    const loads = engine.calls.filter((call) => call === `loadHistory ${GENERAL}`);
    expect(loads).toHaveLength(2);
  });

  test("a failed history says so and can be fetched again", async () => {
    engine.failNextLoad();
    session.open(GENERAL);
    expect(session.main.loading?.failed).toBeNull();
    await until("the failure", () => session.main.loading?.failed != null);
    expect(session.main.loading?.failed).toBe("Can't reach Discord");
    expect(session.main.history.loaded).toBe(false);
    await session.main.load();
    expect(session.main.loading).toBeNull();
    expect(contents()).toHaveLength(50);
  });

  test("back and forward follow the channels that were open", async () => {
    await open(GENERAL);
    await open(QUIET);
    await open(DIRECT);
    expect(session.step(1)).toBe(false);
    session.step(-1);
    session.step(-1);
    expect(session.main.channel?.id).toBe(GENERAL);
    session.step(1);
    expect(session.main.channel?.id).toBe(QUIET);
    await open(GENERAL);
    expect(session.step(1)).toBe(false);
  });

  test("next unread goes to direct messages and mentions first, in any server", async () => {
    await open(GENERAL);
    expect(session.openUnread(1)).toBe(false);
    engine.receive(QUIET, "2000", "news");
    engine.receive(DIRECT, "2001", "hi");
    await until("two unread", () => session.view.unread.length === 2);
    session.openUnread(1);
    expect(session.main.channel?.id).toBe(DIRECT);
    session.openUnread(1);
    expect(session.main.channel?.id).toBe(QUIET);
  });

  test("recent channels are remembered, and going back leads to them", async () => {
    await signIn();
    for (const id of [GENERAL, DIRECT, QUIET]) await open(id);
    await session.close();
    start();
    await signIn();
    await until("the last channel", () => session.main.channel?.id === QUIET);
    expect(session.recent).toEqual([DIRECT, GENERAL]);
    expect(session.step(-1)).toBe(true);
    expect(session.main.channel?.id).toBe(DIRECT);
    // Written by an older version, or by hand.
    await session.close();
    state.text = JSON.stringify({ userId: "1", channelId: QUIET, recent: "x" });
    start();
    await signIn();
    await until("the last channel", () => session.main.channel?.id === QUIET);
    expect(session.recent).toEqual([]);
  });

  test("the emoji used last are remembered", async () => {
    await signIn();
    await open(GENERAL);
    const emoji = (name: string) => ({ id: null, name, animated: false });
    const last = () => session.main.history.messages.at(-1)!;
    for (const name of ["👍", "🎉", "👍"]) {
      session.react(last(), emoji(name));
      await until("the reaction", () => last().reactions.length > 0);
    }
    expect(engine.calls.filter((call) => call.startsWith("react"))).toHaveLength(3);
    await session.close();
    start();
    await signIn();
    await until("the last channel", () => session.main.channel?.id === GENERAL);
    expect(session.recentEmoji.map(({ name }) => name)).toEqual(["🎉", "👍"]);
  });

  test("the last channel opens again after a restart, for the same account only", async () => {
    await open(QUIET);
    await session.close();
    start();
    await signIn();
    await until("the last channel", () => session.main.channel?.id === QUIET);

    await session.close();
    state.text = JSON.stringify({ userId: "77", channelId: QUIET });
    start();
    await signIn();
    await Bun.sleep(5);
    expect(session.main.channel).toBeNull();
  });

  test("a new session of Discord keeps the messages on screen until it has new ones", async () => {
    await open(GENERAL);
    engine.failNextLoad();
    engine.startOver();
    engine.receive(GENERAL, "3000", "while reconnecting");
    await until("the failure", () => session.main.loading?.failed != null);
    expect(session.main.stale).toBe(true);
    expect(contents()).toHaveLength(50);
    expect(contents().at(-1)).toBe("message 1059");
    await session.main.load();
    expect(session.main.stale).toBe(false);
    expect(contents().at(-1)).toBe("while reconnecting");
  });
});

describe("reading", () => {
  beforeEach(signIn);

  test("a channel is read once its newest message was visible for a moment", async () => {
    await open(GENERAL);
    engine.receive(GENERAL, "2000", "news");
    await until("unread", () => session.main.channel!.unread);
    expect(session.main.newSince).toBe(MESSAGE_IDS.at(-1)!);
    await Bun.sleep(5);
    expect(engine.calls).not.toContain(`markRead ${GENERAL}`);
    session.main.reading = true;
    await until("read", () => !session.main.channel!.unread);
    // The line stays where it is.
    expect(session.main.newSince).toBe(MESSAGE_IDS.at(-1)!);

    session.main.reading = false;
    engine.receive(GENERAL, "2001", "more");
    engine.receive(GENERAL, "2002", "and more");
    await until("unread", () => session.main.channel!.unread);
    expect(session.main.newSince).toBe("2000");
  });

  test("messages seen as they arrive get no line", async () => {
    await open(GENERAL);
    session.main.reading = true;
    engine.receive(GENERAL, "2000", "news");
    await until("the message", () => contents().at(-1) === "news");
    expect(session.main.newSince).toBeNull();
  });
});

describe("drafts", () => {
  beforeEach(async () => {
    await signIn();
    await open(GENERAL);
  });

  test("every channel has its own", async () => {
    type("secret");
    await open(QUIET);
    expect(typed()).toBe("");
    type("other");
    session.open(GENERAL);
    expect(typed()).toBe("secret");
    expect(session.drafts.current(GENERAL).cursor).toBe(6);
    expect(session.drafts.has(QUIET)).toBe(true);
    type("");
    expect(session.drafts.has(GENERAL)).toBe(false);
  });

  test("an edit sets the draft aside, also across channels", async () => {
    type("draft");
    session.drafts.startEdit(GENERAL, "5", "old text", { text: "old text", marks: [] });
    type("new text");
    await open(QUIET);
    session.open(GENERAL);
    expect(typed()).toBe("new text");
    expect(session.main.cancel()).toBe(true);
    expect(typed()).toBe("draft");
    expect(session.main.cancel()).toBe(false);
  });

  test("a reply keeps the text, and so does taking it back", () => {
    type("draft");
    session.drafts.reply(GENERAL, { messageId: "1000", author: "A Friend", preview: "message" });
    expect(typed()).toBe("draft");
    session.main.cancel();
    expect(session.drafts.draft(GENERAL)).toMatchObject({ text: "draft", reply: null });
  });

  test("they survive a restart, with the reply and the edit", async () => {
    session.drafts.reply(GENERAL, { messageId: "1000", author: "A Friend", preview: "message" });
    type("draft");
    session.drafts.startEdit(GENERAL, "5", "old text", { text: "old text", marks: [] });
    type("new text");
    await session.close();
    start();
    await signIn();
    await until("the drafts", () => session.drafts.has(GENERAL));
    expect(session.drafts.edit(GENERAL)?.text).toBe("new text");
    expect(session.drafts.draft(GENERAL)).toMatchObject({
      text: "draft",
      reply: { messageId: "1000" },
    });
  });

  test("logging out removes them from the disk", async () => {
    type("secret");
    await session.drafts.flush();
    expect(drafts.text).toContain("secret");
    await session.logout();
    expect(drafts.text).toBeNull();
    expect(state.text).toBeNull();
    expect(session.drafts.has(GENERAL)).toBe(false);
  });

  test("they stay in memory when the user does not want them saved", async () => {
    type("secret");
    await session.drafts.flush();
    await session.drafts.enable(false);
    expect(drafts.text).toBeNull();
    type("secret 2");
    await session.drafts.flush();
    expect(drafts.text).toBeNull();
    expect(typed()).toBe("secret 2");
  });

  test("a file that makes no sense is no reason to stop", async () => {
    await session.close();
    drafts.text = "{";
    const logged: string[] = [];
    start({ log: (event) => logged.push(event) });
    await signIn();
    await until("the note", () => logged.length > 0);
    expect(logged).toEqual(["drafts"]);
  });
});

describe("writing", () => {
  beforeEach(async () => {
    await signIn();
    await open(GENERAL);
  });

  test("a message is sent with its reply, and the box is empty", async () => {
    session.drafts.reply(GENERAL, { messageId: "1059", author: "A Friend", preview: "message" });
    type("hello");
    expect(session.main.obstacle()).toBeNull();
    session.main.submit();
    expect(typed()).toBe("");
    await until("the message", () => contents().at(-1) === "hello" && states().at(-1) === "sent");
    expect(session.main.history.messages.at(-1)?.referenced?.id).toBe("1059");
  });

  test("a message that fails stays in the history and can be sent again", async () => {
    engine.failNextSend();
    type("important");
    session.main.submit();
    await until("the failure", () => states().at(-1) === "failed");
    type("next");
    await open(QUIET);
    await open(GENERAL);
    expect(contents().at(-1)).toBe("important");
    expect(typed()).toBe("next");
    session.retry(session.main.history.messages.at(-1)!);
    await until("the message", () => states().at(-1) === "sent");
    expect(contents().filter((text) => text === "important")).toHaveLength(1);
  });

  test("a failed message can be dropped", async () => {
    engine.failNextSend();
    type("oops");
    session.main.submit();
    await until("the failure", () => states().at(-1) === "failed");
    session.remove(session.main.history.messages.at(-1)!);
    await until("its end", () => !contents().includes("oops"));
  });

  test("text goes back into the box when the message replied to is gone", async () => {
    session.drafts.reply(GENERAL, { messageId: "404", author: "Nobody", preview: "" });
    type("an answer");
    session.main.submit();
    type("typed since");
    await until("the notice", () => notices.length > 0);
    expect(notices).toEqual(["That no longer exists."]);
    expect(typed()).toBe("an answer\ntyped since");
    expect(session.drafts.draft(GENERAL).reply).toBeNull();
  });

  test("an edit is saved and the draft comes back", async () => {
    type("hello");
    session.main.submit();
    await until("the message", () => states().at(-1) === "sent" && contents().at(-1) === "hello");
    const mine = session.main.history.messages.at(-1)!;
    expect(session.isMine(mine)).toBe(true);
    type("draft");
    session.edit(mine);
    type("hello!");
    session.main.submit();
    expect(typed()).toBe("draft");
    await until("the edit", () => contents().at(-1) === "hello!");
  });

  test("an edit that fails comes back to be tried again", async () => {
    session.drafts.startEdit(GENERAL, "404", "old", { text: "old", marks: [] });
    type("new");
    session.main.submit();
    await until("the notice", () => notices.length > 0);
    expect(session.drafts.edit(GENERAL)).toMatchObject({ original: "old", text: "new" });
  });

  test("texts that need a question first are recognised", () => {
    const obstacle = (text: string) => {
      type(text);
      return session.main.obstacle();
    };
    expect(obstacle("  \n")).toBe("empty");
    expect(obstacle("a".repeat(2000))).toBeNull();
    expect(obstacle("👍".repeat(2000))).toBeNull();
    expect(obstacle("a".repeat(2001))).toBe("tooLong");
    expect(obstacle("/giphy cat")).toBe("command");
    expect(obstacle("/home/me is full")).toBeNull();
    expect(obstacle("@everyone look")).toBe("everyone");
  });

  test("others see typing now and then, but not for an edit", () => {
    type("h");
    type("he");
    session.main.type("he", 1);
    session.drafts.startEdit(GENERAL, "5", "old", { text: "old", marks: [] });
    type("older");
    expect(engine.calls.filter((call) => call.startsWith("typing"))).toEqual([`typing ${GENERAL}`]);
  });
});
