/**
 * Refreshes the web client identity the engine presents to Discord, client-identity.json.
 *
 * `--check` reports the current Discord build number and stable Chrome version, also as outputs of
 * a GitHub step; `--write` pins them. Exits with 1 when they cannot be read and with 2 when they
 * are implausible.
 */
import { appendFile } from "node:fs/promises";

const IDENTITY = new URL("../crates/tcord-engine/client-identity.json", import.meta.url).pathname;
const DISCORD = "https://discord.com";
const CHROME_VERSIONS =
  "https://versionhistory.googleapis.com/v1/chrome/platforms/linux/channels/stable/versions";
const MAX_BUILD_INCREASE = 200_000;

export interface Identity {
  chrome_version: string;
  client_build_number: number;
}

export class Implausible extends Error {}

/** The build number in one of Discord's scripts. */
export function buildNumber(script: string): number | undefined {
  const found =
    /buildNumber\D{1,8}?(\d{5,7})/.exec(script) ??
    /build_number["']?\s*[:=]\s*["']?(\d{5,7})/.exec(script);
  return found ? Number(found[1]) : undefined;
}

/** The paths of Discord's own scripts on its login page, in order and once each. */
export function scriptPaths(html: string): string[] {
  const scripts = html.matchAll(/<script[^>]*\bsrc=["'](\/assets\/[^"']+\.js)["']/g);
  return [...new Set([...scripts].map((script) => script[1] ?? ""))];
}

export function validate(pinned: number, found: number): void {
  if (found < pinned) {
    throw new Implausible(`build ${found} is lower than the pinned ${pinned}; not downgrading`);
  }
  if (found > pinned + MAX_BUILD_INCREASE) {
    throw new Implausible(
      `build ${found} is more than ${MAX_BUILD_INCREASE} above the pinned ${pinned}; ` +
        "look at Discord's scripts before pinning it",
    );
  }
}

/** Reads what is current on the web. `get` answers with the text at an address. */
export async function findCurrent(get: (url: string) => Promise<string>): Promise<Identity> {
  const paths = scriptPaths(await get(`${DISCORD}/login`));
  let build: number | undefined;
  // Later scripts are newer.
  for (const path of paths.reverse()) {
    build = buildNumber(await get(DISCORD + path));
    if (build !== undefined) break;
  }
  if (build === undefined) throw new Error("no build number in the scripts of the login page");
  const chrome = /"version":\s*"(\d+)\./.exec(await get(CHROME_VERSIONS))?.[1];
  if (!chrome) throw new Error("no version in Chrome's version history");
  return { chrome_version: `${chrome}.0.0.0`, client_build_number: build };
}

async function main(mode: string | undefined): Promise<number> {
  if (mode !== "--check" && mode !== "--write") {
    console.error("usage: bun scripts/client-identity.ts --check | --write");
    return 2;
  }
  const pinned = (await Bun.file(IDENTITY).json()) as Identity;
  const userAgent =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    `Chrome/${pinned.chrome_version} Safari/537.36`;
  const current = await findCurrent(async (url) => {
    const response = await fetch(url, {
      headers: { "User-Agent": userAgent },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response.text();
  });
  validate(pinned.client_build_number, current.client_build_number);
  if (mode === "--write") {
    await Bun.write(IDENTITY, `${JSON.stringify(current, null, 2)}\n`);
  }
  const outputs = {
    changed: !Bun.deepEquals(pinned, current),
    ...current,
    previous_client_build_number: pinned.client_build_number,
    previous_chrome_version: pinned.chrome_version,
  };
  const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, lines.join(""));
  console.log(lines.join("").trimEnd());
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv[2]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof Implausible ? 2 : 1;
  }
}
