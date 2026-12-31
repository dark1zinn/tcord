/**
 * Symbols by meaning in three sets. All are one cell wide, so changing the set never moves text. An
 * icon always stands beside a word, a count or a style that says the same.
 */

const unicode = {
  text: "#",
  voice: "~",
  announcement: "!",
  forum: "=",
  locked: "x",
  thread: "↳",
  reply: "╭",
  forward: "»",
  event: "→",
  attachment: "+",
  image: "▣",
  file: "▤",
  remove: "✕",
  waiting: "◷",
  draft: "✎",
  muted: "-",
  unread: "●",
  online: "●",
  idle: "◐",
  busy: "⊖",
  offline: "○",
  marker: "▌",
  expanded: "▾",
  collapsed: "▸",
  down: "↓",
  warning: "!",
  bullet: "•",
  hidden: "█",
  separator: "·",
  loading: "░",
  line: "─",
  heavyLine: "━",
  dottedLine: "┄",
  wall: "│",
  box: "╭╮╰╯─│",
  heavyBox: "┏┓┗┛━┃",
};

export type Glyphs = Readonly<Record<keyof typeof unicode, string>>;

const ascii: Glyphs = {
  ...unicode,
  thread: "\\",
  reply: "`",
  forward: ">",
  event: "-",
  image: "%",
  file: "&",
  remove: "x",
  waiting: "~",
  draft: "^",
  unread: "*",
  online: "*",
  idle: "~",
  busy: "x",
  offline: "o",
  marker: ">",
  expanded: "v",
  collapsed: ">",
  down: "v",
  bullet: "-",
  hidden: "#",
  separator: "-",
  loading: ".",
  line: "-",
  heavyLine: "=",
  dottedLine: ".",
  wall: "|",
  box: "++++-|",
  heavyBox: "++++=|",
};

// Font Awesome codepoints, part of every Nerd Font.
const nerd: Glyphs = {
  ...unicode,
  text: "\uf292",
  voice: "\uf028",
  announcement: "\uf0a1",
  forum: "\uf086",
  locked: "\uf023",
  reply: "\uf112",
  forward: "\uf064",
  attachment: "\uf0c6",
  image: "\uf03e",
  file: "\uf15b",
  remove: "✕",
  waiting: "\uf017",
  draft: "\uf040",
  muted: "\uf1f6",
};

export const GLYPHS = { ascii, unicode, nerd };

/** Terminals that draw Nerd Font icons without a patched font. */
export function drawsNerdIcons(env: Record<string, string | undefined>): boolean {
  // Inside tmux these describe whatever started the server.
  if (env.TMUX) return false;
  return (
    env.TERM === "xterm-ghostty" ||
    env.TERM_PROGRAM === "ghostty" ||
    env.TERM_PROGRAM === "WezTerm" ||
    env.TERM === "xterm-kitty"
  );
}
