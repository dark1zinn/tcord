/** What the terminal can do, for `tcord doctor`. */
import type { Settings } from "../core/config/settings.ts";
import type { Finding } from "../core/finding.ts";
import { drawsNerdIcons } from "../core/glyphs.ts";
import { chooseProtocol, detectPictures, type Protocol } from "./images/detect.ts";
import { Keymap } from "./keymap/keymap.ts";
import { resolveThemeName } from "./theme/detect.ts";

export const keymapProblems = ({ navigation, keymap }: Settings): string[] =>
  new Keymap(navigation.preset, keymap).warnings;

const PICTURES: Record<Protocol, string> = {
  kitty: "real ones, with kitty graphics",
  halfblock: "coarse ones, made of half blocks",
  off: "none",
};

export async function inspectTerminal({ appearance }: Settings): Promise<Finding[]> {
  const { stdin: input, stdout: output, env } = process;
  if (!input.isTTY || !output.isTTY) {
    return [{ name: "Terminal", state: "info", text: "not one, so it was not checked" }];
  }
  const terminal = { env, input, output };
  const theme = await resolveThemeName(appearance.theme, terminal);
  const pictures = await detectPictures({
    ...terminal,
    allowPassthrough: appearance.tmux_passthrough,
  });
  pictures.restore();
  const name = env.TERM_PROGRAM ?? env.TERM ?? "unknown";
  const colors = pictures.truecolor ? "all colours" : "256 colours or fewer";
  const isTooSimple = env.TERM === "dumb" || !env.TERM;
  const protocol = chooseProtocol(appearance.image_protocol, pictures, env);
  const icons = appearance.icons === "auto" ? drawsNerdIcons(env) : appearance.icons === "nerd";
  return [
    {
      name: "Terminal",
      state: isTooSimple ? "problem" : "ok",
      text: `${name}${pictures.tmux ? " in tmux" : ""}, ${output.columns}x${output.rows}, ${colors}`,
      ...(isTooSimple && { advice: "TERM must name a terminal that can move its cursor." }),
    },
    { name: "Theme", state: "info", text: theme },
    {
      name: "Pictures",
      state: protocol === "kitty" ? "ok" : "info",
      text: PICTURES[protocol],
      ...(protocol !== "kitty" &&
        !pictures.kitty && {
          advice: `No kitty graphics: ${pictures.reason}. kitty and Ghostty have them.`,
        }),
    },
    {
      name: "Icons",
      state: "info",
      text: appearance.ascii_only ? "ASCII" : icons ? "Nerd Font" : "plain symbols",
    },
  ];
}
