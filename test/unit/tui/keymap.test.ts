import { describe, expect, jest, test } from "bun:test";
import { ACTION_IDS, type Focus } from "../../../src/tui/keymap/actions.ts";
import { KeyReader, Keymap, SEQUENCE_MS } from "../../../src/tui/keymap/keymap.ts";
import {
  displaySequence,
  isTyped,
  type KeyEventLike,
  keysFromEvent,
  parseSequence,
} from "../../../src/tui/keymap/keys.ts";

const PRESETS = ["standard", "vim", "helix"] as const;
const PANES: Focus[] = ["servers", "channels", "messages", "composer", "other"];

const press = (name: string, sequence = name, modifiers: Partial<KeyEventLike> = {}): string[] =>
  keysFromEvent({ name, sequence, ctrl: false, meta: false, shift: false, ...modifiers });

describe("keys", () => {
  test("events become keys, whichever protocol the terminal speaks", () => {
    expect(press("j")).toEqual(["j"]);
    expect(press("g", "G", { shift: true })).toEqual(["G"]);
    expect(press("g", "\x1b[103;2u", { shift: true })).toEqual(["G"]);
    expect(press("?", "?")).toEqual(["?"]);
    expect(press("return", "\r")).toEqual(["enter"]);
    expect(press("return", "\x1b[13;2u", { shift: true })).toEqual(["shift+enter"]);
    expect(press("space", " ")).toEqual(["space"]);
    expect(press("d", "\x04", { ctrl: true })).toEqual(["ctrl+d"]);
    expect(press("a", "\x1ba", { meta: true })).toEqual(["alt+a"]);
    expect(press("down", "\x1b[1;7B", { ctrl: true, meta: true })).toEqual(["ctrl+alt+down"]);
    expect(press("f3", "\x1bOR")).toEqual(["f3"]);
    expect(press("+", "+")).toEqual(["+"]);
  });

  test("Ctrl+J is a key of its own in classic terminals", () => {
    expect(press("linefeed", "\n")).toEqual(["ctrl+j"]);
    expect(press("j", "\x1b[106;5u", { ctrl: true })).toEqual(["ctrl+j"]);
  });

  test("two quick Escapes are two, and unclear chords are none", () => {
    expect(press("escape", "\x1b\x1b", { meta: true })).toEqual(["escape", "escape"]);
    expect(press("r", "\x1b[114;6u", { ctrl: true, shift: true })).toEqual([]);
    expect(press("j", "j", { eventType: "release" })).toEqual([]);
    expect(press("j", "j", { super: true })).toEqual([]);
  });

  test("written keys are read", () => {
    expect(parseSequence("g g")).toEqual(["g", "g"]);
    expect(parseSequence("Alt+Ctrl+Down")).toEqual(["ctrl+alt+down"]);
    expect(parseSequence("esc")).toEqual(["escape"]);
    expect(parseSequence("shift+g")).toEqual(["G"]);
    expect(parseSequence("+")).toEqual(["+"]);
    expect(parseSequence("ctrl++")).toEqual(["ctrl+plus"]);
    for (const wrong of ["", "hyper+j", "ctrl+", "nope", "ctrl+shift+r", "shift+/"]) {
      expect(parseSequence(wrong)).toBeNull();
    }
    expect(displaySequence(["ctrl+d"])).toBe("Ctrl+D");
    expect(displaySequence(["g", "g"])).toBe("g g");
    expect(displaySequence(["shift+f6"])).toBe("Shift+F6");
    expect(displaySequence(["ctrl+plus"])).toBe("Ctrl++");
  });

  test("keys that type text are known", () => {
    for (const typed of ["j", "G", "enter", "tab", "shift+tab", "left", "space"]) {
      expect(isTyped(typed)).toBe(true);
    }
    for (const command of ["ctrl+k", "alt+a", "f1", "shift+f6", "ctrl+alt+down"]) {
      expect(isTyped(command)).toBe(false);
    }
  });
});

describe.each(PRESETS)("the %s preset", (preset) => {
  const keymap = new Keymap(preset);

  test("has no conflicts and a key for nearly every action", () => {
    expect(keymap.conflicts()).toEqual([]);
    const without = ACTION_IDS.filter((id) => keymap.keys(id).length === 0);
    // These are in the menus only.
    expect(without).toEqual(["app.logout", "guild.direct"]);
  });

  test("avoids keys that terminals confuse or keep", () => {
    const forbidden = /^(ctrl\+[imhb[]|ctrl\+shift\+.)$/;
    for (const id of ACTION_IDS) {
      for (const key of keymap.keys(id).flat()) expect(key).not.toMatch(forbidden);
    }
  });

  test("the important keys work in every pane, also while typing", () => {
    const everywhere = {
      "ctrl+k": "app.switcher",
      "ctrl+p": "app.palette",
      "ctrl+q": "app.quit",
      f1: "app.help",
      f2: "app.settings",
      f3: "channel.next_unread",
      f6: "focus.next",
      f7: "focus.channels",
      "alt+a": "channel.next_unread",
      "alt+down": "channel.next",
    } as const;
    for (const focus of PANES) {
      for (const [key, action] of Object.entries(everywhere)) {
        expect(keymap.find([key], focus)).toBe(action);
      }
    }
  });

  test("moving works outside the composer, and letters type inside it", () => {
    for (const focus of PANES) {
      const moves = focus !== "composer";
      expect(keymap.find(["j"], focus)).toBe(moves ? "cursor.down" : null);
      expect(keymap.find(["down"], focus)).toBe(moves ? "cursor.down" : null);
      expect(keymap.find(["g"], focus)).toBe(moves ? "more" : null);
      expect(keymap.find(["tab"], focus)).toBe(moves ? "focus.next" : null);
    }
    expect(keymap.find(["enter"], "composer")).toBe("composer.send");
    expect(keymap.find(["up"], "composer")).toBe("composer.edit_last");
  });

  test("message actions need the message list", () => {
    for (const focus of PANES) {
      const found = keymap.find(["r"], focus);
      expect(found).toBe(focus === "messages" ? "message.reply" : null);
    }
  });
});

test("the presets differ in a few keys only", () => {
  expect(new Keymap("vim").find(["d"], "messages")).toBe("more");
  expect(new Keymap("vim").find(["d", "d"], "messages")).toBe("message.delete");
  expect(new Keymap("helix").find(["c"], "messages")).toBe("message.edit");
  expect(new Keymap("helix").find(["g", "e"], "channels")).toBe("cursor.bottom");
  expect(new Keymap("standard").find([":"], "messages")).toBeNull();
});

test("the user's keys replace the preset's for that action", () => {
  const keymap = new Keymap("standard", {
    "app.switcher": ["ctrl+t", "g s"],
    "message.reply": ["a"],
  });
  expect(keymap.warnings).toEqual([]);
  expect(keymap.find(["ctrl+t"], "composer")).toBe("app.switcher");
  expect(keymap.find(["ctrl+k"], "composer")).toBeNull();
  expect(keymap.find(["r"], "messages")).toBeNull();
  expect(keymap.hint("app.switcher", "composer")).toBe("Ctrl+T");
});

test("changes that cannot work are ignored with a reason", () => {
  const keymap = new Keymap("standard", {
    "app.dance": ["x"],
    "message.edit": ["hyper+e"],
    "message.reply": ["g"],
    "message.copy": ["j"],
    "composer.send": ["ctrl+k"],
  });
  expect(keymap.warnings).toEqual([
    "Unknown keymap action app.dance",
    "Invalid key hyper+e for message.edit",
    "Key g for message.reply conflicts with cursor.top; override ignored",
    "Key j for message.copy conflicts with cursor.down; override ignored",
    "Key Ctrl+K for composer.send conflicts with app.switcher; override ignored",
  ]);
  expect(keymap.find(["r"], "messages")).toBe("message.reply");
  // The same key may do something else where the other action does not work.
  expect(new Keymap("standard", { "composer.newline": ["ctrl+d"] }).warnings).toEqual([]);
});

describe("reading keys", () => {
  test("a broken sequence starts anew with the last key", () => {
    const reader = new KeyReader(new Keymap("standard"), () => {});
    expect(reader.read("g", "messages")).toBe("more");
    expect(reader.pending).toEqual(["g"]);
    expect(reader.read("j", "messages")).toBe("cursor.down");
    expect(reader.pending).toEqual([]);
    reader.read("g", "messages");
    expect(reader.read("x", "messages")).toBeNull();
    reader.read("g", "messages");
    // Escape only gives up the sequence.
    expect(reader.read("escape", "messages")).toBe("more");
    expect(reader.pending).toEqual([]);
  });

  test("a sequence ends by itself and says so", () => {
    jest.useFakeTimers();
    try {
      let ended = 0;
      const reader = new KeyReader(new Keymap("standard"), () => (ended += 1));
      reader.read("g", "messages");
      jest.advanceTimersByTime(SEQUENCE_MS - 1);
      expect(reader.pending).toEqual(["g"]);
      jest.advanceTimersByTime(1);
      expect([reader.pending, ended]).toEqual([[], 1]);
      reader.read("j", "messages");
      jest.advanceTimersByTime(2 * SEQUENCE_MS);
      expect(ended).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
