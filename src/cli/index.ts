/** The command line. */
import { defineCommand, runCommand } from "citty";
import { version } from "../../package.json";
import { resolvePaths } from "../core/paths.ts";
import type { EngineOptions } from "../engine/client.ts";
import { type Command, findCommand, type FoundCommand, problemWith, resolved } from "./args.ts";
import { CliError, type Context, type Interface } from "./context.ts";

/** Commands are loaded when they are used: most need the engine, which takes a while to unpack. */
export const rootCommand = (context: Context): Command => {
  const root: Command = defineCommand({
    meta: { description: "Discord in the terminal. Without a command, the interface opens." },
    subCommands: {
      login: () => import("./commands/account.ts").then(({ login }) => login(context)),
      logout: () => import("./commands/account.ts").then(({ logout }) => logout(context)),
      config: () => import("./commands/config.ts").then(({ config }) => config(context)),
      doctor: () => import("./commands/doctor.ts").then(({ doctor }) => doctor(context)),
      completions: () =>
        import("./commands/completions.ts").then(({ completions }) => completions(() => root)),
      "self-test": () =>
        import("./commands/self-test.ts").then(({ selfTest }) => selfTest(context)),
    },
  });
  return root;
};

const OPTIONS = `
Options:
  --config FILE     Use other settings
  --debug           Write a log
  --server ADDRESS  For tests: use a server on this machine instead of Discord
  -h, --help        Show this, or the help of a command
  -v, --version     Print the version`;

async function helpFor({ command, path }: FoundCommand): Promise<string> {
  const commands = Object.entries((await resolved(command.subCommands)) ?? {});
  const args = Object.entries((await resolved(command.args)) ?? {});
  const describe = async (name: string, child: Command): Promise<string> =>
    `  ${name.padEnd(16)}  ${(await resolved(child.meta))?.description ?? ""}`;
  const usage = [
    ...path,
    ...(commands.length > 0 ? ["[command]"] : []),
    ...args.map(([name, { type }]) => (type === "positional" ? name.toUpperCase() : `[--${name}]`)),
  ];
  const lines = [
    `Usage: ${usage.join(" ")}`,
    "",
    (await resolved(command.meta))?.description ?? "",
  ];
  if (commands.length > 0) lines.push("", "Commands:");
  for (const [name, child] of commands) lines.push(await describe(name, await resolved(child)));
  if (args.length > 0) lines.push("");
  for (const [name, { type, description = "" }] of args) {
    const shown = type === "positional" ? name.toUpperCase() : `--${name}`;
    lines.push(`  ${shown.padEnd(16)}  ${description}`);
  }
  return `${lines.join("\n")}\n${path.length === 1 ? OPTIONS : ""}`;
}

/** The engine's options for a test server such as test/fakes/discord.ts. */
export const testServer = (address: string): EngineOptions => ({
  apiBase: address,
  gatewayUrl: `${address.replace(/^http/, "ws")}/gateway?v=9&encoding=json`,
  remoteAuthUrl: `${address.replace(/^http/, "ws")}/remote-auth`,
  memoryStore: true,
});

/** Options that work with every command, wherever they stand. */
function takeOptions(argv: readonly string[]) {
  const options = { config: "", server: "", debug: false, help: false, version: false };
  const rest: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    const [name = "", ...value] = arg.split("=");
    if (name === "--config" || name === "--server") {
      const given = value.length > 0 ? value.join("=") : argv[++at];
      if (!given) throw new CliError(`${name} needs a value`, 2);
      options[name === "--config" ? "config" : "server"] = given;
    } else if (arg === "--debug") options.debug = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--version" || arg === "-v") options.version = true;
    else rest.push(arg);
  }
  return { options, rest };
}

/** Runs a command and returns the exit code. */
export async function main(argv: readonly string[], tui: Interface): Promise<number> {
  try {
    const { options, rest } = takeOptions(argv);
    if (options.version) {
      console.log(version);
      return 0;
    }
    const paths = resolvePaths();
    if (options.config) paths.settings = options.config;
    const engine = options.server ? testServer(options.server) : {};
    const { debug } = options;
    const root = rootCommand({ paths, engine, debug, env: process.env, tui });
    const found = await findCommand(root, rest);
    if (options.help) {
      console.log(await helpFor(found));
      return 0;
    }
    if (rest.length === 0) return await tui.open({ paths, engine, debug });
    const problem = await problemWith(found);
    if (problem) throw new CliError(`${problem}\n\n${await helpFor(found)}`, 2);
    await runCommand(found.command, { rawArgs: found.args });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return error instanceof CliError ? error.exitCode : 1;
  }
}
