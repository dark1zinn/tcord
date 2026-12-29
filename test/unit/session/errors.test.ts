import { expect, test } from "bun:test";
import { EngineError } from "../../../src/engine/port.ts";
import { describeError, describeFailure } from "../../../src/session/errors.ts";

const error = (code: EngineError["code"], retryAfter: number | null = null): EngineError =>
  new EngineError({ code, message: "details", retryAfter, status: null, discordCode: null });

test("errors tell what to do, or nothing when the user caused them", () => {
  expect(describeError(error("rateLimited", 2.4))).toBe("Slow down — try again in 2s");
  expect(describeError(error("captchaRequired"))).toContain("QR login");
  expect(describeError(error("http"))).toBe("Something went wrong: details");
  expect(describeError(new TypeError("a bug"))).toBe("Something went wrong: a bug");
  expect(describeError(error("cancelled"))).toBeNull();
  // The login screen says why.
  expect(describeError(error("unauthorized"))).toBeNull();
});

test("a refused login says why", () => {
  expect(describeFailure("rateLimited", 0.2)).toBe("Too many attempts — try again in 1s.");
  expect(describeFailure("webauthnUnsupported", null)).toContain("two-factor");
});
