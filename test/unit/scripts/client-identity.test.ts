import { expect, test } from "bun:test";
import {
  buildNumber,
  findCurrent,
  Implausible,
  scriptPaths,
  validate,
} from "../../../scripts/client-identity.ts";

const LOGIN = `
<script src="/assets/vendor.aaaa.js" defer></script>
<script src='/assets/sentry.bbbb.js'></script>
<script src="https://cdn.example/other.js"></script>
<script src="/assets/vendor.aaaa.js"></script>`;

test("the build number is found in both known forms", () => {
  expect(buildNumber('e.exports={buildNumber:"677695",releaseChannel:"stable"}')).toBe(677_695);
  expect(buildNumber('config = { build_number: "512345" };')).toBe(512_345);
  expect(buildNumber("var build = 12;")).toBeUndefined();
});

test("only Discord's own scripts are read, once each", () => {
  expect(scriptPaths(LOGIN)).toEqual(["/assets/vendor.aaaa.js", "/assets/sentry.bbbb.js"]);
});

test("a lower or far higher build is refused", () => {
  validate(677_695, 677_695);
  validate(677_695, 877_695);
  expect(() => validate(677_695, 677_694)).toThrow(Implausible);
  expect(() => validate(677_695, 877_696)).toThrow(Implausible);
});

test("the newest script and Chrome version count", async () => {
  const pages: Record<string, string> = {
    "https://discord.com/login": LOGIN,
    "https://discord.com/assets/vendor.aaaa.js": 'buildNumber:"600000"',
    "https://discord.com/assets/sentry.bbbb.js": 'buildNumber:"677800"',
  };
  const get = async (url: string) =>
    pages[url] ?? '{"versions": [{"name": "x", "version": "159.0.1.2"}, {"version": "158.0.0.1"}]}';
  expect(await findCurrent(get)).toEqual({
    chrome_version: "159.0.0.0",
    client_build_number: 677_800,
  });
  await expect(findCurrent(async () => "")).rejects.toThrow("build number");
});
