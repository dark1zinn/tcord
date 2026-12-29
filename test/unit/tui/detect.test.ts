import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  colorFgBgIsLight,
  parseOsc11,
  queryBackground,
  resolveThemeName,
} from "../../../src/tui/theme/detect.ts";

/** A TTY stdin whose terminal answers each query write with `reply` (or nothing). */
class FakeTty extends EventEmitter {
  isTTY = true;
  isRaw = false;
  rawCalls: boolean[] = [];
  paused = true;
  written: string[] = [];
  constructor(private readonly reply: string | null) {
    super();
  }
  setRawMode(on: boolean) {
    this.isRaw = on;
    this.rawCalls.push(on);
  }
  resume() {
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
  /** The output side: the terminal answers on stdin. */
  out = {
    isTTY: true,
    write: (s: string) => {
      this.written.push(s);
      // Split the reply in two chunks: real terminals may deliver it piecewise.
      if (this.reply !== null) {
        const r = this.reply;
        queueMicrotask(() => {
          this.emit("data", Buffer.from(r.slice(0, 5), "latin1"));
          this.emit("data", Buffer.from(r.slice(5), "latin1"));
        });
      }
    },
  };
}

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
  const tty = new FakeTty(`\x1b]11;rgb:f7f7/f8f8/fafa\x1b\\${DA1}`);
  const rgb = await queryBackground(tty, tty.out, 1000);
  expect(rgb).toBe("#f7f8fa");
  expect(tty.written.join("")).toBe("\x1b]11;?\x1b\\\x1b[c");
  expect(tty.rawCalls).toEqual([true, false]);
  expect(tty.paused).toBe(true);
  expect(tty.listenerCount("data")).toBe(0);
});

test("a DA1 reply without OSC 11 ends the query at once (no timeout wait)", async () => {
  const tty = new FakeTty(DA1);
  const started = performance.now();
  expect(await queryBackground(tty, tty.out, 10_000)).toBeNull();
  expect(performance.now() - started).toBeLessThan(1000);
});

test("silence times out to null", async () => {
  const tty = new FakeTty(null);
  expect(await queryBackground(tty, tty.out, 5)).toBeNull();
  expect(tty.listenerCount("data")).toBe(0);
});

test("no query without a TTY on both ends", async () => {
  const tty = new FakeTty(DA1);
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
    const tty = new FakeTty(reply);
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
