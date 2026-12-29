/**
 * Builds Tcord as one file for this machine: `bun run build [--no-aot]` writes dist/tcord-<system>.
 * Copied from the `wv` project of the same author and reduced.
 *
 * `bun compile` with ahead-of-time compilation is still experimental. `--no-aot` avoids it, and CI
 * tests both.
 */
import { rm } from "node:fs/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { "no-aot": { type: "boolean", default: false } } });
const aot = !values["no-aot"];

const system = `${process.platform}-${process.arch}`;
if (system !== "linux-x64" && system !== "linux-arm64" && system !== "darwin-arm64") {
  throw new Error(`Tcord cannot be built for ${system} yet`);
}

/**
 * OpenTUI has one package with native code per platform and an import for each. The bundler follows
 * them all, but only the one for this system is installed.
 */
const OTHER_NATIVES = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-arm64-musl",
  "linux-x64",
  "linux-x64-musl",
  "win32-arm64",
  "win32-x64",
]
  .filter((platform) => platform !== system)
  .map((platform) => `@opentui/core-${platform}`);

/**
 * Parts of Bun that nothing here calls. `aot` finds most of them by itself, but OpenTUI's `eval` and
 * dynamic `require` make it keep these. Reaching a removed part ends the process, so the end-to-end
 * tests run against the built file too.
 */
const UNUSED: Bun.Build.TrimFeature[] = [
  "archive",
  "bundler",
  "check",
  "create",
  "cron",
  "csrf",
  "dialogs",
  "fmt",
  "fs-router",
  "html-rewriter",
  "http3",
  "inspector",
  "install",
  "json5",
  "lint",
  "macros",
  "markdown",
  "mmap",
  "password",
  "profiler",
  "redis",
  "repl",
  "s3",
  "shadow-realm",
  "sql",
  "test",
  "upgrade",
  "url-pattern",
  "webview",
  "xml",
  "yaml",
];

const outfile = `dist/tcord-${system}`;
// A failed build must not leave the last one to be tested.
await rm(outfile, { force: true });
const started = performance.now();
const result = await Bun.build({
  entrypoints: ["src/bin/tcord.ts"],
  target: "bun",
  format: "esm",
  minify: true,
  sourcemap: "linked",
  bytecode: !aot,
  external: OTHER_NATIVES,
  compile: {
    target: `bun-${system}`,
    outfile,
    aot,
    // Dates are written in the languages of the interface.
    trim: aot ? { remove: UNUSED, locales: ["en", "es", "pt"] } : true,
    ...(aot && { functionSource: false }),
    // The file must behave the same in whatever directory it is started.
    autoloadBunfig: false,
    autoloadDotenv: false,
  },
});
for (const log of result.logs) console.error(String(log));
if (!result.success) process.exit(1);

const size = (Bun.file(outfile).size / 1024 / 1024).toFixed(1);
const seconds = ((performance.now() - started) / 1000).toFixed(1);
console.log(`${outfile}: ${size} MiB, ${aot ? "AOT" : "bytecode"}, ${seconds} s`);
if (process.execPath.startsWith("/nix/store/")) {
  console.warn("Built with Nix's Bun, so it runs on this machine only. Do not release it.");
}
