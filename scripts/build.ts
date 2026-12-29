/**
 * Builds Tcord as one file for this machine: `bun run build [--no-aot]` writes dist/tcord-<system>.
 * Copied from the `wv` project of the same author and reduced.
 *
 * `bun compile` with ahead-of-time compilation is still experimental. `--no-aot` avoids it, and CI
 * tests both.
 */
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { "no-aot": { type: "boolean", default: false } } });
const aot = !values["no-aot"];

const system = `${process.platform}-${process.arch}`;
if (system !== "linux-x64" && system !== "linux-arm64" && system !== "darwin-arm64") {
  throw new Error(`Tcord cannot be built for ${system} yet`);
}

const outfile = `dist/tcord-${system}`;
const started = performance.now();
const result = await Bun.build({
  entrypoints: ["src/bin/tcord.ts"],
  target: "bun",
  format: "esm",
  minify: true,
  sourcemap: "linked",
  bytecode: !aot,
  compile: {
    target: `bun-${system}`,
    outfile,
    aot,
    trim: true,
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
