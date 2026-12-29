/**
 * Picks the theme for `auto` by the terminal's background colour (OSC 11). Copied from `wv`.
 *
 * The question goes out before OpenTUI reads the keyboard: a later answer would count as key presses.
 * DA1 (`CSI c`) follows it, because every terminal answers that: when its answer comes first, the
 * terminal does not know OSC 11 and there is no point in waiting longer.
 */
import { fromNumber, type Hex, luminance } from "../../core/color.ts";
import type { Settings } from "../../core/config/settings.ts";
import type { ThemeName } from "./themes.ts";

/** The parts of `process.stdin` the query needs (a fake in tests). */
export interface QueryInput {
  readonly isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  readonly isRaw?: boolean;
  on(event: "data", cb: (chunk: Buffer | string) => void): unknown;
  off(event: "data", cb: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface QueryOutput {
  readonly isTTY?: boolean;
  write(s: string): unknown;
}

const OSC11_QUERY = "\x1b]11;?\x1b\\";
const DA1_QUERY = "\x1b[c";
// `ESC ] 11 ; rgb:RRRR/GGGG/BBBB` terminated by BEL or ST; 1–4 hex digits per channel (XParseColor).
/* eslint-disable no-control-regex -- these match terminal escape sequences */
const OSC11_REPLY =
  /\x1b\]11;rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})(?:\/[0-9a-f]{1,4})?(?:\x07|\x1b\\)/i;
const DA1_REPLY = /\x1b\[\?[\d;]*c/;
/* eslint-enable no-control-regex */

/** The colour in an OSC 11 answer; null when `s` holds none. */
export function parseOsc11(s: string): Hex | null {
  const m = OSC11_REPLY.exec(s);
  if (!m) return null;
  // Scale each channel by its own digit count: "f" and "ffff" are both full intensity.
  const ch = (hex: string) => Math.round((Number.parseInt(hex, 16) / (16 ** hex.length - 1)) * 255);
  return fromNumber((ch(m[1]!) << 16) | (ch(m[2]!) << 8) | ch(m[3]!));
}

/**
 * Ask the terminal for its background colour. Null when stdin/stdout isn't a TTY, the terminal doesn't answer OSC 11,
 * or nothing arrives within `timeoutMs`. Leaves stdin paused and in the raw mode it found.
 */
export async function queryBackground(
  input: QueryInput,
  output: QueryOutput,
  timeoutMs = 100,
): Promise<Hex | null> {
  if (!input.isTTY || !output.isTTY || !input.setRawMode) return null;
  const wasRaw = input.isRaw ?? false;
  const { promise, resolve } = Promise.withResolvers<Hex | null>();
  let buf = "";
  const onData = (chunk: Buffer | string) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("latin1");
    const rgb = parseOsc11(buf);
    if (rgb) resolve(rgb);
    else if (DA1_REPLY.test(buf)) resolve(null);
  };
  const timer = setTimeout(() => resolve(null), timeoutMs);
  input.setRawMode(true);
  input.on("data", onData);
  input.resume();
  try {
    output.write(OSC11_QUERY + DA1_QUERY);
    return await promise;
  } finally {
    clearTimeout(timer);
    input.off("data", onData);
    input.pause();
    input.setRawMode(wasRaw);
  }
}

/** `COLORFGBG="15;0"` (rxvt, Konsole, some others): background is the last field, a 16-colour index. */
export function colorFgBgIsLight(value: string | undefined): boolean | null {
  const bg = Number.parseInt(value?.split(";").at(-1) ?? "", 10);
  if (!Number.isInteger(bg) || bg < 0 || bg > 15) return null;
  // 7 (light grey) and 9–15 except 8 (dark grey) are light backgrounds in the standard palette.
  return bg === 7 || bg >= 9;
}

export interface DetectOptions {
  env: Record<string, string | undefined>;
  input: QueryInput;
  output: QueryOutput;
  timeoutMs?: number;
}

/** The theme to use. `NO_COLOR` counts for `auto` only: a theme the user chose wins. */
export async function resolveThemeName(
  configured: Settings["appearance"]["theme"],
  opts: DetectOptions,
): Promise<ThemeName> {
  if (configured !== "auto") return configured;
  if (opts.env.NO_COLOR) return "mono";
  const background = await queryBackground(opts.input, opts.output, opts.timeoutMs);
  const light = background ? luminance(background) > 0.5 : colorFgBgIsLight(opts.env.COLORFGBG);
  return light ? "tcord-light" : "tcord-dark";
}
