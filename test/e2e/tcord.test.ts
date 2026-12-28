/** Starts Tcord like a user does: the file named by TCORD_E2E_BIN, else the sources. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { version } from "../../package.json";
import { FakeDiscord } from "../fakes/discord.ts";
import { GENERAL } from "../fakes/world.ts";

const binary = process.env.TCORD_E2E_BIN;
const TCORD = binary
  ? [resolve(binary)]
  : [process.execPath, resolve(import.meta.dir, "../../src/bin/tcord.ts")];

let home: string;
let temporary: string;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "tcord-e2e-"));
  home = join(dir, "home");
  temporary = join(dir, "tmp");
  await Promise.all([mkdir(home), mkdir(temporary)]);
});

afterEach(() => rm(join(home, ".."), { recursive: true }));

/** Run in an empty home folder, outside the repository, without the desktop's keyring. */
async function tcord(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([...TCORD, ...args], {
    cwd: home,
    env: { HOME: home, PATH: "/usr/bin:/bin", TERM: "xterm", TMPDIR: temporary },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const [out, err, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { code, out, err };
}

test("the version is printed without unpacking the engine", async () => {
  expect(await tcord("--version")).toEqual({ code: 0, out: `${version}\n`, err: "" });
  expect(await readdir(temporary)).toEqual([]);
});

test("a wrong command says what is possible", async () => {
  for (const args of [["nope"], ["--nope"], ["self-test", "more"]]) {
    const { code, out, err } = await tcord(...args);
    expect({ code, out }).toEqual({ code: 2, out: "" });
    expect(err).toContain("tcord self-test");
  }
});

test("it starts with an empty home folder and no server", async () => {
  expect(await tcord("self-test")).toEqual({
    code: 0,
    out: "ok      the engine answers\n",
    err: "",
  });
  // Bun itself keeps a cache there when it runs the sources.
  const written = await readdir(home);
  expect(binary ? written : written.filter((name) => name !== ".bun")).toEqual([]);
});

test("it logs in, connects, reads, sends and logs out", async () => {
  const discord = new FakeDiscord();
  try {
    const { code, out, err } = await tcord("self-test", "--server", discord.apiBase);
    expect(err).toBe("");
    expect(out.trimEnd().split("\n")).toEqual([
      "ok      the engine answers",
      "ok      logging in",
      "ok      connecting",
      "ok      reading messages",
      "ok      sending a message",
      "ok      logging out",
    ]);
    expect(code).toBe(0);
    expect(discord.requests).toContain(`POST /channels/${GENERAL}/messages`);
    expect(discord.requests).toContain("POST /auth/logout");
  } finally {
    await discord.stop();
  }
});

test("a server that cannot be reached is a failure, not a hang", async () => {
  const unreachable = await tcord("self-test", "--server", "http://127.0.0.1:1");
  expect(unreachable.code).toBe(1);
  expect(unreachable.out).toContain("failed  logging in: network");
  const unsafe = await tcord("self-test", "--server", "http://example.com");
  expect(unsafe.code).toBe(1);
  expect(unsafe.out).toContain("https");
});
