/** The command line. Commands are loaded when used, so that `--version` answers at once. */
import { parseArgs } from "node:util";
import { version } from "../../package.json";

const HELP = `Tcord ${version}: Discord in the terminal

This is the rewrite in progress. It has no interface yet.

  tcord self-test [--server <address>]   Check that this build works, without an account.
                                         With a test server on this machine, also log in,
                                         connect, read and send there.
  tcord --version
  tcord --help
`;

/** Runs a command and returns the exit code. */
export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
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
  if (values.help || command === undefined) {
    console.log(HELP);
    return 0;
  }
  if (rest.length > 0) return misused(`Unexpected argument '${rest[0]}'`);
  if (command !== "self-test") return misused(`Unknown command '${command}'`);
  try {
    // Not a static import: that would unpack and load the engine for `--version` as well, and a
    // failure to load it could not be reported here.
    const { selfTest } = await import("./self-test.ts");
    return await selfTest(values.server);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function misused(reason: string): number {
  console.error(`${reason}\n\n${HELP}`);
  return 2;
}
