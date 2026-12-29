/** What only the engine written in Rust has. Nothing here uses the network. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngine } from "../../../src/engine/client.ts";
import { EngineError } from "../../../src/engine/port.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tcord-native-"));
});

afterEach(() => rm(dir, { recursive: true }));

/** Put a file into the picture cache, so that the engine need not download it. */
async function cached(url: string, file: Blob | string): Promise<string> {
  await Bun.write(join(dir, new Bun.CryptoHasher("sha256").update(url).digest("hex")), file);
  return url;
}

test("pictures arrive as RGBA rows", async () => {
  const fixtures = "crates/tcord-engine/tests/fixtures";
  const url = await cached("https://cdn.discordapp.com/a.png", Bun.file(`${fixtures}/avatar.png`));
  const decoration = await cached(
    "https://cdn.discordapp.com/d.png",
    Bun.file(`${fixtures}/decoration.png`),
  );
  const engine = openEngine({ memoryStore: true, cacheDir: dir });
  const picture = await engine.prepareImage({ url, width: 40, height: 40 });
  expect(picture).toMatchObject({ width: 40, height: 40, sourceWidth: 128, sourceHeight: 128 });
  expect(picture.frames).toHaveLength(1);
  const rgba = picture.frames[0]?.rgba ?? new Uint8Array();
  expect(rgba).toHaveLength(40 * 40 * 4);
  expect(rgba[3]).toBe(255);

  const merged = await engine.prepareImage({ url, decoration, width: 40, height: 40 });
  expect(merged.frames[0]?.rgba[3]).toBe(0); // outside the round avatar

  const broken = await cached("https://cdn.discordapp.com/broken.png", "not a picture");
  for (const refused of [
    { url: broken, width: 40, height: 40 },
    { url: "https://example.com/a.png", width: 40, height: 40 },
    { url, width: 0, height: 40 },
  ]) {
    const error = await engine.prepareImage(refused).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(EngineError);
    expect(error).toMatchObject({ code: "invalidInput" });
  }
  engine.close();
});

test("unsafe or unknown options are refused", () => {
  expect(() => openEngine({ apiBase: "http://example.com" })).toThrow("https");
  expect(() => openEngine({ colour: "red" } as object)).toThrow("unknown field");
  expect(() => openEngine({ logFile: join(dir, "missing", "engine.log") })).toThrow("log file");
});

test("a process with an open engine still ends, and its log is private", async () => {
  const log = join(dir, "engine.log");
  const script = `
    import { openEngine } from "${import.meta.dir}/../../../src/engine/client.ts";
    const options = { apiBase: "http://127.0.0.1:1", memoryStore: true, logFile: ${JSON.stringify(log)} };
    const engine = openEngine(options);
    engine.subscribe(() => {});
    const { failure } = await engine.loginPassword("me@example.test", "a secret");
    console.log(failure);
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", timeout: 10_000 });
  expect(await child.stdout.text()).toBe("network\n");
  expect(await child.exited).toBe(0);
  const written = await Bun.file(log).text();
  expect(written).toContain("request failed");
  expect(written).not.toMatch(/secret|example\.test/);
  expect((await stat(log)).mode & 0o777).toBe(0o600);
});
