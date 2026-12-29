/**
 * What pictures the terminal can show. Asked once, before OpenTUI reads the keyboard, so that no
 * answer counts as key presses. Adapted from `wv`.
 *
 * One write asks everything: kitty graphics, the size of a cell, and DA1 last. Terminals answer in
 * order and all of them answer DA1, so after that nothing more comes. tmux answers DA1 itself while
 * the first question still travels to the terminal outside, so there another question follows it.
 *
 * An answer about kitty graphics does not mean that placeholders work: WezTerm and Konsole say yes
 * and show the cells as text. So only terminals known to have them count.
 */
import type { Settings } from "../../core/config/settings.ts";
import type { QueryInput, QueryOutput } from "../theme/detect.ts";
import { outerTerminal, passthrough, type RunTmux, tmuxRunner, wrapTmux } from "./tmux.ts";

export type Protocol = "kitty" | "halfblock" | "off";

export interface TerminalPictures {
  /** kitty graphics with placeholders reach the terminal. */
  kitty: boolean;
  truecolor: boolean;
  tmux: boolean;
  /** Pixels of a cell, when the terminal says. */
  cell: { width: number; height: number } | null;
  /** Why there is no kitty graphics; for `tcord doctor`. */
  reason: string;
  /** Undo what was changed in tmux. */
  restore(): void;
}

export interface PictureOptions {
  env: Record<string, string | undefined>;
  input: QueryInput;
  output: QueryOutput;
  /** Let pictures through tmux for this pane while Tcord runs. */
  allowPassthrough: boolean;
  run?: RunTmux;
  timeoutMs?: number;
}

const CELL_SIZE = "\x1b[16t";
const DEVICE_ATTRIBUTES = "\x1b[c";
const STATUS = "\x1b[5n";
/* eslint-disable no-control-regex -- these match terminal escape sequences */
const ATTRIBUTES_ANSWER = /\x1b\[\?[\d;]*c/;
const STATUS_ANSWER = /\x1b\[0n/;
const CELL_ANSWER = /\x1b\[6;(\d+);(\d+)t/g;
/* eslint-enable no-control-regex */

const HAS_PLACEHOLDERS = /^(xterm-)?(kitty|ghostty)\b/i;

/** Write a question and collect what comes back until `complete`, or until the time is up. */
async function ask(
  { input, output, timeoutMs = 200 }: PictureOptions,
  question: string,
  complete: (answer: string) => boolean,
): Promise<string> {
  const wasRaw = input.isRaw ?? false;
  const { promise, resolve } = Promise.withResolvers<void>();
  let answer = "";
  const onData = (chunk: Buffer | string): void => {
    answer += typeof chunk === "string" ? chunk : chunk.toString("latin1");
    if (complete(answer)) resolve();
  };
  const timer = setTimeout(resolve, timeoutMs);
  input.setRawMode?.(true);
  input.on("data", onData);
  input.resume();
  try {
    output.write(question);
    await promise;
    return answer;
  } finally {
    clearTimeout(timer);
    input.off("data", onData);
    input.pause();
    input.setRawMode?.(wasRaw);
  }
}

/** Never fails; what goes wrong is a `reason` for simpler pictures. */
export async function detectPictures(options: PictureOptions): Promise<TerminalPictures> {
  const { env, input, output } = options;
  const tmux = Boolean(env.TMUX);
  const truecolor = /^(truecolor|24bit)$/i.test(env.COLORTERM ?? "");
  const found: TerminalPictures = {
    kitty: false,
    truecolor,
    tmux,
    cell: null,
    reason: "not a terminal",
    restore: () => {},
  };
  if (!input.isTTY || !output.isTTY) return found;

  const run = options.run ?? tmuxRunner(env);
  const names = tmux
    ? await outerTerminal(run)
    : [env.TERM_PROGRAM, env.TERM, env.KITTY_WINDOW_ID && "kitty"].filter((name) => !!name);
  if (!names.some((name) => HAS_PLACEHOLDERS.test(name ?? ""))) {
    return { ...found, reason: `${names[0] || "this terminal"} has no pictures Tcord can use` };
  }
  let restore = found.restore;
  if (tmux) {
    const pane = await passthrough(run, env, options.allowPassthrough);
    if (!pane.allowed) return { ...found, reason: "tmux does not let pictures through" };
    restore = pane.restore;
  }

  const id = 1 + Math.floor(Math.random() * 0xfffffe);
  // One pixel that the terminal checks and does not keep.
  const graphics = `\x1b_Gi=${id},s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\`;
  const question = tmux
    ? wrapTmux(graphics) + wrapTmux(CELL_SIZE) + wrapTmux(STATUS) + DEVICE_ATTRIBUTES
    : graphics + CELL_SIZE + DEVICE_ATTRIBUTES;
  const answer = await ask(
    options,
    question,
    (text) => ATTRIBUTES_ANSWER.test(text) && (!tmux || STATUS_ANSWER.test(text)),
  );
  const kitty = answer.includes(`\x1b_Gi=${id};OK\x1b\\`);
  if (!kitty) {
    restore();
    return { ...found, reason: "the terminal did not accept kitty graphics" };
  }
  // In tmux its own answer comes first and the terminal's last.
  const [, height = "", width = ""] = [...answer.matchAll(CELL_ANSWER)].at(-1) ?? [];
  const cell = { width: Number(width), height: Number(height) };
  return {
    ...found,
    kitty,
    cell: cell.width > 0 && cell.height > 0 ? cell : null,
    reason: "",
    restore,
  };
}

/** How to draw, from what the user wants and what the terminal can. */
export function chooseProtocol(
  wanted: Settings["appearance"]["image_protocol"],
  terminal: TerminalPictures,
  env: Record<string, string | undefined>,
): Protocol {
  if (wanted !== "auto") return wanted;
  if (env.NO_COLOR || env.TERM === "dumb" || env.TERM === "linux") return "off";
  if (terminal.kitty) return "kitty";
  return terminal.truecolor ? "halfblock" : "off";
}
