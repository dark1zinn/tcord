/** The app's part of the log, which `--debug` turns on. The engine writes to the same file. */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Record that something failed. Never pass message texts, names or ids in `event`. */
export type Log = (event: string, error?: unknown) => void;

export function fileLog(file: string): Log {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  return (event, error) => {
    const reason = error instanceof Error ? (error.stack ?? error.message) : (error ?? "");
    const line = `${new Date().toISOString()} app: ${event} ${String(reason)}`.trimEnd();
    appendFileSync(file, `${line}\n`, { mode: 0o600 });
  };
}
