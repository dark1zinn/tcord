/** Chatting in a real pseudo-terminal, with the real engine and a small Discord on this machine. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeDiscord } from "../../fakes/discord.ts";
import { DIRECT, GENERAL, LOGIN, MESSAGE_IDS } from "../../fakes/world.ts";
import { TCORD, type TerminalOptions, TerminalSession } from "./harness.ts";

let discord: FakeDiscord;
let home: string;

beforeEach(async () => {
  discord = new FakeDiscord();
  home = await mkdtemp(join(tmpdir(), "tcord-chat-"));
  await Bun.write(join(home, ".local/state/tcord/risk-notice-read"), "");
});

afterEach(async () => {
  await discord.stop();
  await rm(home, { recursive: true, force: true });
});

async function start(options: TerminalOptions = {}): Promise<TerminalSession> {
  const command = [...TCORD, "--server", discord.apiBase];
  const tcord = await TerminalSession.start(command, { home, ...options });
  await tcord.shows("Email or phone number");
  tcord.paste(LOGIN.login);
  await tcord.press("Tab");
  tcord.paste(LOGIN.password);
  await tcord.press("Enter");
  await tcord.hides("Password");
  return tcord;
}

test("reading, answering, and coming back to the same place", async () => {
  {
    await using tcord = await start();
    await tcord.shows("No channel is open yet.");
    await tcord.press("Alt+C", "Enter");
    await tcord.shows("hello");
    // Keys, their sequences, and the text box.
    tcord.write("r");
    await tcord.shows("Reply to A Friend: hello");
    tcord.write("hi there");
    await tcord.shows("┃ hi there");
    await tcord.press("Enter");
    await tcord.hides("Reply to");
    await tcord.until("the message", () =>
      discord.requests.includes(`POST /channels/${DIRECT}/messages`),
    );
    discord.receive(DIRECT, "6000", "how are you?");
    await tcord.shows("how are you?");
    // A paste with several lines is typed, not sent.
    tcord.paste("not yet\nfinished");
    await tcord.shows("┃ finished");
    await tcord.press("Ctrl+Q");
    expect(await tcord.exited).toBe(0);
    expect(tcord.terminal.altScreen).toBe(false);
  }
  await using tcord = await start();
  await tcord.shows("how are you?");
  await tcord.shows("│ finished");
}, 20_000);

test("a message far up is pinned, and found again from the newest one", async () => {
  await using tcord = await start({ cols: 130, rows: 30 });
  await tcord.shows("Workshop");
  await tcord.press("Alt+S", "Down", "Enter", "Enter");
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  tcord.write("gg");
  await tcord.shows(`message ${MESSAGE_IDS[10]}`);
  await tcord.press("Down");
  tcord.write("P");
  await tcord.shows("Pin this message?");
  await tcord.press("Enter");
  await tcord.until("the pin", () => discord.requests.some((one) => one.startsWith("PUT")));
  tcord.write("G");
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  tcord.write("p");
  await tcord.shows("━ Pinned messages");
  await tcord.until("the list", () => /A Friend +\d{4}-/.test(tcord.text));
  await tcord.press("Enter");
  await tcord.shows("newer messages");
}, 20_000);

test("a search finds messages once Discord is ready", async () => {
  await using tcord = await start({ cols: 130, rows: 30 });
  await tcord.shows("Workshop");
  await tcord.press("Alt+S", "Down", "Enter", "Enter");
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  discord.notIndexed = 1;
  tcord.write("/");
  await tcord.shows("━ Search");
  tcord.write("message 1003 from:fri");
  await tcord.shows("message 1003 from:fri");
  await tcord.press("Tab", "Enter");
  await tcord.shows("Discord has not prepared the search here yet.");
  await tcord.shows("1 result");
  await tcord.press("Enter");
  await tcord.shows("━ #general");
  await tcord.shows("▌  message 1003");
}, 20_000);

test("people are found by name while writing", async () => {
  await using tcord = await start({ cols: 130, rows: 30 });
  await tcord.shows("Workshop");
  await tcord.press("Alt+S", "Down", "Enter", "Enter");
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  tcord.write("i");
  await tcord.shows("Enter send");
  tcord.write("@be");
  await tcord.shows("@Beatriz");
  await tcord.press("Down", "Tab");
  await tcord.shows("┃ @Bento");
  await tcord.press("Enter");
  await tcord.until("the message", () => discord.sent.at(-1) === "<@4> ");
}, 20_000);

test("files are sent with a message, and nothing before that", async () => {
  await using tcord = await start({ cols: 130, rows: 30 });
  await tcord.shows("Workshop");
  await tcord.press("Alt+S", "Down", "Enter", "Enter");
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  tcord.write("i");
  await tcord.shows("Enter send");
  const contents = "0123456789".repeat(30_000);
  await Bun.write(join(home, "notes.txt"), contents);
  await tcord.press("Ctrl+O");
  await tcord.shows("notes.txt");
  tcord.write("notes");
  await tcord.press("Enter");
  await tcord.shows("▤ notes.txt  293.0 KB");
  // A dropped file arrives as its path.
  tcord.paste(join(home, "notes.txt"));
  await tcord.shows("Attach the file");
  await tcord.press("Enter");
  await tcord.until("two files", () => tcord.text.split("▤ notes.txt").length === 3);
  tcord.write("both");
  await tcord.shows("┃ both");
  expect(discord.requests.filter((request) => request.includes("attachments"))).toEqual([]);
  await tcord.press("Enter");
  await tcord.until("the message", () => discord.sent.at(-1) === "both");
  expect([...discord.stored.values()]).toEqual([contents, contents]);
}, 20_000);

test("what is written offline is sent later, or is still there after a restart", async () => {
  {
    await using tcord = await start();
    await tcord.press("Alt+C", "Enter");
    await tcord.shows("hello");
    await discord.stop();
    tcord.write("i");
    await tcord.shows("Enter send");
    tcord.write("written offline");
    await tcord.press("Enter");
    await tcord.shows("Waiting for the connection.");
    discord.restart();
    await tcord.until("the message", () => discord.sent.includes("written offline"));
    await tcord.hides("Waiting for the connection.");
    await discord.stop();
    tcord.write("never sent");
    await tcord.press("Enter");
    await tcord.shows("Waiting for the connection.");
    await tcord.press("Ctrl+Q");
    expect(await tcord.exited).toBe(0);
  }
  discord.restart();
  await using tcord = await start();
  await tcord.shows("never sent");
  expect(discord.sent).toEqual(["written offline"]);
}, 40_000);

test("the mouse, and windows of another size", async () => {
  await using tcord = await start({ cols: 130, rows: 30 });
  await tcord.shows("Workshop");
  /** What terminals send: a button and a place, `M` while it is down. */
  const mouse = (text: string, button: number, end = "M", by = 0): void => {
    const rows = tcord.text.split("\n");
    const y = rows.findIndex((row) => row.includes(text));
    const x = rows[y]!.indexOf(text) + by;
    tcord.write(`\x1b[<${button};${x + 1};${y + 1}${end}`);
  };
  const click = (text: string, button = 0): void => {
    mouse(text, button);
    mouse(text, button, "m");
  };
  click("Workshop");
  await tcord.shows("# general");
  click("# general");
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  // 35 is a move without a button, 2 the right one, 32 a move with the left one.
  mouse(`message ${MESSAGE_IDS.at(-2)}`, 35);
  await tcord.shows("reply  more");
  click("# general", 2);
  await tcord.shows("Copy the link to the channel");
  await tcord.press("Esc");
  await tcord.hides("Copy the link to the channel");
  const wall = (): number => tcord.text.split("\n")[2]!.lastIndexOf("│");
  const before = wall();
  const drag = (x: number, button: number, end = "M"): void =>
    tcord.write(`\x1b[<${button};${x + 1};3${end}`);
  drag(before, 0);
  drag(before + 6, 32);
  drag(before + 6, 0, "m");
  await tcord.until("a wider list", () => wall() === before + 6);
  tcord.write("\x1b[<64;100;10M".repeat(10));
  await tcord.shows("newer messages");
  await tcord.hides(`message ${MESSAGE_IDS.at(-1)}`);
  tcord.write("G");
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  tcord.resize(50, 14);
  await tcord.hides("# general");
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  tcord.resize(12, 4);
  await tcord.shows("Tcord");
  tcord.resize(100, 30);
  await tcord.shows("# general");
}, 20_000);

test("messages cannot send commands to the terminal", async () => {
  await using tcord = await start();
  await tcord.press("Alt+C", "Enter");
  await tcord.shows("hello");
  discord.receive(DIRECT, "6000", "\x1b]0;hijacked\x07\u202ebackwards\x1b[2J end");
  await tcord.shows("backwards");
  expect(tcord.output).not.toContain("\x1b]0;hijacked");
  expect(tcord.output).not.toContain("\u202e");
});

test("the colours follow the terminal", async () => {
  for (const [background, color] of [
    ["#ffffff", "48;2;255;255;255"],
    ["#101010", "48;2;30;31;34"],
  ] as const) {
    const command = [...TCORD, "--server", "http://127.0.0.1:1"];
    await using tcord = await TerminalSession.start(command, { background });
    await tcord.shows("Before you log in");
    expect(tcord.output).toContain(color);
  }
});

test("news are one key away", async () => {
  await using tcord = await start();
  discord.receive(GENERAL, "6000", "ping", true);
  await tcord.shows("read 1 unread channel");
  tcord.write("n");
  await tcord.shows("ping");
});

test("it speaks the language of the system, dates included", async () => {
  const command = [...TCORD, "--server", discord.apiBase];
  await using tcord = await TerminalSession.start(command, { home, env: { LANG: "pt_BR.UTF-8" } });
  await tcord.shows("E-mail ou número de telefone");
  tcord.paste(LOGIN.login);
  await tcord.press("Tab");
  tcord.paste(LOGIN.password);
  await tcord.press("Enter");
  await tcord.shows("Nenhum canal aberto ainda.");
  await tcord.press("Alt+C", "Enter");
  await tcord.shows("hello");
  discord.receive(DIRECT, "6000", "<t:1767268800:D>");
  await tcord.shows("1 de janeiro de 2026");
});
