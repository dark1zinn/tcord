/** The base of the interface in a real pseudo-terminal: keys, mouse, paste, size and leaving. */
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { type TerminalOptions, TerminalSession } from "./harness.ts";

const start = (options?: TerminalOptions): Promise<TerminalSession> =>
  TerminalSession.start([process.execPath, resolve(import.meta.dir, "base.ts")], options);

test("keys, sequences, paste and the mouse arrive", async () => {
  await using tcord = await start();
  await tcord.shows("last: nothing yet");
  await tcord.press("Down");
  await tcord.shows("last: cursor.down");
  tcord.write("g");
  await tcord.shows("last: more");
  tcord.write("g");
  await tcord.shows("last: cursor.top");
  tcord.write("g");
  await tcord.shows("last: sequence ended");
  await tcord.press("Ctrl+D");
  await tcord.shows("last: half.down");
  await tcord.press("Alt+Down");
  await tcord.shows("last: channel.next");
  tcord.paste("two\nlines");
  await tcord.shows('last: paste "two\\nlines"');
  tcord.write("\x1b[<0;3;3M\x1b[<0;3;3m");
  await tcord.shows("clicks: 1");
  tcord.write("\x1b[<65;3;3M");
  await tcord.shows("last: wheel 1");
});

test("it adapts to the size and leaves the terminal as it was", async () => {
  await using tcord = await start({ cols: 80, rows: 24 });
  await tcord.shows("80x24");
  expect(tcord.terminal.altScreen).toBe(true);
  tcord.resize(120, 40);
  await tcord.shows("120x40");
  await tcord.press("Ctrl+Q");
  expect(await tcord.exited).toBe(0);
  expect(tcord.terminal.altScreen).toBe(false);
});

test("the theme follows the terminal", async () => {
  await using light = await start({ background: "#ffffff" });
  await light.shows("theme tcord-light");
  await using dark = await start({ background: "#101010" });
  await dark.shows("theme tcord-dark");
  await using none = await start({ background: "#ffffff", env: { NO_COLOR: "1" } });
  await none.shows("theme mono");
});

test("text cannot send commands to the terminal", async () => {
  await using tcord = await start();
  await tcord.shows("hostile ]0;title text 漢字");
  expect(tcord.output).not.toContain("\x1b]0;title");
  expect(tcord.output).not.toContain("\u202e");
});
