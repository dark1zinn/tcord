import { describe, expect, test } from "bun:test";
import { setTomlValue, type TomlValue } from "../../../src/core/config/edit.ts";

const set = setTomlValue;

describe("setTomlValue: replacing", () => {
  test("keeps the inline comment and the surrounding layout", () => {
    const src = "[playback]\nvolume_step   =  5   # step size\ngapless = true\n";
    expect(set(src, "playback.volume_step", 10)).toBe(
      "[playback]\nvolume_step   =  10   # step size\ngapless = true\n",
    );
  });

  test("finds the key in a sub-table, not in a same-named key elsewhere", () => {
    const src = '[ui]\nprotocol = "x"\n\n[ui.images]\nprotocol = "auto" # p\n';
    expect(set(src, "ui.images.protocol", "kitty")).toBe(
      '[ui]\nprotocol = "x"\n\n[ui.images]\nprotocol = "kitty" # p\n',
    );
  });

  test("dotted keys inside a table and quoted keys", () => {
    const src = '[playback]\neq.preset = "flat"\n"we ird".x = 1\n';
    expect(set(src, "playback.eq.preset", "bass")).toBe(
      '[playback]\neq.preset = "bass"\n"we ird".x = 1\n',
    );
    expect(set(src, "playback.we ird.x", 2)).toBe(
      '[playback]\neq.preset = "flat"\n"we ird".x = 2\n',
    );
  });

  test("a multi-line array is replaced as a whole, comments after it kept", () => {
    const src = "[sources]\norder = [\n  'local', # first\n  'ytmusic',\n] # why\nnext = 1\n";
    expect(set(src, "sources.order", ["ytmusic", "local"])).toBe(
      '[sources]\norder = ["ytmusic", "local"] # why\nnext = 1\n',
    );
  });

  test("an inline table value is replaced as a whole", () => {
    const src = "[playback]\neq = { preset = 'bass', custom = [1, 2] } # x\n";
    expect(set(src, "playback.eq", "flat")).toBe('[playback]\neq = "flat" # x\n');
  });

  test("a key inside an inline table is replaced or added there", () => {
    const src = "[playback]\neq = { preset = 'bass' }\nempty = {}\n";
    expect(set(src, "playback.eq.preset", "flat")).toBe(
      '[playback]\neq = { preset = "flat" }\nempty = {}\n',
    );
    expect(set(src, "playback.eq.custom", [1, -2.5])).toBe(
      "[playback]\neq = { preset = 'bass', custom = [1, -2.5] }\nempty = {}\n",
    );
    expect(set(src, "playback.empty.a", true)).toBe(
      "[playback]\neq = { preset = 'bass' }\nempty = { a = true }\n",
    );
  });

  test("multi-line strings with embedded quotes are replaced whole", () => {
    const src = '[library]\ntemplate = """\na ""quoted"" \\""" b"""""\nformat = "opus"\n';
    expect(set(src, "library.template", "{title}")).toBe(
      '[library]\ntemplate = "{title}"\nformat = "opus"\n',
    );
  });

  test("strings are escaped", () => {
    const out = set("[ui]\ntheme = 'x'\n", "ui.theme", 'a"b\\c\nd\u0001');
    expect(out).toBe('[ui]\ntheme = "a\\"b\\\\c\\nd\\u0001"\n');
    expect(Bun.TOML.parse(out)).toEqual({ ui: { theme: 'a"b\\c\nd\u0001' } });
  });

  test("date-times with a space and a comment", () => {
    const src = "[a]\nwhen = 1979-05-27 07:32:00Z # dt\n";
    expect(set(src, "a.when", "now")).toBe('[a]\nwhen = "now" # dt\n');
  });
});

describe("setTomlValue: inserting", () => {
  test("goes after the table's last entry, before the next table's comments", () => {
    const src = "[playback]\nvolume_step = 5\n\n# ui settings\n[ui]\nkeymap = 'vim'\n";
    expect(set(src, "playback.gapless", false)).toBe(
      "[playback]\nvolume_step = 5\ngapless = false\n\n# ui settings\n[ui]\nkeymap = 'vim'\n",
    );
  });

  test("an empty table gets the key right after its header, indented like its peers elsewhere", () => {
    expect(set("[ui] # ui\n\n[sync]\n", "ui.mouse", false)).toBe(
      "[ui] # ui\nmouse = false\n\n[sync]\n",
    );
    expect(set("[ui]\n  a = 1\n", "ui.b", 2)).toBe("[ui]\n  a = 1\n  b = 2\n");
  });

  test("a missing table is appended with a blank line before it", () => {
    expect(set("# header\n[ui]\nmouse = true", "sync.interval", "1h")).toBe(
      '# header\n[ui]\nmouse = true\n\n[sync]\ninterval = "1h"\n',
    );
    expect(set("[ui]\nmouse = true\n\n", "sync.interval", "1h")).toBe(
      '[ui]\nmouse = true\n\n[sync]\ninterval = "1h"\n',
    );
    expect(set("", "ui.images.protocol", "kitty")).toBe('[ui.images]\nprotocol = "kitty"\n');
  });

  test("a sub-table missing below an existing table gets its own header", () => {
    expect(set("[ui]\nmouse = true\n", "ui.images.protocol", "none")).toBe(
      '[ui]\nmouse = true\n\n[ui.images]\nprotocol = "none"\n',
    );
  });

  test("a table defined by dotted keys gets another dotted key, never a header", () => {
    const src = "[playback]\neq.preset = 'flat'\n[ui]\n";
    const out = set(src, "playback.eq.custom", [1, 2]);
    expect(out).toBe("[playback]\neq.preset = 'flat'\neq.custom = [1, 2]\n[ui]\n");
    expect(Bun.TOML.parse(out)).toEqual({
      playback: { eq: { preset: "flat", custom: [1, 2] } },
      ui: {},
    });
  });

  test("a key in a table without a trailing newline", () => {
    expect(set("[ui]\nmouse = true", "ui.icons", "ascii")).toBe(
      '[ui]\nmouse = true\nicons = "ascii"\n',
    );
  });

  test("CRLF files stay CRLF", () => {
    expect(set("[ui]\r\nmouse = true\r\n", "ui.icons", "ascii")).toBe(
      '[ui]\r\nmouse = true\r\nicons = "ascii"\r\n',
    );
    expect(set("[ui]\r\nmouse = true\r\n", "sync.interval", "2h")).toBe(
      '[ui]\r\nmouse = true\r\n\r\n[sync]\r\ninterval = "2h"\r\n',
    );
  });
});

describe("setTomlValue: refusals", () => {
  test("array of tables", () => {
    expect(() => set("[[servers]]\nname = 'a'\n", "servers.name", "b")).toThrow(/array of tables/);
  });

  test("a key below a value that isn't a table", () => {
    expect(() => set("[playback]\neq = [1]\n", "playback.eq.preset", "flat")).toThrow(
      /playback\.eq is not a table/,
    );
  });

  test("setting a table to a value", () => {
    expect(() => set("[ui.images]\nprotocol = 'auto'\n", "ui.images", "x")).toThrow(/is a table/);
    expect(() => set("[ui]\nimages.protocol = 'auto'\n", "ui.images", "x")).toThrow(/is a table/);
  });

  test("invalid TOML", () => {
    expect(() => set("[ui\nmouse = true\n", "ui.mouse", false)).toThrow(/invalid TOML/);
  });
});

// ── property test ────────────────────────────────────────────────────────────

const BASE = `# wv config
title = "x"   # a root key

[library]
root = "~/Music"  # where
format = 'opus'
template = """
multi {line}
"""

[playback]
volume_step = 5
eq = { preset = "flat", custom = [0, 0] }
gains = [
  1, # one
  -2.5,
]
nested.deep = true

# comment for ui
[ui.images]
protocol = "kitty"   # proto

[[servers]]
name = "a"
`;

const KEYS = [
  "title",
  "library.root",
  "library.format",
  "library.template",
  "library.new_key",
  "playback.volume_step",
  "playback.eq.preset",
  "playback.eq.custom",
  "playback.eq.extra",
  "playback.gains",
  "playback.nested.deep",
  "playback.nested.other",
  "playback.we ird",
  "ui.images.protocol",
  "ui.images.mode",
  "ui.keymap",
  "sync.interval",
  "a.b.c",
];

/** Deterministic PRNG (mulberry32) so failures reproduce. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomValue(r: () => number, depth = 0): TomlValue {
  const kind = Math.floor(r() * (depth > 0 ? 4 : 5));
  if (kind === 0) {
    const chars = ["a", "Z", " ", '"', "'", "\\", "\n", "\t", "#", "=", "[", "é", "🎵", "\u0007"];
    return Array.from(
      { length: Math.floor(r() * 8) },
      () => chars[Math.floor(r() * chars.length)],
    ).join("");
  }
  if (kind === 1) return Math.floor(r() * 2000) - 1000;
  if (kind === 2) return Math.round((r() - 0.5) * 1e4) / 100;
  if (kind === 3) return r() < 0.5;
  return Array.from({ length: Math.floor(r() * 4) }, () => randomValue(r, depth + 1));
}

function withKey(obj: Record<string, unknown>, key: string, value: unknown) {
  const parts = key.split(".");
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    cur[p] ??= {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts.at(-1) as string] = value;
  return obj;
}

describe("setTomlValue: random edits", () => {
  for (const nl of ["\n", "\r\n"]) {
    test(`only the edited entry changes (${JSON.stringify(nl)})`, () => {
      const r = rng(nl.length);
      for (let n = 0; n < 300; n++) {
        let src = BASE.replaceAll("\n", nl);
        // Apply 1–3 edits in a row so later edits also run on edited files.
        for (let step = 0; step < 1 + Math.floor(r() * 3); step++) {
          const key = KEYS[Math.floor(r() * KEYS.length)] as string;
          const value = randomValue(r);
          const before = Bun.TOML.parse(src) as Record<string, unknown>;
          const existed = key
            .split(".")
            .reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], before);
          const out = setTomlValue(src, key, value);
          expect(Bun.TOML.parse(out)).toEqual(withKey(before, key, value));

          const a = src.split(nl);
          const b = out.split(nl);
          let pre = 0;
          while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
          let suf = 0;
          while (
            suf < a.length - pre &&
            suf < b.length - pre &&
            a[a.length - 1 - suf] === b[b.length - 1 - suf]
          )
            suf++;
          const removed = a.length - pre - suf;
          const added = b.length - pre - suf;
          // A replaced value spans at most the old entry's lines (the 4-line array).
          // An insert removes nothing, except the one line of an inline table it extends.
          if (existed === undefined) expect(removed).toBe(key.startsWith("playback.eq.") ? 1 : 0);
          else expect(removed).toBeLessThanOrEqual(4);
          expect(added).toBeLessThanOrEqual(3);
          src = out;
        }
      }
    });
  }
});
