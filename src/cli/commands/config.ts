/** `tcord config`: read and change settings.toml. */
import { defineCommand } from "citty";
import {
  getSetting,
  isAllowed,
  loadSettings,
  parseValue,
  saveSetting,
  type Setting,
  setting,
  SETTING_KEYS,
  type SettingKey,
} from "../../core/config/settings.ts";
import { CliError, type Context } from "../context.ts";

/** Every value, or the range. */
export const allowedValues = (definition: Setting): string[] => {
  switch (definition.kind) {
    case "choice":
      return [...definition.options];
    case "flag":
      return ["true", "false"];
    case "range":
      return [`${definition.min}-${definition.max}`];
  }
};

function definitionOf(key: string): { key: SettingKey; definition: Setting } {
  const definition = setting(key);
  if (definition) return { key: key as SettingKey, definition };
  if (key.startsWith("keymap.")) {
    throw new CliError("Keys are changed in the file; `tcord config path` says where it is.");
  }
  throw new CliError(`Unknown setting ${key}. \`tcord config list\` shows all of them.`, 2);
}

const KEY = {
  type: "positional",
  required: true,
  description: "Such as appearance.theme",
} as const;

export const config = ({ paths, tui }: Context) =>
  defineCommand({
    meta: { description: "Show and change the settings" },
    subCommands: {
      list: defineCommand({
        meta: { description: "Print every setting with its value and what it can be" },
        async run() {
          const { settings } = await loadSettings(paths.settings);
          for (const key of SETTING_KEYS) {
            const value = getSetting(settings, key);
            console.log(`${key} = ${value}  (${allowedValues(setting(key)!).join(", ")})`);
          }
        },
      }),
      get: defineCommand({
        meta: { description: "Print the value of a setting" },
        args: { key: KEY },
        async run({ args }) {
          const { key } = definitionOf(args.key);
          const { settings } = await loadSettings(paths.settings);
          console.log(String(getSetting(settings, key)));
        },
      }),
      set: defineCommand({
        meta: { description: "Change a setting" },
        args: {
          key: KEY,
          value: { type: "positional", required: true, description: "The new value" },
        },
        async run({ args }) {
          const { key, definition } = definitionOf(args.key);
          const value = parseValue(definition, args.value);
          if (value === undefined || !isAllowed(definition, value)) {
            const allowed = allowedValues(definition).join(", ");
            throw new CliError(`${key} cannot be ${args.value}. Allowed: ${allowed}`, 2);
          }
          await saveSetting(paths.settings, key, value);
        },
      }),
      path: defineCommand({
        meta: { description: "Print where the settings are kept" },
        run: () => console.log(paths.settings),
      }),
      check: defineCommand({
        meta: { description: "Look for mistakes in the file" },
        async run() {
          const { settings, warnings } = await loadSettings(paths.settings);
          const problems = [...warnings, ...(await tui.keymapProblems(settings))];
          if (problems.length > 0) throw new CliError(problems.join("\n"));
          console.log(`${paths.settings} is fine.`);
        },
      }),
    },
  });
