import { afterEach, expect, spyOn, test } from "bun:test";
import { logoutResult, withQrCode } from "../../../src/cli/commands/account.ts";
import { FakeEngine } from "../../fakes/engine.ts";

const printed = spyOn(console, "error").mockImplementation(() => {});
afterEach(() => void printed.mockClear());

const output = (): string => printed.mock.calls.join("\n");
const user = { id: "1", username: "me", discriminator: "0", avatar: null };

test("a QR code that ran out is replaced, and the login ends the wait", async () => {
  const engine = new FakeEngine();
  await engine.resume();
  const login = withQrCode(engine);
  engine.progress({ qrUrl: "https://discord.com/ra/one" });
  await Bun.sleep(5);
  expect(output()).toContain("▀");
  engine.progress({ kind: "waitingForCredentials", failure: "qrExpired", qrUrl: null });
  await Bun.sleep(5);
  expect(engine.calls).toEqual(["startQr", "startQr"]);
  printed.mockClear();
  engine.progress({ kind: "waitingForQr", qrUrl: "https://discord.com/ra/two" });
  await Bun.sleep(5);
  expect(output()).toContain("▀");
  engine.progress({ qrUser: user });
  engine.progress({ qrUser: user });
  await Bun.sleep(5);
  expect(output().match(/Check your phone/g)).toHaveLength(1);
  engine.progress({ kind: "authenticated" });
  expect((await login).kind).toBe("authenticated");
});

test("a refusal on the phone ends the wait, too", async () => {
  const engine = new FakeEngine();
  const login = withQrCode(engine);
  engine.progress({ kind: "waitingForCredentials", failure: "qrCancelled" });
  expect((await login).failure).toBe("qrCancelled");
});

test("logging out says what happened, also when the login could not be checked before", async () => {
  const engine = new FakeEngine();
  const nobody = await engine.resume();
  const done = await engine.logout();
  expect(logoutResult(nobody, done)).toBe("Nobody was logged in.");
  expect(logoutResult({ ...nobody, kind: "failed", failure: "network" }, done)).toBe("Logged out.");
  engine.remembered = true;
  expect(logoutResult(await engine.resume(), done)).toBe("Logged out me.");
  expect(() => logoutResult(nobody, { ...done, revokeFailed: true })).toThrow("did not confirm");
});
