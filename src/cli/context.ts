/** What every command gets, and how it fails. */
import type { Settings } from "../core/config/settings.ts";
import type { Finding } from "../core/finding.ts";
import type { Paths } from "../core/paths.ts";
import type { EngineOptions } from "../engine/client.ts";

/** The interface. It is passed in, because commands never load it. */
export interface Interface {
  open(options: { paths: Paths; engine: EngineOptions; debug: boolean }): Promise<number>;
  /** What the terminal can do. */
  inspectTerminal(settings: Settings): Promise<Finding[]>;
  /** Keys in the settings that cannot be used. */
  keymapProblems(settings: Settings): Promise<string[]>;
}

export interface Context {
  paths: Paths;
  /** For a test server; otherwise empty. */
  engine: EngineOptions;
  debug: boolean;
  env: Record<string, string | undefined>;
  tui: Interface;
}

/** A failure to tell the user in one line. */
export class CliError extends Error {
  override readonly name = "CliError";
  readonly exitCode: 1 | 2;

  /** 2 is for a command that was used wrongly. */
  constructor(message: string, exitCode: 1 | 2 = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}
