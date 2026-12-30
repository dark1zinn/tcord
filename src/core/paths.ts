/** Every place on disk Tcord uses. The settings file is where the Python version had it. */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface Paths {
  settings: string;
  /** Unsent texts. Private, and deleted on logout. */
  drafts: string;
  /** Pictures and texts that were pasted, until they are sent. */
  files: string;
  /** What to open again, such as the last channel. */
  state: string;
  /** Exists once the user has read about the risk for the account. */
  riskSeen: string;
  log: string;
  /** The optional copy of messages. */
  messages: string;
  /** Downloaded pictures. */
  media: string;
}

type Environment = Record<string, string | undefined>;

export function resolvePaths(
  env: Environment = process.env,
  platform: NodeJS.Platform = process.platform,
): Paths {
  const home = env.HOME || homedir();
  // The XDG rules say to ignore relative values.
  const base = (name: string, fallback: string): string => {
    const value = env[name];
    return value && isAbsolute(value) ? value : join(home, fallback);
  };
  const mac = platform === "darwin";
  const support = "Library/Application Support";
  const config = join(base("XDG_CONFIG_HOME", mac ? support : ".config"), "tcord");
  const cache = join(base("XDG_CACHE_HOME", mac ? "Library/Caches" : ".cache"), "tcord");
  const state = join(base("XDG_STATE_HOME", mac ? support : ".local/state"), "tcord");
  return {
    settings: join(env.TCORD_CONFIG_DIR || config, "settings.toml"),
    drafts: join(state, "drafts.json"),
    files: join(state, "files"),
    state: join(state, "state.json"),
    riskSeen: join(state, "risk-notice-read"),
    log: join(state, "log", "tcord.log"),
    messages: join(cache, "messages.db"),
    media: join(cache, "media"),
  };
}
