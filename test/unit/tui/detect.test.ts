import { expect, test } from "bun:test";
import {
  colorFgBgIsLight,
  parseOsc11,
  queryBackground,
  resolveThemeName,
} from "../../../src/tui/theme/detect.ts";
import { FakeTty as Tty } from "../../fakes/tty.ts";

/** Answers in two parts, as terminals may do. */
const terminal = (reply: string | null): Tty =>
  new Tty(() => (reply === null ? [] : [reply.slice(0, 5), reply.slice(5)]));

const DA1 = "\x1b[?62;22c";

test("parseOsc11 reads 1–4 hex digits per channel, BEL or ST terminated", () => {
  expect(parseOsc11("\x1b]11;rgb:ffff/ffff/ffff\x07")).toBe("#ffffff");
  expect(parseOsc11("\x1b]11;rgb:0f0f/1111/1717\x1b\\")).toBe("#0f1117");
  expect(parseOsc11("\x1b]11;rgb:f/8/0\x07")).toBe("#ff8800");
  expect(parseOsc11("\x1b]11;rgba:ffff/0000/0000/ffff\x07")).toBe("#ff0000");
  expect(parseOsc11("\x1b]11;rgb:ffff/ffff/ffff")).toBeNull(); // Unterminated.
  expect(parseOsc11("garbage")).toBeNull();
});

test("queryBackground restores raw mode and pauses stdin after a reply", async () => {
  const tty = terminal(`\x1b]11;rgb:f7f7/f8f8/fafa\x1b\\${DA1}`);
  const rgb = await queryBackground(tty, tty.out, 1000);
  expect(rgb).toBe("#f7f8fa");
  expect(tty.written.join("")).toBe("\x1b]11;?\x1b\\\x1b[c");
  expect(tty.rawCalls).toEqual([true, false]);
  expect(tty.paused).toBe(true);
  expect(tty.listenerCount("data")).toBe(0);
});

test("a DA1 reply without OSC 11 ends the query at once (no timeout wait)", async () => {
  const tty = terminal(DA1);
  const started = performance.now();
  expect(await queryBackground(tty, tty.out, 10_000)).toBeNull();
  expect(performance.now() - started).toBeLessThan(1000);
});

test("silence times out to null", async () => {
  const tty = terminal(null);
  expect(await queryBackground(tty, tty.out, 5)).toBeNull();
  expect(tty.listenerCount("data")).toBe(0);
});

test("no query without a TTY on both ends", async () => {
  const tty = terminal(DA1);
  tty.isTTY = false;
  expect(await queryBackground(tty, tty.out)).toBeNull();
  expect(tty.written).toEqual([]);
});

test("resolveThemeName: auto picks by background, NO_COLOR → mono, explicit wins", async () => {
  const run = (
    configured: "auto" | "tcord-high-contrast",
    reply: string | null,
    env: Record<string, string> = {},
  ) => {
    const tty = terminal(reply);
    return resolveThemeName(configured, { env, input: tty, output: tty.out, timeoutMs: 5 });
  };
  expect(await run("auto", `\x1b]11;rgb:ffff/ffff/ffff\x07${DA1}`)).toBe("tcord-light");
  expect(await run("auto", `\x1b]11;rgb:0f0f/1111/1717\x07${DA1}`)).toBe("tcord-dark");
  expect(await run("auto", null)).toBe("tcord-dark");
  expect(await run("auto", null, { COLORFGBG: "0;15" })).toBe("tcord-light");
  expect(await run("auto", `\x1b]11;rgb:ffff/ffff/ffff\x07`, { NO_COLOR: "1" })).toBe("mono");
  // no-color.org: user configuration overrides NO_COLOR.
  expect(await run("tcord-high-contrast", null, { NO_COLOR: "1" })).toBe("tcord-high-contrast");
});

test("COLORFGBG: light backgrounds are 7 and 9–15", () => {
  expect(colorFgBgIsLight("15;0")).toBe(false);
  expect(colorFgBgIsLight("0;default;15")).toBe(true);
  expect(colorFgBgIsLight("0;8")).toBe(false);
  expect(colorFgBgIsLight(undefined)).toBeNull();
  expect(colorFgBgIsLight("x")).toBeNull();
});
