/** Messages written while Discord is out of reach. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TextStore } from "../../../src/session/drafts.ts";
import type { ResendPolicy } from "../../../src/session/outbox.ts";
import { Session } from "../../../src/session/session.ts";
import { FakeEngine } from "../../fakes/engine.ts";
import { GENERAL, MESSAGE_IDS, QUIET } from "../../fakes/world.ts";

class MemoryStore implements TextStore {
  text: string | null = null;
  read = async (): Promise<string | null> => this.text;
  write = async (text: string | null): Promise<void> => void (this.text = text);
}

let engine: FakeEngine;
let session: Session;
let notices: string[];
let drafts: MemoryStore;
let policy: ResendPolicy;

async function start(): Promise<void> {
  engine = new FakeEngine();
  engine.remembered = true;
  notices = [];
  session = new Session({
    engine,
    drafts,
    files: join(tmpdir(), "tcord-offline-files"),
    state: new MemoryStore(),
    saveDrafts: true,
    keepMessages: false,
    resend: () => policy,
    remember: true,
    notify: (text) => notices.push(text),
    alert: () => {},
    changed: () => {},
    log: () => {},
  });
  await session.start();
  await until("the servers", () => session.view.guilds.length > 0);
  session.open(GENERAL);
  await until("the history", () => session.main.history.loaded);
}

beforeEach(async () => {
  drafts = new MemoryStore();
  policy = { resend: "automatic", resend_minutes: 10 };
  await start();
});
afterEach(async () => {
  setSystemTime();
  await session.close();
});

async function until(what: string, holds: () => boolean, limit = 4000): Promise<void> {
  const deadline = performance.now() + limit;
  while (!holds()) {
    if (performance.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(2);
  }
}

const own = () =>
  session.main.history.messages
    .filter(({ id }) => !MESSAGE_IDS.includes(id))
    .map(({ content, state }) => `${content}: ${state}`);

/** Write something that cannot be sent now. */
async function writeOffline(text: string): Promise<void> {
  const before = own().length;
  session.main.type(text, text.length);
  session.main.submit();
  await until("the failure", () => own().filter((line) => line.endsWith("failed")).length > before);
}

const goOffline = (): void => {
  engine.offline = true;
  engine.drop(60);
};
const waiting = () =>
  session.main.history.messages.filter(({ id }) => session.outbox.waitsUntil(id) !== null);

describe("automatically", () => {
  test("messages are sent in order once the connection is back", async () => {
    goOffline();
    await until("offline", () => session.connection.offline);
    await writeOffline("one");
    await writeOffline("two");
    expect(waiting()).toHaveLength(2);
    // The messages themselves say that they wait.
    expect(notices).toEqual([]);
    engine.reconnect();
    await until("both", () => own().join() === "one: sent,two: sent");
    expect(waiting()).toEqual([]);
  });

  test("those that became too old wait for the user", async () => {
    goOffline();
    await until("offline", () => session.connection.offline);
    await writeOffline("good morning");
    policy = { ...policy, resend_minutes: 1 };
    setSystemTime(Date.now() + 2 * 60_000);
    session.outbox.policyChanged();
    expect(waiting()).toEqual([]);
    expect(notices).toEqual(["You were offline for long, so a message waits for you to send it."]);
    engine.reconnect();
    await Bun.sleep(2200);
    expect(own()).toEqual(["good morning: failed"]);
    session.retry(session.main.history.messages.at(-1)!);
    await until("the message", () => own().join() === "good morning: sent");
  });

  test("dropped ones are not sent, and one can be sent by hand before", async () => {
    goOffline();
    await until("offline", () => session.connection.offline);
    await writeOffline("one");
    await writeOffline("two");
    const [one, two] = waiting();
    session.remove(one!);
    engine.reconnect();
    session.retry(two!);
    await until("the second", () => own().join() === "two: sent");
    expect(waiting()).toEqual([]);
  });
});

test("manually, every message waits for the user", async () => {
  policy = { ...policy, resend: "manual" };
  engine.offline = true;
  await writeOffline("one");
  expect(waiting()).toEqual([]);
  expect(notices).toEqual(["Can't reach Discord"]);
  // Changing the setting back does not surprise with old messages.
  policy = { ...policy, resend: "automatic" };
  session.outbox.policyChanged();
  expect(waiting()).toEqual([]);
});

describe("nothing is lost", () => {
  test("when Tcord closes, with what was typed since", async () => {
    engine.offline = true;
    await writeOffline("one");
    await writeOffline("two");
    session.main.type("three", 5);
    await session.close();
    await start();
    await until("the draft", () => session.drafts.has(GENERAL));
    expect(session.drafts.draft(GENERAL).text).toBe("one\ntwo\nthree");
    expect(own()).toEqual([]);
  });

  test("when Tcord is killed", async () => {
    engine.offline = true;
    await writeOffline("precious");
    await until("the file", () => drafts.text?.includes("precious") ?? false);
    const left = drafts.text;
    engine.offline = false;
    engine.reconnect();
    // Once it is sent, it is no draft any more.
    await until("sent", () => own().join() === "precious: sent");
    await until("no file", () => !drafts.text?.includes("precious"));
    await session.close();
    drafts.text = left;
    await start();
    await until("the draft", () => session.drafts.draft(GENERAL).text === "precious");
  });

  test("when Discord ends the session", async () => {
    engine.offline = true;
    await writeOffline("precious");
    await until("the file", () => drafts.text?.includes("precious") ?? false);
    engine.expire();
    await until("the login screen", () => session.connection.stage.kind === "signedOut");
    expect(session.drafts.draft(GENERAL).text).toBe("precious");
  });

  test("messages on their way are given a moment when Tcord closes", async () => {
    session.open(QUIET);
    await until("the history", () => session.main.history.loaded);
    session.main.type("bye", 3);
    session.main.submit();
    await session.close();
    expect(drafts.text).toBeNull();
  });
});
