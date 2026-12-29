#!/usr/bin/env bun
import { main } from "../cli/index.ts";

process.exitCode = await main(process.argv.slice(2), async (options) => {
  // Loaded only when it is shown, so that the other commands start at once.
  const { runInterface } = await import("../tui/main.ts");
  return runInterface(options);
});
