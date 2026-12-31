/** What went wrong, in the user's words. */
import { t } from "../core/i18n.ts";
import type { AuthFailure } from "../engine/generated/AuthFailure.ts";
import { EngineError } from "../engine/port.ts";

export type Level = "info" | "warning" | "error";
/** Tells the user something once. */
export type Notify = (text: string, level: Level) => void;

const captchaText = (): string =>
  t(
    "Discord asked for a CAPTCHA. CAPTCHA solving isn't supported yet — " +
      "try QR login or retry later.",
  );

const wholeSeconds = (seconds: number | null): number => Math.max(1, Math.round(seconds ?? 0));

/** Null when there is nothing to tell: the call was given up, or the login screen says it. */
export function describeError(error: unknown): string | null {
  if (!(error instanceof EngineError)) {
    const message = error instanceof Error ? error.message : String(error);
    return t("Something went wrong: {message}", { message });
  }
  switch (error.code) {
    case "cancelled":
    case "unauthorized":
      return null;
    case "rateLimited":
      return t("Slow down — try again in {seconds}s", {
        seconds: wholeSeconds(error.report.retryAfter),
      });
    case "captchaRequired":
      return captchaText();
    case "network":
      return t("Can't reach Discord");
    case "forbidden":
      return t("You don't have permission to do that.");
    case "notFound":
      return t("That no longer exists.");
    case "credentialStore":
      return t("The system keyring is unavailable.");
    case "notIndexed":
      return t("Discord is still preparing. Try later.");
    case "appFailed":
      return t("The app did not respond.");
    case "needsForm":
      return t("The app asks for a form. Tcord can't show those yet.");
    case "file":
      return t("A file can't be read. It may have been moved or deleted.");
    default:
      return t("Something went wrong: {message}", { message: error.message });
  }
}

/** Why a login was refused or a session ended. */
export function describeFailure(failure: AuthFailure, retryAfter: number | null): string {
  switch (failure) {
    case "invalidCredentials":
      return t("Login or password is invalid.");
    case "invalidCode":
      return t("Invalid code. Try again.");
    case "captchaRequired":
      return captchaText();
    case "rateLimited":
      return t("Too many attempts — try again in {seconds}s.", {
        seconds: wholeSeconds(retryAfter),
      });
    case "network":
      return t("Couldn't reach Discord.");
    case "qrCancelled":
      return t("QR login was cancelled.");
    case "qrExpired":
      return t("The QR code expired.");
    case "phoneVerificationRequired":
      return t("Discord requires phone verification. Finish it in the official app first.");
    case "accountDisabled":
      return t("This account is disabled or scheduled for deletion.");
    case "webauthnUnsupported":
      return t("Security keys aren't supported. Use another two-factor method.");
    case "sessionExpired":
      return t("Your session expired. Please log in again.");
    case "credentialStore":
      return t("The system keyring is unavailable.");
  }
}
