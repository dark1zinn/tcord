/* eslint-disable no-control-regex -- these match terminal escape sequences */
/** From the `wv` project, reduced like the code it tests. */
import { describe, expect, test } from "bun:test";
import { deflateSync, inflateSync } from "node:zlib";
import { DIACRITICS, PLACEHOLDER } from "../../../src/tui/images/diacritics.ts";
import {
  CHUNK,
  deleteSequence,
  idColor,
  KittyImages,
  type KittyOptions,
  placeholderRow,
  transmitChunks,
  type Upload,
} from "../../../src/tui/images/kitty.ts";

/** Pixels that hardly compress, so that they take several parts. */
function noise(size: number, seed = 1): Upload & { rgba: Uint8Array } {
  const rgba = new Uint8Array(size * size * 4);
  let state = seed;
  for (let index = 0; index < rgba.length; index++) {
    state = (state * 1103515245 + 12345) >>> 0;
    rgba[index] = state >>> 24;
  }
  return { width: size, height: size, rgba, zlib: deflateSync(rgba) };
}

const flat = (size: number): Upload => ({
  width: size,
  height: size,
  zlib: deflateSync(new Uint8Array(size * size * 4).fill(200)),
});

interface Command {
  keys: Record<string, string>;
  payload: string;
}

function parse(sequence: string): Command {
  const match = /^\x1b_G([^;\x1b]*);?(.*)\x1b\\$/s.exec(sequence);
  if (!match) throw new Error(`not a graphics command: ${JSON.stringify(sequence.slice(0, 40))}`);
  const [, keys = "", payload = ""] = match;
  return {
    keys: Object.fromEntries(keys.split(",").map((pair) => pair.split("=") as [string, string])),
    payload,
  };
}

/** An output that records what it took, and can refuse or throw. */
function recorder(answer: (bytes: Uint8Array, call: number) => boolean = () => true) {
  const taken: string[] = [];
  let calls = 0;
  const write = (bytes: Uint8Array): boolean => {
    const accepted = answer(bytes, calls++);
    if (accepted) taken.push(new TextDecoder().decode(bytes));
    return accepted;
  };
  const commands = (): Command[] =>
    taken
      .join("")
      .split(/(?=\x1b_G)/)
      .filter(Boolean)
      .map(parse);
  return { write, taken, commands };
}

const images = (options: Partial<KittyOptions> = {}): KittyImages =>
  new KittyImages({ tmux: false, random: () => 0, ...options });

describe("sending a picture", () => {
  test("goes in parts, and arrives whole", () => {
    const picture = noise(64);
    const sequences = transmitChunks(picture, { id: 0x123456, cols: 16, rows: 8, tmux: false });
    const [first, ...others] = sequences.map(parse);
    expect(others.length).toBeGreaterThan(2);
    expect(first?.keys).toEqual({
      a: "T",
      U: "1",
      f: "32",
      o: "z",
      t: "d",
      s: "64",
      v: "64",
      i: String(0x123456),
      c: "16",
      r: "8",
      q: "2",
      m: "1",
    });
    others.forEach(({ keys }, index) => {
      expect(keys).toEqual({ q: "2", m: index === others.length - 1 ? "0" : "1" });
    });
    const payloads = [first!, ...others].map(({ payload }) => payload);
    for (const payload of payloads.slice(0, -1)) expect(payload).toHaveLength(CHUNK);
    expect(inflateSync(Buffer.from(payloads.join(""), "base64"))).toEqual(
      Buffer.from(picture.rgba),
    );
  });

  test("wraps each part for tmux", () => {
    const options = { id: 9, cols: 4, rows: 2 };
    const picture = noise(48, 3);
    const plain = transmitChunks(picture, { ...options, tmux: false });
    const wrapped = transmitChunks(picture, { ...options, tmux: true });
    expect(wrapped).toEqual(
      plain.map((part) => `\x1bPtmux;${part.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`),
    );
  });
});

describe("placeholders", () => {
  test("the table is kitty's", () => {
    expect(DIACRITICS).toHaveLength(297);
    expect([DIACRITICS[0], DIACRITICS[1], DIACRITICS.at(-1)]).toEqual([0x0305, 0x030d, 0x1d244]);
    expect(DIACRITICS.toSorted((one, other) => one - other)).toEqual([...DIACRITICS]);
  });

  test("a row is one cell for each column", () => {
    const row = placeholderRow(2, 2, 5);
    expect([...row].map((character) => character.codePointAt(0))).toEqual([
      PLACEHOLDER,
      DIACRITICS[2],
      DIACRITICS[5],
      PLACEHOLDER,
      DIACRITICS[2],
      DIACRITICS[6],
    ]);
    expect(Bun.stringWidth(row)).toBe(2);
    expect(idColor(1)).toBe("#000001");
  });
});

describe("the pictures in the terminal", () => {
  test("are sent once; ids are never 0 and stay within a colour", () => {
    const kitty = images({ random: () => 0.9999999999 });
    let loads = 0;
    const load = (): Upload => {
      loads++;
      return flat(1);
    };
    expect(kitty.use("a", 1, 1, load)).toBe(0xffffff);
    expect(kitty.use("b", 1, 1, load)).toBe(1);
    expect(kitty.use("a", 1, 1, load)).toBe(0xffffff);
    expect(loads).toBe(2);
  });

  test("beyond a limit the one used longest ago goes", () => {
    const kitty = images({ maxImages: 3 });
    const output = recorder();
    for (const key of ["a", "b", "c"]) kitty.use(key, 1, 1, () => flat(2));
    kitty.pump(output.write);
    kitty.use("a", 1, 1, () => flat(2));
    output.taken.length = 0;
    kitty.use("d", 1, 1, () => flat(2));
    kitty.pump(output.write);
    const seen = output.commands().map(({ keys }) => [keys.a, keys.i]);
    expect(seen).toEqual([
      ["d", "2"],
      ["T", "4"],
    ]);
    expect(kitty.use("b", 1, 1, () => flat(2))).toBe(5);
  });

  test("large pictures count by their size", () => {
    const kitty = images({ maxBytes: 100 * 100 * 4 * 2 });
    const output = recorder();
    for (const key of ["a", "b", "c"]) {
      kitty.use(key, 1, 1, () => flat(100));
      kitty.pump(output.write);
    }
    expect(output.commands().filter(({ keys }) => keys.a === "d")).toHaveLength(1);
  });

  test("one that went before it was sent is not sent at all", () => {
    const kitty = images({ maxImages: 1 });
    const output = recorder();
    kitty.use("a", 1, 1, () => flat(2));
    kitty.use("b", 1, 1, () => flat(2));
    kitty.pump(output.write);
    const sent = output.commands().filter(({ keys }) => keys.a === "T");
    expect(sent.map(({ keys }) => keys.i)).toEqual(["2"]);
  });

  test("a full output gets the rest later, without loss or repetition", () => {
    const picture = noise(64);
    const expected = transmitChunks(picture, { id: 1, cols: 4, rows: 4, tmux: false }).join("");
    const kitty = images();
    const output = recorder((bytes, call) => {
      if (bytes.length > 5000) throw new RangeError("too much");
      return call % 2 === 1;
    });
    kitty.use("a", 4, 4, () => picture);
    let rounds = 1;
    while (!kitty.pump(output.write)) rounds++;
    expect(rounds).toBeGreaterThan(1);
    expect(output.taken.join("")).toBe(expected);
  });

  test("a part the output can never take gives the picture up", () => {
    const kitty = images();
    let accepted = 0;
    const output = recorder((bytes) => {
      if (bytes.length > 5000 || (bytes.length > 100 && accepted > 0)) throw new RangeError("no");
      accepted++;
      return true;
    });
    kitty.use("a", 4, 4, () => noise(96));
    expect(kitty.pump(output.write)).toBe(true);
    expect(output.commands().at(-1)).toEqual({ keys: { q: "2", m: "0" }, payload: "" });
    expect(kitty.use("a", 4, 4, () => noise(96))).toBeNull();
  });

  test("after a reset they are sent again, and one sent halfway is ended first", () => {
    const kitty = images();
    let left = 1;
    const output = recorder((bytes) => {
      if (bytes.length > 5000) throw new RangeError("too much");
      return left-- > 0;
    });
    const id = kitty.use("a", 4, 4, () => noise(64));
    expect(kitty.pump(output.write)).toBe(false);
    kitty.reset();
    left = Infinity;
    output.taken.length = 0;
    expect(kitty.use("a", 4, 4, () => noise(64))).toBe(id);
    expect(kitty.pump(output.write)).toBe(true);
    const [end, start] = output.commands();
    expect(end).toEqual({ keys: { q: "2", m: "0" }, payload: "" });
    expect(start?.keys).toMatchObject({ a: "T", i: String(id) });
  });

  test("leaving deletes all of them in one write", () => {
    const kitty = images({ tmux: true });
    const output = recorder();
    kitty.use("a", 1, 1, () => flat(2));
    kitty.use("b", 1, 1, () => flat(2));
    kitty.pump(output.write);
    output.taken.length = 0;
    expect(kitty.deleteAll(output.write)).toBe(true);
    expect(output.taken).toEqual([deleteSequence(1, true) + deleteSequence(2, true)]);
  });
});
