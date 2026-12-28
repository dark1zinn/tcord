/** Puts the compiled bridge where src/engine/native.ts loads it: `bun scripts/copy-native.ts release|debug`. */
import { rename } from "node:fs/promises";

const profile = process.argv[2];
if (profile !== "release" && profile !== "debug") throw new Error("expected release or debug");

const libraries: Partial<Record<NodeJS.Platform, string>> = {
  linux: "libtcord_node.so",
  darwin: "libtcord_node.dylib",
};
const library = libraries[process.platform];
if (!library) throw new Error(`Tcord does not support ${process.platform} yet`);

const source = `${process.env.CARGO_TARGET_DIR ?? "target"}/${profile}/${library}`;
// Replaced in one step: a running Tcord keeps the module it loaded.
await Bun.write("build/tcord.node.new", Bun.file(source));
await rename("build/tcord.node.new", "build/tcord.node");
console.log(`build/tcord.node (${profile})`);
