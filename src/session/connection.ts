/** Logging in and staying connected, as stages that a screen can show. */
import { t } from "../core/i18n.ts";
import type { AuthSnapshot } from "../engine/generated/AuthSnapshot.ts";
import type { ConnectionStatus } from "../engine/generated/ConnectionStatus.ts";
import type { MfaMethod } from "../engine/generated/MfaMethod.ts";
import { EngineError, type EnginePort } from "../engine/port.ts";
import { describeError, type Notify } from "./errors.ts";

export type Stage =
  /** Looking for a saved login and checking it. */
  | { kind: "restoring" }
  /** The login screen has the details in `auth`. */
  | { kind: "signedOut" }
  | { kind: "connecting" }
  /** It can be tried again. Without a reason, the user gave up. */
  | { kind: "failed"; during: "restoring" | "connecting"; reason: string | null }
  | { kind: "online" };

export class Connection {
  readonly #engine: EnginePort;
  readonly #notify: Notify;
  readonly #changed: () => void;
  stage: Stage = { kind: "restoring" };
  auth: AuthSnapshot;
  status: ConnectionStatus = "disconnected";
  /** When the engine connects again, in milliseconds since 1970. */
  retryAt: number | null = null;
  /** Keep the login in the system keyring. */
  #remember: boolean;
  #warnedAboutKeyring = false;
  #loggingOut = false;

  constructor(engine: EnginePort, remember: boolean, notify: Notify, changed: () => void) {
    this.#engine = engine;
    this.#remember = remember;
    this.#notify = notify;
    this.#changed = changed;
    this.auth = engine.auth();
  }

  get offline(): boolean {
    return this.stage.kind === "online" && this.status !== "connected";
  }

  #enter(stage: Stage): void {
    this.stage = stage;
    this.#changed();
  }

  /** Log in with the saved session, if there is one. */
  async start(): Promise<void> {
    this.#enter({ kind: "restoring" });
    try {
      if (!this.#remember) await this.#engine.setRememberSession(false);
      const answer = await this.#engine.resume();
      if (answer.version < this.auth.version) return;
      if (answer.failure === "network") {
        this.auth = answer;
        const reason = t("Couldn't reach Discord.");
        this.#enter({ kind: "failed", during: "restoring", reason });
      } else this.#accept(answer);
    } catch (error) {
      this.#fail("restoring", error);
    }
  }

  #fail(during: "restoring" | "connecting", error: unknown): void {
    // Whoever ended the session or closed the engine already set the stage.
    if (error instanceof EngineError && error.code === "unauthorized") return;
    this.#enter({ kind: "failed", during, reason: describeError(error) });
  }

  async connect(): Promise<void> {
    this.#enter({ kind: "connecting" });
    try {
      await this.#engine.connect();
      // The user may have logged out in the meantime.
      if (this.auth.kind !== "authenticated") return;
      // The change that says so may still be on its way.
      this.status = "connected";
      this.#enter({ kind: "online" });
    } catch (error) {
      if (this.auth.kind === "authenticated") this.#fail("connecting", error);
    }
  }

  /** Try again what failed. */
  retry(): Promise<void> {
    const failedToRestore = this.stage.kind === "failed" && this.stage.during === "restoring";
    return failedToRestore ? this.start() : this.connect();
  }

  /** Stop trying to connect. */
  giveUp(): void {
    if (this.stage.kind === "connecting") this.#engine.disconnect();
  }

  /** The engine's login state changed. */
  update(auth: AuthSnapshot): void {
    if (auth.version > this.auth.version) this.#accept(auth);
  }

  #accept(auth: AuthSnapshot): void {
    this.auth = auth;
    const { kind } = this.stage;
    if (auth.kind === "authenticated") {
      if (kind === "restoring" || kind === "signedOut") void this.connect();
      if (this.#remember && !auth.sessionPersisted && !this.#warnedAboutKeyring) {
        this.#warnedAboutKeyring = true;
        this.#notify(
          t(
            "Couldn't save your session to the system keyring; " +
              "you'll need to log in again next time.",
          ),
          "warning",
        );
      }
    } else if (auth.kind !== "restoring" && !(auth.failure === "network" && kind === "restoring")) {
      if (auth.revokeFailed && this.#loggingOut) {
        this.#notify(
          t("Logged out here, but Discord did not confirm that the session ended."),
          "warning",
        );
      }
      this.#loggingOut = false;
      this.stage = { kind: "signedOut" };
    }
    this.#changed();
  }

  /** The gateway's state changed. */
  setStatus(status: ConnectionStatus, retryIn: number | null, now: number): void {
    this.status = status;
    this.retryAt = retryIn === null ? null : now + retryIn * 1000;
    this.#changed();
  }

  async #attempt(call: () => Promise<AuthSnapshot>): Promise<void> {
    try {
      this.update(await call());
    } catch (error) {
      const reason = describeError(error);
      if (reason) this.#notify(reason, "error");
    }
  }

  loginPassword(login: string, password: string): Promise<void> {
    return this.#attempt(() => this.#engine.loginPassword(login, password));
  }

  submitMfa(method: MfaMethod, code: string): Promise<void> {
    return this.#attempt(() => this.#engine.submitMfa(method, code));
  }

  /** Returns the phone number, as far as Discord shows it. */
  async sendMfaSms(): Promise<string | null> {
    try {
      return await this.#engine.sendMfaSms();
    } catch (error) {
      const reason = describeError(error);
      if (reason) this.#notify(reason, "error");
      return null;
    }
  }

  startQr(): Promise<void> {
    return this.#attempt(() => this.#engine.startQr());
  }

  cancelQr(): void {
    this.#engine.cancelQr();
  }

  remember(remember: boolean): Promise<void> {
    this.#remember = remember;
    return this.#attempt(() => this.#engine.setRememberSession(remember));
  }

  /** Also takes back a login that waits for its second factor. */
  logout(): Promise<void> {
    this.#loggingOut = true;
    return this.#attempt(() => this.#engine.logout());
  }
}
