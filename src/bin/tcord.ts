#!/usr/bin/env bun
import { main } from "../cli/index.ts";

// The interface is loaded only when it is needed, so that the commands start at once.
process.exitCode = await main(process.argv.slice(2), {
  open: async (options) => (await import("../tui/main.ts")).runInterface(options),
  inspectTerminal: async (settings) =>
    (await import("../tui/inspect.ts")).inspectTerminal(settings),
  keymapProblems: async (settings) => (await import("../tui/inspect.ts")).keymapProblems(settings),
});
