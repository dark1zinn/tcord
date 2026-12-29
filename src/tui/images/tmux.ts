/** Talking to tmux: which terminal is outside, and letting pictures through to it. From `wv`. */

/** Runs `tmux <args>` and returns what it printed, or null when it failed. */
export type RunTmux = (args: readonly string[]) => Promise<string | null>;

type Environment = Record<string, string | undefined>;

/** tmux finds its server and pane through the environment. */
export function tmuxRunner(env: Environment): RunTmux {
  return async (args) => {
    try {
      const child = Bun.spawn(["tmux", ...args], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        // It answers in milliseconds; a stuck server must not hold up the start.
        timeout: 1000,
      });
      const [text, code] = await Promise.all([child.stdout.text(), child.exited]);
      return code === 0 ? text.trimEnd() : null;
    } catch {
      return null;
    }
  };
}

/** tmux hands on what is wrapped like this. Each command needs a wrapper of its own. */
export const wrapTmux = (sequence: string): string =>
  `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;

const OPTION = "allow-passthrough";

export interface Passthrough {
  allowed: boolean;
  /** Puts the pane back as it was, when Tcord changed it. Runs while the process ends. */
  restore(): void;
}

/** Whether tmux hands pictures on; with `enable` it is told to for this pane while Tcord runs. */
export async function passthrough(
  run: RunTmux,
  env: Environment,
  enable: boolean,
): Promise<Passthrough> {
  const unchanged = (allowed: boolean): Passthrough => ({ allowed, restore: () => {} });
  const value = await run(["show", "-Apv", OPTION]);
  if (value === "on" || value === "all") return unchanged(true);
  if (!enable || value === null) return unchanged(false);
  const before = await run(["show", "-pv", OPTION]);
  if ((await run(["set", "-p", OPTION, "on"])) === null) return unchanged(false);
  let restored = false;
  return {
    allowed: true,
    restore() {
      if (restored) return;
      restored = true;
      const undo = before ? ["set", "-p", OPTION, before] : ["set", "-pu", OPTION];
      try {
        Bun.spawnSync(["tmux", ...undo], { env, timeout: 1000 });
      } catch {
        // tmux is gone, and the pane with it.
      }
    },
  };
}

/** The names of the terminal outside of tmux: its TERM and what it calls itself. */
export async function outerTerminal(run: RunTmux): Promise<string[]> {
  const answer = await run(["display", "-p", "#{client_termtype}\t#{client_termname}"]);
  return answer?.split("\t").filter(Boolean) ?? [];
}
