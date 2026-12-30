/** The settings: what exists, what is allowed, and reading and changing the file. */
import { readText, writePrivate } from "../files.ts";
import { t } from "../i18n.ts";
import { setTomlValue } from "./edit.ts";

interface Choice<T extends string> {
  kind: "choice";
  initial: T;
  options: readonly T[];
}
interface Flag {
  kind: "flag";
  initial: boolean;
}
interface Range {
  kind: "range";
  initial: number;
  min: number;
  max: number;
}
export type Setting = Choice<string> | Flag | Range;

const choice = <const T extends string>(initial: NoInfer<T>, options: readonly T[]): Choice<T> => ({
  kind: "choice",
  initial,
  options,
});
const flag = (initial: boolean): Flag => ({ kind: "flag", initial });

export const THEME_NAMES = [
  "tcord-dark",
  "tcord-light",
  "tcord-high-contrast",
  "gruvbox-dark",
  "gruvbox-light",
  "mono",
] as const;

export const SETTINGS = {
  general: {
    language: choice("auto", ["auto", "en", "pt_BR", "es"]),
    remember_session: flag(true),
    save_drafts: flag(true),
    keep_messages: flag(false),
    resend: choice("automatic", ["automatic", "manual"]),
    resend_minutes: { kind: "range", initial: 10, min: 1, max: 1440 } as Range,
  },
  appearance: {
    theme: choice("auto", ["auto", ...THEME_NAMES]),
    icons: choice("auto", ["auto", "nerd", "unicode"]),
    time_format: choice("24h", ["24h", "12h"]),
    show_timestamps: flag(true),
    message_density: choice("cozy", ["cozy", "compact"]),
    ascii_only: flag(false),
    reduced_motion: flag(false),
    image_protocol: choice("auto", ["auto", "kitty", "halfblock", "off"]),
    show_avatars: flag(true),
    show_images: flag(true),
    animate_media: flag(true),
    tmux_passthrough: flag(true),
  },
  notifications: {
    alerts: choice("desktop", ["off", "bell", "desktop"]),
    show_text: flag(true),
  },
  layout: {
    show_server_rail: flag(true),
    show_channel_list: flag(true),
    channel_list_width: { kind: "range", initial: 28, min: 20, max: 48 } as Range,
    show_inaccessible_channels: flag(false),
  },
  navigation: {
    preset: choice("standard", ["standard", "vim", "helix"]),
    open_focus: choice("messages", ["messages", "composer"]),
    mouse: flag(true),
  },
} as const satisfies Record<string, Record<string, Setting>>;

type ValueOf<S> = S extends Choice<infer T> ? T : S extends Flag ? boolean : number;
type Sections = typeof SETTINGS;

export type Settings = {
  -readonly [S in keyof Sections]: { -readonly [K in keyof Sections[S]]: ValueOf<Sections[S][K]> };
} & {
  /** Action ids with the keys that replace the preset's. */
  keymap: Record<string, string[]>;
};

/** Such as `appearance.theme`. */
export type SettingKey = {
  [S in keyof Sections]: `${S}.${Extract<keyof Sections[S], string>}`;
}[keyof Sections];

export type SettingValue = string | number | boolean;

const table: Record<string, Record<string, Setting>> = SETTINGS;

export const SETTING_KEYS = Object.entries(table).flatMap(([section, entries]) =>
  Object.keys(entries).map((name) => `${section}.${name}`),
) as SettingKey[];

export function setting(key: string): Setting | undefined {
  const [section = "", name = ""] = key.split(".");
  const entries = Object.hasOwn(table, section) ? table[section] : undefined;
  return entries && Object.hasOwn(entries, name) ? entries[name] : undefined;
}

export function isAllowed(definition: Setting, value: unknown): value is SettingValue {
  switch (definition.kind) {
    case "choice":
      return typeof value === "string" && definition.options.includes(value);
    case "flag":
      return typeof value === "boolean";
    case "range":
      return (
        Number.isInteger(value) &&
        Number(value) >= definition.min &&
        Number(value) <= definition.max
      );
  }
}

/** Read a value typed on the command line, or undefined when it is not allowed. */
export function parseValue(definition: Setting, text: string): SettingValue | undefined {
  const value = { choice: text, flag: { true: true, false: false }[text], range: Number(text) }[
    definition.kind
  ];
  return isAllowed(definition, value) ? value : undefined;
}

export function getSetting(settings: Settings, key: SettingKey): SettingValue {
  const [section = "", name = ""] = key.split(".");
  return (settings as unknown as Record<string, Record<string, SettingValue>>)[section]![name]!;
}

export function setSetting(settings: Settings, key: SettingKey, value: SettingValue): void {
  const [section = "", name = ""] = key.split(".");
  (settings as unknown as Record<string, Record<string, SettingValue>>)[section]![name] = value;
}

export function defaultSettings(): Settings {
  const sections = Object.entries(table).map(([section, entries]) => [
    section,
    Object.fromEntries(Object.entries(entries).map(([name, { initial }]) => [name, initial])),
  ]);
  return { ...Object.fromEntries(sections), keymap: {} } as Settings;
}

export interface LoadedSettings {
  settings: Settings;
  /** What was wrong, in the user's words. The rest of the file still counts. */
  warnings: string[];
}

const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Values that are not allowed fall back to the default. Throws when `text` is not TOML. */
export function parseSettings(text: string): LoadedSettings {
  const settings = defaultSettings();
  const invalid: string[] = [];
  const unknown: string[] = [];
  for (const [section, entries] of Object.entries(Bun.TOML.parse(text))) {
    if (section === "schema_version") continue;
    if (section !== "keymap" && !Object.hasOwn(table, section)) unknown.push(section);
    else if (!isTable(entries)) invalid.push(section);
    else if (section === "keymap") {
      for (const [action, value] of Object.entries(entries)) {
        const keys = typeof value === "string" ? [value] : value;
        if (Array.isArray(keys) && keys.every((key) => typeof key === "string" && key.trim())) {
          settings.keymap[action] = keys as string[];
        } else invalid.push(`keymap.${action}`);
      }
    } else {
      for (const [name, value] of Object.entries(entries)) {
        const key = `${section}.${name}`;
        const definition = setting(key);
        if (!definition) unknown.push(key);
        else if (isAllowed(definition, value)) setSetting(settings, key as SettingKey, value);
        else invalid.push(key);
      }
    }
  }
  const warnings: string[] = [];
  if (invalid.length > 0) {
    warnings.push(t("Invalid settings reset to defaults: {keys}", { keys: invalid.join(", ") }));
  }
  if (unknown.length > 0) {
    warnings.push(t("Unknown settings ignored: {keys}", { keys: unknown.join(", ") }));
  }
  return { settings, warnings };
}

/** Never fails: a file that cannot be read gives the defaults and a warning. */
export async function loadSettings(file: string): Promise<LoadedSettings> {
  try {
    return parseSettings((await readText(file)) ?? "");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const text = t("Couldn't read {path}: {error}. Using default settings.", {
      path: file,
      error: reason,
    });
    return { settings: defaultSettings(), warnings: [text] };
  }
}

/**
 * Change one value in the file and leave the rest of it as it is, comments included. Fails without
 * touching a file that is not valid TOML.
 */
export async function saveSetting(
  file: string,
  key: SettingKey,
  value: SettingValue,
): Promise<void> {
  await writePrivate(file, setTomlValue((await readText(file)) ?? "", key, value));
}
