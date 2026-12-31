import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { droppedFiles } from "../../../src/session/attachments.ts";
import { TestApp, type TestAppOptions } from "../../fakes/app.ts";
import { channel, message, user } from "../../fakes/build.ts";
import { FRIEND, GENERAL, GUILD, MESSAGE_IDS } from "../../fakes/world.ts";

let folder: string;
let note: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "tcord-picker-"));
  note = join(folder, "my note.txt");
  await Bun.write(note, "hello");
  await Bun.write(join(folder, "photos", "cat.png"), "meow!");
  await Bun.write(join(folder, ".secret"), "x");
});
afterEach(() => rm(folder, { recursive: true, force: true }));

async function writing(options: TestAppOptions = {}): Promise<TestApp> {
  const tcord = await TestApp.online({ width: 110, ...options });
  tcord.app.session.open(GENERAL);
  await tcord.shows(`message ${MESSAGE_IDS.at(-1)}`);
  tcord.press("i");
  return tcord;
}

const last = (tcord: TestApp) => tcord.app.session.main.history.messages.at(-1)!;
const files = (tcord: TestApp) => tcord.app.session.main.attachments.files.map(({ name }) => name);

/** Attach the note through the picker. */
async function attach(tcord: TestApp, path = note): Promise<void> {
  const before = files(tcord).length;
  tcord.press("ctrl+o");
  tcord.paste(path);
  await tcord.shows("Enter attach");
  tcord.press("enter");
  await tcord.until("the file", () => files(tcord).length > before);
}

test("dropped files are told from texts", () => {
  expect(droppedFiles(note)).toEqual([note]);
  expect(droppedFiles(`'${note}' `)).toEqual([note]);
  expect(droppedFiles(note.replaceAll(" ", "\\ "))).toEqual([note]);
  const cat = join(folder, "photos", "cat.png");
  expect(droppedFiles(`${pathToFileURL(note)}\r\n${cat}\n`)).toEqual([note, cat]);
  for (const text of ["", "hello", "note.txt", folder, `${note}\nhello`, "/no/such/file"]) {
    expect(droppedFiles(text)).toEqual([]);
  }
});

describe("choosing", () => {
  test("folders open, files are attached, and hidden ones only show when asked for", async () => {
    await using tcord = await writing();
    tcord.press("ctrl+o");
    tcord.paste(`${folder}/`);
    await tcord.shows("photos/", "my note.txt", "5 B");
    expect(tcord.text).not.toContain(".secret");
    tcord.type(".se");
    await tcord.shows(".secret  ");
    tcord.press("backspace", "backspace", "backspace");
    tcord.type("pho");
    tcord.press("enter");
    await tcord.shows("cat.png");
    tcord.press("shift+tab");
    await tcord.shows("my note.txt");
    tcord.click("my note.txt");
    await tcord.shows("▤ my note.txt  5 B");
    expect(tcord.text).toContain("┃ Message #general");
  });

  test("a click on the cross takes a file away, the list offers more", async () => {
    await using tcord = await writing();
    await attach(tcord);
    await attach(tcord, join(folder, "photos", "cat.png"));
    tcord.click("✕");
    expect(files(tcord)).toEqual(["cat.png"]);
    tcord.press("alt+o");
    tcord.click("Mark cat.png as a spoiler");
    expect(files(tcord)).toEqual(["SPOILER_cat.png"]);
    tcord.click("SPOILER_cat.png");
    tcord.click("Remove");
    expect(files(tcord)).toEqual([]);
    // The user's own file is still there.
    expect(existsSync(note)).toBe(true);
  });

  test("what Discord would refuse is refused before", async () => {
    await using tcord = await writing({
      engine: (engine) => {
        const fields = { guildId: GUILD.id, maxFileSize: 4 };
        const first = [message("1", "600", user(FRIEND), "first")];
        engine.addChannel(channel("600", { ...fields, name: "small" }), first);
        engine.addChannel(channel("601", { ...fields, name: "closed", attachable: false }), [
          message("2", "601", user(FRIEND), "second"),
        ]);
      },
    });
    const empty = join(folder, "empty");
    await Bun.write(empty, "");
    await tcord.app.session.main.attachments.add([empty, join(folder, "gone")]);
    expect(tcord.text).toContain("empty is empty.");
    expect(tcord.text).toContain("gone can't be read.");
    tcord.app.session.open("600");
    await tcord.app.session.main.attachments.add([note]);
    await tcord.shows("too large: 5 B, and at most 4 B");
    tcord.app.session.open("601");
    await tcord.shows("second");
    tcord.press("ctrl+o");
    expect(tcord.text).toContain("You don't have permission to send files here.");
    // A path is then only a text.
    tcord.paste(note);
    expect(tcord.app.session.drafts.current("601").text).toBe(note);
  });
});

describe("sending", () => {
  test("files go with the text and leave the box", async () => {
    await using tcord = await writing();
    await attach(tcord);
    tcord.type("see this");
    tcord.press("enter");
    await tcord.until("the message", () => last(tcord).content === "see this");
    await tcord.until("sent", () => last(tcord).state === "sent");
    expect(last(tcord).attachments.map(({ filename }) => filename)).toEqual(["my note.txt"]);
    expect(files(tcord)).toEqual([]);
  });

  test("progress is shown, and stopping keeps the text and the file", async () => {
    await using tcord = await writing();
    tcord.engine.holdUploads();
    await attach(tcord);
    tcord.type("precious");
    tcord.press("enter");
    await tcord.shows("sending files… 40%");
    tcord.press("escape");
    tcord.press("G", "d");
    await tcord.shows("Not sent.");
    expect(tcord.text).toContain("precious");
    tcord.press("R");
    await tcord.until("sent", () => last(tcord).state === "sent");
    expect(last(tcord).attachments).toHaveLength(1);
  });

  test("a file that disappeared gives text and files back", async () => {
    await using tcord = await writing();
    await attach(tcord);
    await rm(note);
    tcord.type("precious");
    tcord.press("enter");
    await tcord.shows("A file can't be read.");
    expect(tcord.text).toContain("┃ precious");
    expect(files(tcord)).toEqual(["my note.txt"]);
  });

  test("files are still in the draft after a restart", async () => {
    const first = await writing();
    await attach(first);
    first.type("later");
    await first.app.close();
    await using tcord = await writing({ dir: first.dir });
    await tcord.shows("▤ my note.txt", "┃ later");
  });
});

describe("pasting", () => {
  const pasted = (tcord: TestApp) => readdir(tcord.paths.files).catch(() => []);

  test("a picture becomes a file until it is sent", async () => {
    await using tcord = await writing();
    tcord.engine.clipboardHolds = { kind: "picture", path: "" };
    tcord.press("ctrl+v");
    await tcord.shows("picture.png");
    expect(await pasted(tcord)).toHaveLength(1);
    tcord.press("enter");
    await tcord.until("sent", () => last(tcord).attachments.length === 1);
    await tcord.until("sent", () => last(tcord).state === "sent");
    expect(await pasted(tcord)).toEqual([]);
  });

  test("copied files, texts, nothing, and no desktop", async () => {
    await using tcord = await writing();
    tcord.engine.clipboardHolds = { kind: "files", paths: [note] };
    tcord.press("ctrl+v");
    await tcord.shows("▤ my note.txt");
    tcord.engine.clipboardHolds = { kind: "text", text: "some words" };
    tcord.press("ctrl+v");
    await tcord.shows("┃ some words");
    tcord.engine.clipboardHolds = { kind: "empty" };
    tcord.press("ctrl+v");
    await tcord.shows("The clipboard is empty.");
    tcord.engine.clipboardHolds = null;
    tcord.press("ctrl+v");
    await tcord.shows("Tcord can't read the clipboard.");
  });

  test("a dropped file or a long text can be sent as a file or as text", async () => {
    await using tcord = await writing();
    tcord.paste(note);
    tcord.click("Attach the file");
    await tcord.shows("▤ my note.txt");
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n");
    tcord.paste(lines);
    tcord.click("Send as a file");
    await tcord.shows("▤ message.txt");
    const [name = ""] = await pasted(tcord);
    expect(await Bun.file(join(tcord.paths.files, name)).text()).toBe(lines);
    tcord.paste(lines);
    tcord.click("Insert the text");
    expect(tcord.app.session.drafts.current(GENERAL).text).toBe(lines);
    // Short ones are not worth a question.
    tcord.press("ctrl+j");
    tcord.paste("two\nlines");
    expect(tcord.text).toContain("┃ lines");
  });

  test("files nobody waits for any more are deleted after a day", async () => {
    const first = await writing();
    first.engine.clipboardHolds = { kind: "picture", path: "" };
    first.press("ctrl+v");
    await first.shows("picture.png");
    const [kept = ""] = await pasted(first);
    const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await mkdir(first.paths.files, { recursive: true });
    for (const name of ["old.png", "new.png"]) {
      await Bun.write(join(first.paths.files, name), "x");
    }
    for (const name of ["old.png", kept]) {
      await utimes(join(first.paths.files, name), yesterday, yesterday);
    }
    await first.app.close();
    await using tcord = await writing({ dir: first.dir });
    await tcord.shows("picture.png");
    await tcord.until("clean", () => !existsSync(join(tcord.paths.files, "old.png")));
    expect(await pasted(tcord)).toHaveLength(2);
  });
});
