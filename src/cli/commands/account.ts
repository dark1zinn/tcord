/** `tcord login` and `tcord logout`: the account without the interface. */
import { defineCommand } from "citty";
import { loadSettings } from "../../core/config/settings.ts";
import { textFile } from "../../core/files.ts";
import { localeOf } from "../../core/languages.ts";
import { RISK } from "../../core/risk.ts";
import { wrapWords } from "../../core/text.ts";
import { openEngine } from "../../engine/client.ts";
import type { AuthSnapshot } from "../../engine/generated/AuthSnapshot.ts";
import type { MfaMethod } from "../../engine/generated/MfaMethod.ts";
import type { EnginePort } from "../../engine/port.ts";
import { qrSquares } from "../../render/qr.ts";
import { describeError, describeFailure } from "../../session/errors.ts";
import { CliError, type Context } from "../context.ts";
import { ask, askHidden, confirm } from "../prompt.ts";

const METHODS: Record<MfaMethod, string> = {
  totp: "authenticator app",
  sms: "SMS",
  backup: "backup code",
};

/** Run `work` with an engine and end it afterwards, whatever happens. */
async function withEngine(
  { paths, engine: options, env }: Context,
  work: (engine: EnginePort) => Promise<void>,
): Promise<void> {
  const { settings } = await loadSettings(paths.settings);
  const locale = localeOf(settings.general.language, env);
  const engine = openEngine({
    locale,
    cacheDir: paths.media,
    messagesFile: paths.messages,
    ...options,
  });
  try {
    await work(engine);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(describeError(error) ?? "Cancelled.");
  } finally {
    engine.close();
  }
}

async function explainRisk({ paths }: Context): Promise<void> {
  const seen = textFile(paths.riskSeen);
  if ((await seen.read()) !== null) return;
  console.error(`${wrapWords(RISK, 78).join("\n")}\n`);
  if (!(await confirm("Do you understand and want to log in?"))) throw new CliError("Cancelled.");
  await seen.write(`${new Date().toISOString()}\n`);
}

const tellFailure = ({ failure, retryAfter }: AuthSnapshot): void => {
  if (failure) console.error(describeFailure(failure, retryAfter));
};

async function withPassword(engine: EnginePort): Promise<AuthSnapshot> {
  const login = await ask("Email or phone number: ");
  let auth = await engine.loginPassword(login, await askHidden("Password: "));
  while (auth.failure === "invalidCredentials") {
    tellFailure(auth);
    auth = await engine.loginPassword(login, await askHidden("Password: "));
  }
  if (auth.kind !== "waitingForMfa") return auth;
  const method = await chooseMethod(auth.mfaMethods);
  if (method === "sms") {
    console.error(`Discord sent a code to ${(await engine.sendMfaSms()) ?? "your phone"}.`);
  }
  do {
    tellFailure(auth);
    auth = await engine.submitMfa(method, await ask(`Code (${METHODS[method]}): `));
  } while (auth.failure === "invalidCode");
  return auth;
}

async function chooseMethod(methods: readonly MfaMethod[]): Promise<MfaMethod> {
  const [first = "totp"] = methods;
  if (methods.length < 2) return first;
  const list = methods.map((method, index) => `${index + 1} ${METHODS[method]}`).join(", ");
  const answer = await ask(`Second factor: ${list} [1] `);
  return methods[Number(answer || 1) - 1] ?? first;
}

/** Black on white whatever the terminal's colours are, or cameras cannot read it. */
function printCode(url: string): void {
  const squares = qrSquares(url);
  const color = (isDark: boolean | undefined): string => (isDark ? "0;0;0" : "255;255;255");
  for (let y = 0; y < squares.length; y += 2) {
    const cells = squares[y]!.map((isDark, x) => {
      return `\x1b[38;2;${color(isDark)};48;2;${color(squares[y + 1]?.[x])}m▀`;
    });
    console.error(`${cells.join("")}\x1b[0m`);
  }
  console.error("Discord on your phone: Settings > Scan QR code. Ctrl+C cancels.");
}

export function withQrCode(engine: EnginePort): Promise<AuthSnapshot> {
  const { promise, resolve, reject } = Promise.withResolvers<AuthSnapshot>();
  let shown: string | null = null;
  let isScanned = false;
  const start = (): void => void engine.startQr().catch(reject);
  const stop = engine.subscribe((changes) => {
    for (const change of changes) {
      if (change.type !== "auth") continue;
      const { snapshot } = change;
      if (snapshot.kind === "authenticated") resolve(snapshot);
      else if (snapshot.failure === "qrExpired") start();
      else if (snapshot.failure) resolve(snapshot);
      else if (snapshot.qrUser && !isScanned) {
        isScanned = true;
        console.error(`Check your phone: logging in as ${snapshot.qrUser.username}.`);
      } else if (snapshot.qrUrl && snapshot.qrUrl !== shown) {
        shown = snapshot.qrUrl;
        printCode(shown);
      }
    }
  });
  start();
  return promise.finally(stop);
}

export const login = (context: Context) =>
  defineCommand({
    meta: { description: "Log in, and keep the login in the system keyring" },
    args: { qr: { type: "boolean", description: "Scan a code with your phone" } },
    run: ({ args }) =>
      withEngine(context, async (engine) => {
        const { settings } = await loadSettings(context.paths.settings);
        if (!settings.general.remember_session) {
          throw new CliError("The settings say not to keep the login (general.remember_session).");
        }
        const saved = await engine.resume();
        if (saved.kind === "authenticated") {
          console.log(`Already logged in as ${saved.user?.username}.`);
          return;
        }
        if (saved.failure && saved.failure !== "sessionExpired") {
          throw new CliError(describeFailure(saved.failure, saved.retryAfter));
        }
        await explainRisk(context);
        const auth = await (args.qr ? withQrCode(engine) : withPassword(engine));
        if (auth.kind !== "authenticated") {
          throw new CliError(
            auth.failure ? describeFailure(auth.failure, auth.retryAfter) : "Not logged in.",
          );
        }
        if (!auth.sessionPersisted) {
          await engine.logout();
          throw new CliError("The login could not be saved in the system keyring.");
        }
        console.log(`Logged in as ${auth.user?.username}.`);
      }),
  });

/** What to say after a logout; throws when it was not complete. */
export function logoutResult(saved: AuthSnapshot, answer: AuthSnapshot): string {
  if (answer.failure) throw new CliError(describeFailure(answer.failure, answer.retryAfter));
  if (answer.revokeFailed) {
    throw new CliError(
      "Logged out here, but Discord did not confirm that the session ended. " +
        "You can end it in Discord under Settings > Devices.",
    );
  }
  if (saved.kind === "authenticated") return `Logged out ${saved.user?.username}.`;
  // There was a login, but Discord could not be asked whose.
  return saved.failure === "network" ? "Logged out." : "Nobody was logged in.";
}

export const logout = (context: Context) =>
  defineCommand({
    meta: { description: "End the session on Discord and delete what is saved of it" },
    run: () =>
      withEngine(context, async (engine) => {
        const { paths } = context;
        const saved = await engine.resume();
        const answer = await engine.logout();
        await Promise.all([textFile(paths.drafts).write(null), textFile(paths.state).write(null)]);
        console.log(logoutResult(saved, answer));
      }),
  });
