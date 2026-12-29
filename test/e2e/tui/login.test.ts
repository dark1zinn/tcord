/** The interface as users start it, with the real engine and a small Discord on this machine. */
import { expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { FakeDiscord } from "../../fakes/discord.ts";
import { LOGIN } from "../../fakes/world.ts";
import { TCORD, TerminalSession } from "./harness.ts";

async function fillIn(tcord: TerminalSession): Promise<void> {
  await tcord.shows("Before you log in");
  await tcord.press("Enter");
  await tcord.shows("Email or phone number");
  tcord.paste(LOGIN.login);
  await tcord.press("Tab");
  tcord.paste(LOGIN.password);
  await tcord.press("Enter");
}

test("logging in, and leaving the terminal as it was", async () => {
  const discord = new FakeDiscord();
  try {
    const command = [...TCORD, "--server", discord.apiBase];
    await using tcord = await TerminalSession.start(command, { cols: 80, rows: 24 });
    await fillIn(tcord);
    await tcord.shows("No channel is open yet.");
    expect(tcord.output).not.toContain(LOGIN.password);
    await tcord.press("Ctrl+Q");
    expect(await tcord.exited).toBe(0);
    expect(tcord.terminal.altScreen).toBe(false);
    // The notice about the risk is not shown again, and nothing here is for other users.
    const seen = await stat(join(tcord.home, ".local/state/tcord/risk-notice-read"));
    expect(seen.mode & 0o077).toBe(0);
  } finally {
    await discord.stop();
  }
});

test("a server that cannot be reached is explained, and the form can be sent again", async () => {
  const command = [...TCORD, "--server", "http://127.0.0.1:1"];
  await using tcord = await TerminalSession.start(command, { cols: 80, rows: 24 });
  await fillIn(tcord);
  await tcord.shows("Couldn't reach Discord");
  await tcord.press("Enter");
  await tcord.shows("Couldn't reach Discord");
  await tcord.press("Ctrl+Q");
  expect(await tcord.exited).toBe(0);
});

test("without a terminal it says so", async () => {
  const child = Bun.spawn(TCORD, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(await child.stderr.text()).toBe("Tcord needs a terminal.\n");
  expect(await child.exited).toBe(1);
});
