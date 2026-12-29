/** `tcord doctor`: what works here, what does not, and what to do about it. */
import { defineCommand } from "citty";
import { tmpdir } from "node:os";
import { version } from "../../../package.json";
import { loadSettings, type Settings } from "../../core/config/settings.ts";
import { localeOf } from "../../core/languages.ts";
import type { Finding } from "../../core/finding.ts";
import { wrapWords } from "../../core/text.ts";
import type * as Client from "../../engine/client.ts";
import { describeFailure } from "../../session/errors.ts";
import { CliError, type Context } from "../context.ts";

const MARKS: Record<Finding["state"], string> = { ok: "ok", info: "--", problem: "!!" };

async function settingsFile({ paths, tui }: Context): Promise<[Settings, Finding]> {
  const name = "Settings";
  const { settings, warnings } = await loadSettings(paths.settings);
  const problems = [...warnings, ...(await tui.keymapProblems(settings))];
  if (problems.length > 0) {
    const advice = `The file is ${paths.settings}`;
    return [settings, { name, state: "problem", text: problems.join(" "), advice }];
  }
  const isThere = await Bun.file(paths.settings).exists();
  const text = isThere ? paths.settings : `${paths.settings} (not there, so all defaults)`;
  return [settings, { name, state: "ok", text }];
}

/** The engine is unpacked into the temporary folder, which must allow running it. */
async function engineAndLogin(
  { engine: options, env }: Context,
  { general }: Settings,
): Promise<Finding[]> {
  let client: typeof Client;
  try {
    client = await import("../../engine/client.ts");
  } catch (error) {
    const advice =
      "Tcord unpacks a part of itself into the temporary folder. If that folder forbids running " +
      "programs, name another one in BUN_TMPDIR.";
    const text = error instanceof Error ? error.message : String(error);
    return [{ name: "Engine", state: "problem", text, advice }];
  }
  const loaded: Finding = {
    name: "Engine",
    state: "ok",
    text: `runs from ${process.env.BUN_TMPDIR ?? tmpdir()}`,
  };
  const engine = client.openEngine({ locale: localeOf(general.language, env), ...options });
  try {
    // This asks the keyring, and Discord whether the login is still good.
    const { kind, user, failure, retryAfter } = await engine.resume();
    if (failure === "credentialStore") {
      const advice =
        process.platform === "darwin"
          ? "Allow Tcord to use your keychain."
          : "Start a Secret Service such as GNOME Keyring or KWallet and unlock it. Without one you " +
            "have to log in every time.";
      const text = describeFailure(failure, retryAfter);
      return [loaded, { name: "Keyring", state: "problem", text, advice }];
    }
    const keyring: Finding = options.memoryStore
      ? { name: "Keyring", state: "info", text: "not used with --server" }
      : { name: "Keyring", state: "ok", text: "can be used" };
    if (kind === "authenticated") {
      return [loaded, keyring, { name: "Login", state: "ok", text: `as ${user?.username}` }];
    }
    if (!failure) {
      return [loaded, keyring, { name: "Login", state: "info", text: "nobody is logged in" }];
    }
    const text = describeFailure(failure, retryAfter);
    return [loaded, keyring, { name: "Login", state: "problem", text }];
  } finally {
    engine.close();
  }
}

function browser(env: Context["env"]): Finding {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const isThere = Bun.which(opener, { PATH: env.PATH ?? "" }) !== null;
  return {
    name: "Links",
    state: isThere ? "ok" : "info",
    text: isThere ? `open with ${opener}` : `cannot be opened, because there is no ${opener}`,
  };
}

function print({ name, state, text, advice }: Finding): void {
  const indent = " ".repeat(15);
  const lines = [...wrapWords(text, 64), ...(advice ? wrapWords(advice, 64) : [])];
  console.log(`${MARKS[state]}  ${name.padEnd(10)} ${lines.join(`\n${indent}`)}`);
}

export const doctor = (context: Context) =>
  defineCommand({
    meta: { description: "Check the keyring, the terminal, pictures and the settings" },
    async run() {
      const { env, paths, tui } = context;
      print({
        name: "Tcord",
        state: "info",
        text: `${version} on ${process.platform}-${process.arch}, Bun ${Bun.version}`,
      });
      const [settings, file] = await settingsFile(context);
      const findings = [
        ...(await engineAndLogin(context, settings)),
        file,
        ...(await tui.inspectTerminal(settings)),
        browser(env),
        { name: "Log", state: "info", text: `${paths.log}, with --debug` } as const,
      ];
      findings.forEach(print);
      const problems = findings.filter(({ state }) => state === "problem").length;
      if (problems > 0) throw new CliError(`\n${problems} to look at, marked with !!`);
    },
  });
