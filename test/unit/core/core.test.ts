import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contrast, fromNumber, inkOn, mix, readable } from "../../../src/core/color.ts";
import { t, tn, useCatalogue } from "../../../src/core/i18n.ts";
import { fileLog } from "../../../src/core/log.ts";
import { resolvePaths } from "../../../src/core/paths.ts";

afterEach(() => useCatalogue(null));

test("colours", () => {
  expect(fromNumber(0x00ff00)).toBe("#00ff00");
  expect(mix("#000000", "#ff8040", 0.5)).toBe("#804020");
  expect(contrast("#ffffff", "#000000")).toBe(21);
  expect(inkOn("#ffff00")).toBe("#000000");
  for (const role of ["#101010", "#0000ff", "#ff0000", "#ffff00"] as const) {
    for (const background of ["#1e1f22", "#ffffff"] as const) {
      expect(contrast(readable(role, background), background)).toBeGreaterThanOrEqual(4.5);
    }
  }
  expect(readable("#ffffff", "#000000")).toBe("#ffffff");
});

test("paths follow the system", () => {
  const linux = resolvePaths({ HOME: "/home/me" }, "linux");
  expect(linux).toEqual({
    settings: "/home/me/.config/tcord/settings.toml",
    drafts: "/home/me/.local/state/tcord/drafts.json",
    files: "/home/me/.local/state/tcord/files",
    state: "/home/me/.local/state/tcord/state.json",
    riskSeen: "/home/me/.local/state/tcord/risk-notice-read",
    log: "/home/me/.local/state/tcord/log/tcord.log",
    messages: "/home/me/.cache/tcord/messages.db",
    media: "/home/me/.cache/tcord/media",
  });
  const env = { HOME: "/home/me", XDG_CACHE_HOME: "/cache", XDG_STATE_HOME: "relative" };
  expect(resolvePaths(env, "linux").media).toBe("/cache/tcord/media");
  expect(resolvePaths(env, "linux").drafts).toBe(linux.drafts);
  expect(resolvePaths({ ...env, TCORD_CONFIG_DIR: "/conf" }, "linux").settings).toBe(
    "/conf/settings.toml",
  );
  expect(resolvePaths({ HOME: "/Users/me" }, "darwin").settings).toBe(
    "/Users/me/Library/Application Support/tcord/settings.toml",
  );
});

test("the log is private", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tcord-log-"));
  const file = join(dir, "log", "tcord.log");
  const log = fileLog(file);
  log("drawing failed", new Error("why"));
  log("second");
  const lines = await Bun.file(file).text();
  expect(lines).toContain("app: drawing failed Error: why");
  expect(lines).toEndWith("app: second\n");
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  await rm(dir, { recursive: true });
});

test("texts are filled in and translated", () => {
  expect(t("Hello {name}", { name: "{n} <b>" })).toBe("Hello {n} <b>");
  expect(tn("{n} day", "{n} days", 1)).toBe("1 day");
  expect(tn("{n} day", "{n} days", 0)).toBe("0 days");
  const texts = new Map([
    ["Hello {name}", ["Olá, {name}"]],
    ["{n} day", ["{n} dia", "{n} dias"]],
    ["Untranslated", [""]],
  ]);
  useCatalogue({ language: "pt-BR", texts, plural: (count) => Number(count > 1) });
  expect(t("Hello {name}", { name: "Ana" })).toBe("Olá, Ana");
  expect(tn("{n} day", "{n} days", 0)).toBe("0 dia");
  expect(tn("{n} day", "{n} days", 2)).toBe("2 dias");
  expect(t("Untranslated")).toBe("Untranslated");
});
