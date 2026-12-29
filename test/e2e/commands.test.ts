/** The commands as people type them, in an empty home folder and against a small Discord here. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeDiscord } from "../fakes/discord.ts";
import { LOGIN } from "../fakes/world.ts";
import { TCORD, TerminalSession } from "./tui/harness.ts";

let home: string;
let discord: FakeDiscord;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "tcord-commands-"));
  discord = new FakeDiscord();
});

afterEach(async () => {
  await discord.stop();
  await rm(home, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([...TCORD, ...args], {
    cwd: home,
    env: { HOME: home, PATH: "/usr/bin:/bin", TERM: "xterm" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
  return { code: await child.exited, out: out.trimEnd(), err: err.trimEnd() };
}

describe("tcord login", () => {
  test("asks for everything, hides the password and lets it be corrected", async () => {
    const command = [...TCORD, "login", "--server", discord.apiBase];
    await using tcord = await TerminalSession.start(command, { home, cols: 80, rows: 40 });
    await tcord.shows("Do you understand and want to log in? [y/N]");
    expect(tcord.text).toContain("cannot afford to lose");
    tcord.write("y\r");
    await tcord.shows("Email or phone number:");
    tcord.write(`${LOGIN.login}\r`);
    await tcord.shows("Password:");
    tcord.write("wrong\r");
    await tcord.shows("Login or password is invalid.");
    tcord.write(`${LOGIN.password}\r`);
    await tcord.shows("Logged in as me.");
    expect(await tcord.exited).toBe(0);
    expect(tcord.output).not.toContain("wrong");
    expect(tcord.output).not.toContain(LOGIN.password);
    expect((await stat(join(home, ".local/state/tcord/risk-notice-read"))).isFile()).toBe(true);
  });

  test("ends without a login when the user says no or presses Ctrl+C", async () => {
    for (const answer of ["\r", "\x03"]) {
      const command = [...TCORD, "login", "--server", discord.apiBase];
      await using tcord = await TerminalSession.start(command, { home });
      await tcord.shows("[y/N]");
      tcord.write(answer);
      expect(await tcord.exited).toBe(1);
      expect(tcord.text).toContain("Cancelled.");
    }
    expect(discord.requests).toEqual([]);
  });

  test("explains when it cannot work", async () => {
    expect(await run("login", "--server", discord.apiBase)).toMatchObject({ code: 1, out: "" });
    await run("config", "set", "general.remember_session", "false");
    const { code, err } = await run("login", "--server", discord.apiBase);
    expect(code).toBe(1);
    expect(err).toContain("general.remember_session");
  });
});

test("tcord logout removes what was saved", async () => {
  const drafts = join(home, ".local/state/tcord/drafts.json");
  await Bun.write(drafts, "{}");
  expect(await run("logout", "--server", discord.apiBase)).toEqual({
    code: 0,
    out: "Nobody was logged in.",
    err: "",
  });
  expect(await Bun.file(drafts).exists()).toBe(false);
});

test("tcord config reads, changes and checks the settings", async () => {
  const file = join(home, ".config/tcord/settings.toml");
  expect(await run("config", "path")).toEqual({ code: 0, out: file, err: "" });
  expect((await run("config", "get", "appearance.theme")).out).toBe("auto");
  expect((await run("config", "set", "appearance.theme", "mono")).code).toBe(0);
  expect((await run("config", "get", "appearance.theme")).out).toBe("mono");
  expect((await run("config", "list")).out).toContain("layout.channel_list_width = 28  (20-48)");
  for (const [key, value] of [
    ["appearance.theme", "nope"],
    ["layout.channel_list_width", "9"],
    ["nope", "1"],
  ] as const) {
    expect((await run("config", "set", key, value)).code).toBe(2);
  }
  expect((await run("config", "check")).code).toBe(0);
  await Bun.write(file, '[keymap]\n"message.reply" = ["ctrl+nope"]\n');
  const broken = await run("config", "check");
  expect(broken.code).toBe(1);
  expect(broken.err).toContain("ctrl+nope");
  // Another file, wherever the option stands.
  const other = join(home, "other.toml");
  expect((await run("--config", other, "config", "path")).out).toBe(other);
  expect((await run("config", "path", `--config=${other}`)).out).toBe(other);
});

test("tcord doctor says what works and ends with 1 when something does not", async () => {
  const fine = await run("doctor", "--server", discord.apiBase);
  expect(fine).toMatchObject({ code: 0, err: "" });
  expect(fine.out).toContain("ok  Engine");
  expect(fine.out).toContain("--  Login      nobody is logged in");
  await run("config", "set", "appearance.theme", "mono");
  await Bun.write(join(home, ".config/tcord/settings.toml"), "not toml");
  const broken = await run("doctor", "--server", discord.apiBase);
  expect(broken.code).toBe(1);
  expect(broken.out).toContain("!!  Settings");
});

test("tcord doctor looks at the terminal it runs in", async () => {
  const command = [...TCORD, "doctor", "--server", discord.apiBase];
  await using tcord = await TerminalSession.start(command, { home, background: "#ffffff" });
  expect(await tcord.exited).toBe(0);
  expect(tcord.text).toContain("ok  Terminal   xterm-256color, 100x30, all colours");
  expect(tcord.text).toContain("Theme      tcord-light");
  expect(tcord.text).toContain("No kitty graphics: xterm-256color has no pictures");
});

test("the help of a command names its arguments", async () => {
  const { code, out } = await run("config", "set", "--help");
  expect(code).toBe(0);
  expect(out).toStartWith("Usage: tcord config set KEY VALUE");
});

describe("completions", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "tcord-completions-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  /** Loads the script and prints what the shell offers after `words`. */
  const ASK: Record<string, (file: string, words: string[]) => string[]> = {
    bash: (file, words) => [
      "--norc",
      "-c",
      'source "$1"; shift; COMP_WORDS=("$@"); COMP_CWORD=$(($# - 1)); _tcord; printf "%s\\n" "${COMPREPLY[@]}"',
      "_",
      file,
      "tcord",
      ...words,
    ],
    zsh: (file, words) => [
      "-f",
      "-c",
      'compdef() { :; }; compadd() { shift; print -l -- "$@"; }; f=$1; shift; source $f; words=("$@"); CURRENT=$#; _tcord',
      "_",
      file,
      "tcord",
      ...words,
    ],
    fish: (file, words) => [
      "--no-config",
      "-c",
      `source ${file}; complete -C "tcord ${words.join(" ")}" | string split -f1 \\t`,
    ],
  };

  /** Some builds of bash, such as the one in the dev shell, have no completions at all. */
  const canComplete = (shell: string): boolean =>
    Bun.which(shell) !== null &&
    (shell !== "bash" || Bun.spawnSync(["bash", "-c", "type compgen"]).success);

  for (const [shell, ask] of Object.entries(ASK)) {
    test.skipIf(!canComplete(shell))(`${shell} offers commands, settings and values`, async () => {
      const file = join(dir, `tcord.${shell}`);
      await Bun.write(file, `${(await run("completions", shell)).out}\n`);
      const offered = (...words: string[]): string[] => {
        const { stdout, stderr } = Bun.spawnSync([shell, ...ask(file, words)], {
          env: { ...process.env, HOME: dir },
        });
        expect(stderr.toString()).toBe("");
        return stdout.toString().split("\n");
      };
      expect(offered("")).toContain("login");
      expect(offered("config", "")).toContain("set");
      expect(offered("--config", "x.toml", "config", "set", "")).toContain("appearance.theme");
      expect(offered("config", "set", "appearance.theme", "")).toContain("mono");
      expect(offered("completions", "")).toContain("fish");
      expect(offered("login", "")).toContain("--qr");
    });
  }

  test("an unknown shell is refused", async () => {
    expect(await run("completions", "tcsh")).toMatchObject({ code: 2, out: "" });
  });
});
