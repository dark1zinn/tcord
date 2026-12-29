import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultSettings,
  getSetting,
  loadSettings,
  parseSettings,
  parseValue,
  saveSetting,
  setSetting,
  setting,
  SETTING_KEYS,
} from "../../../src/core/config/settings.ts";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tcord-settings-"));
  file = join(dir, "tcord", "settings.toml");
});
afterEach(() => rm(dir, { recursive: true }));

test("a missing file gives the defaults and is not created", async () => {
  expect(await loadSettings(file)).toEqual({ settings: defaultSettings(), warnings: [] });
  expect(await readdir(dir)).toEqual([]);
});

test("a file of the Python version is read", () => {
  const { settings, warnings } = parseSettings(`
    schema_version = 1
    [general]
    language = "pt_BR"
    [appearance]
    theme = "tcord-light"
    message_density = "compact"
    [layout]
    channel_list_width = 40
    [navigation]
    preset = "vim"
    [keymap]
    "cursor.down" = ["j", "down"]
    "app.switcher" = "ctrl+t"`);
  expect(warnings).toEqual([]);
  expect(settings.general.language).toBe("pt_BR");
  expect(settings.appearance).toMatchObject({ theme: "tcord-light", message_density: "compact" });
  expect(settings.layout.channel_list_width).toBe(40);
  expect(settings.keymap).toEqual({ "cursor.down": ["j", "down"], "app.switcher": ["ctrl+t"] });
});

test("bad values fall back one by one and are named", () => {
  const { settings, warnings } = parseSettings(`
    layout = 3
    [appearance]
    theme = "nord"
    ascii_only = "yes"
    time_format = "12h"
    [navigation]
    speed = 3
    [extra]
    [keymap]
    "app.quit" = 5`);
  expect(settings.appearance).toEqual({ ...defaultSettings().appearance, time_format: "12h" });
  expect(settings.keymap).toEqual({});
  expect(warnings).toEqual([
    "Invalid settings reset to defaults: layout, appearance.theme, appearance.ascii_only, keymap.app.quit",
    "Unknown settings ignored: navigation.speed, extra",
  ]);
});

test("saving keeps the rest of the file and makes it private", async () => {
  await saveSetting(file, "appearance.theme", "mono");
  await Bun.write(file, `# mine\n${await Bun.file(file).text()}ascii_only = false # why\n`);
  await saveSetting(file, "appearance.ascii_only", true);
  await saveSetting(file, "layout.channel_list_width", 30);
  expect(await Bun.file(file).text()).toBe(
    '# mine\n[appearance]\ntheme = "mono"\nascii_only = true # why\n\n[layout]\nchannel_list_width = 30\n',
  );
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(await readdir(join(dir, "tcord"))).toEqual(["settings.toml"]);
});

test("a link to the settings stays a link", async () => {
  const target = join(dir, "dotfiles.toml");
  await Bun.write(target, "");
  const link = join(dir, "link.toml");
  await symlink(target, link);
  await saveSetting(link, "general.save_drafts", false);
  expect(await Bun.file(target).text()).toContain("save_drafts = false");
});

test("a broken file is reported and never overwritten", async () => {
  await Bun.write(file, "[appearance\n");
  const { settings, warnings } = await loadSettings(file);
  expect(settings).toEqual(defaultSettings());
  expect(warnings).toHaveLength(1);
  await expect(saveSetting(file, "appearance.theme", "mono")).rejects.toThrow("TOML");
  expect(await Bun.file(file).text()).toBe("[appearance\n");
});

test("every setting can be read, typed and set", () => {
  const settings = defaultSettings();
  for (const key of SETTING_KEYS) {
    const definition = setting(key)!;
    expect(getSetting(settings, key)).toBe(definition.initial);
    expect(parseValue(definition, String(definition.initial))).toBe(definition.initial);
    expect(parseValue(definition, "nonsense")).toBeUndefined();
    setSetting(settings, key, definition.initial);
  }
  expect(settings).toEqual(defaultSettings());
  expect(setting("constructor.name")).toBeUndefined();
  expect(parseValue(setting("layout.channel_list_width")!, "99")).toBeUndefined();
});
