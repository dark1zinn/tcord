/** The command line. Commands are loaded when used, so that `--version` answers at once. */
import { parseArgs } from "node:util";
import { version } from "../../package.json";
import { type Paths, resolvePaths } from "../core/paths.ts";
import type { EngineOptions } from "../engine/client.ts";

const HELP = `Tcord ${version}: Discord in the terminal

  tcord                  Open the interface.
  tcord self-test        Check that this build works, without an account.
  tcord --version
  tcord --help

  --config <file>        Use other settings.
  --debug                Write a log.
  --server <address>     For tests: use a server on this machine instead of Discord,
                         and do not save the login. With self-test, also log in,
                         connect, read and send there.
`;

/** Opens the interface. It is passed in, because commands never load it. */
type OpenInterface = (options: {
  paths: Paths;
  engine: EngineOptions;
  debug: boolean;
}) => Promise<number>;

/** The engine's options for a test server such as test/fakes/discord.ts. */
export const testServer = (address: string): EngineOptions => ({
  apiBase: address,
  gatewayUrl: `${address.replace(/^http/, "ws")}/gateway?v=9&encoding=json`,
  remoteAuthUrl: `${address.replace(/^http/, "ws")}/remote-auth`,
  memoryStore: true,
});

/** Runs a command and returns the exit code. */
export async function main(argv: string[], openInterface: OpenInterface): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string" },
        debug: { type: "boolean", default: false },
        help: { type: "boolean", short: "h" },
        server: { type: "string" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    return misused(error instanceof Error ? error.message : String(error));
  }
  const { positionals, values } = parsed;
  const [command, ...rest] = positionals;
  if (values.version) {
    console.log(version);
    return 0;
  }
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (rest.length > 0) return misused(`Unexpected argument '${rest[0]}'`);
  if (command !== undefined && command !== "self-test") {
    return misused(`Unknown command '${command}'`);
  }
  const { config, debug, server } = values;
  try {
    if (command === undefined) {
      const paths = resolvePaths();
      if (config !== undefined) paths.settings = config;
      return await openInterface({ paths, debug, engine: server ? testServer(server) : {} });
    }
    // Not a static import: that would unpack and load the engine for `--version` as well, and a
    // failure to load it could not be reported here.
    const { selfTest } = await import("./self-test.ts");
    return await selfTest(server === undefined ? null : testServer(server));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function misused(reason: string): number {
  console.error(`${reason}\n\n${HELP}`);
  return 2;
}
