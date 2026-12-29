/** Questions on the terminal. They go to stderr, so that stdout has only results. */
import { createInterface } from "node:readline/promises";
import { CliError } from "./context.ts";

const CANCELLED = "Cancelled.";

export async function ask(question: string): Promise<string> {
  const { stdin: input, stderr: output } = process;
  if (!input.isTTY) throw new CliError("This needs a terminal.");
  const lines = createInterface({ input, output });
  try {
    const { promise: closed, reject } = Promise.withResolvers<never>();
    // Ctrl+C or Ctrl+D.
    lines.once("close", () => reject(new CliError(CANCELLED)));
    return (await Promise.race([lines.question(question), closed])).trim();
  } finally {
    lines.close();
  }
}

export const confirm = async (question: string): Promise<boolean> =>
  /^y(es)?$/i.test(await ask(`${question} [y/N] `));

/** Read a line without showing it. From `wv`. */
export async function askHidden(question: string): Promise<string> {
  const { stdin: input, stderr: output } = process;
  if (!input.isTTY) throw new CliError("This needs a terminal.");
  output.write(question);
  input.setRawMode(true);
  input.resume();
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let value = "";
  const receive = (bytes: Buffer): void => {
    for (const character of bytes.toString("utf8")) {
      if (character === "\r" || character === "\n") return resolve(value);
      if (character === "\x03" || character === "\x04" || character === "\x1b") {
        return reject(new CliError(CANCELLED));
      }
      if (character === "\x7f" || character === "\b") value = value.slice(0, -1);
      else if (character >= " ") value += character;
    }
  };
  input.on("data", receive);
  try {
    return await promise;
  } finally {
    input.off("data", receive);
    input.setRawMode(false);
    input.pause();
    output.write("\n");
  }
}
