/**
 * Which command was typed, and whether everything typed means something to it. Citty ignores what
 * it does not know, so a typo would run something else than intended. From `wv`, reduced.
 */
import type { ArgsDef, CommandDef } from "citty";

export type Command = CommandDef<ArgsDef>;

/** Citty allows promises and functions for nearly everything. */
export const resolved = async <T>(value: T | Promise<T> | (() => T | Promise<T>)): Promise<T> =>
  typeof value === "function" ? (value as () => T | Promise<T>)() : value;

export interface FoundCommand {
  command: Command;
  /** Such as `["tcord", "config", "get"]`. */
  path: string[];
  /** What follows its name. */
  args: string[];
}

export async function findCommand(root: Command, argv: string[]): Promise<FoundCommand> {
  const found: FoundCommand = { command: root, path: ["tcord"], args: argv };
  for (;;) {
    const [name = ""] = found.args;
    const commands = (await resolved(found.command.subCommands)) ?? {};
    const next = Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (!next) return found;
    found.command = await resolved(next);
    found.path.push(name);
    found.args = found.args.slice(1);
  }
}

/** What is wrong with the arguments, or null. */
export async function problemWith({ command, args }: FoundCommand): Promise<string | null> {
  const commands = (await resolved(command.subCommands)) ?? {};
  const definitions = Object.entries((await resolved(command.args)) ?? {});
  const words = definitions.filter(([, { type }]) => type === "positional");
  let given = 0;
  for (const arg of args) {
    if (arg.startsWith("-")) {
      const isKnown = definitions.some(([name, { type }]) => {
        return type === "boolean" && arg === `--${name}`;
      });
      if (!isKnown) return `Unknown option ${arg}`;
    } else if (Object.keys(commands).length > 0) return `Unknown command ${arg}`;
    else if (++given > words.length) return `Unexpected argument ${arg}`;
  }
  if (Object.keys(commands).length > 0) return "Which command?";
  const missing = words[given];
  return missing ? `Missing ${missing[0].toUpperCase()}` : null;
}
