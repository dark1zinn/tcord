/**
 * Messages written while Discord was out of reach. The engine keeps them as failed; this sends them
 * again once that can work, unless the user wants to do that or they became too old.
 */
import { t } from "../core/i18n.ts";
import type { Settings } from "../core/config/settings.ts";
import type { ChatMessage } from "../engine/generated/ChatMessage.ts";
import { EngineError } from "../engine/port.ts";
import type { Notify } from "./errors.ts";

export type ResendPolicy = Pick<Settings["general"], "resend" | "resend_minutes">;

export interface OutboxOptions {
  /** Send a failed message again. */
  retry(nonce: string): Promise<void>;
  policy(): ResendPolicy;
  isConnected(): boolean;
  notify: Notify;
  /** Sending failed for another reason than the network. */
  failed(error: unknown): void;
  /** Something is waiting, or not any more. */
  changed(): void;
}

/** A new connection first tells what arrived before the old one broke. */
const AFTER_CONNECTING_MS = 2000;
/** Waits while there is a connection but requests fail. */
const DELAYS_MS = [5000, 15_000, 30_000, 60_000];
/** The longest a timer can wait. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export const isOffline = (error: unknown): boolean =>
  error instanceof EngineError && error.code === "network";

export class Outbox {
  readonly #options: OutboxOptions;
  /** When they were written, by nonce, oldest first. */
  readonly #waiting = new Map<string, number>();
  #timer: Timer | undefined;
  #expiry: Timer | undefined;
  #attempts = 0;
  #isSending = false;

  constructor(options: OutboxOptions) {
    this.#options = options;
  }

  /** Until when a message is sent by itself; null when the user has to do that. */
  waitsUntil(nonce: string): number | null {
    const written = this.#waiting.get(nonce);
    if (written === undefined) return null;
    return written + this.#options.policy().resend_minutes * 60_000;
  }

  /** A message could not be sent because of the network. */
  add({ id, timestamp }: Pick<ChatMessage, "id" | "timestamp">): void {
    const { resend, resend_minutes: minutes } = this.#options.policy();
    if (resend === "manual" || timestamp + minutes * 60_000 <= Date.now()) return;
    this.#waiting.set(id, timestamp);
    this.#watch();
    this.#schedule();
  }

  /** It was sent or dropped. */
  forget(nonce: string): void {
    if (this.#waiting.delete(nonce)) this.#watch();
  }

  /** The connection is back. */
  connected(): void {
    this.#attempts = 0;
    if (this.#waiting.size > 0) this.#schedule(AFTER_CONNECTING_MS);
  }

  /** The user changed the settings. */
  policyChanged(): void {
    if (this.#options.policy().resend === "manual") this.clear();
    else this.#watch();
    this.#options.changed();
  }

  clear(): void {
    this.#waiting.clear();
    clearTimeout(this.#timer);
    clearTimeout(this.#expiry);
  }

  #schedule(delay = DELAYS_MS[Math.min(this.#attempts, DELAYS_MS.length - 1)]): void {
    clearTimeout(this.#timer);
    // Without a connection, the next one starts it.
    if (!this.#options.isConnected()) return;
    this.#timer = setTimeout(() => void this.#send(), delay);
    this.#timer.unref();
  }

  /** Stop waiting for those that became too old. */
  #watch(): void {
    clearTimeout(this.#expiry);
    const now = Date.now();
    let next = Infinity;
    let expired = 0;
    for (const nonce of this.#waiting.keys()) {
      const until = this.waitsUntil(nonce) ?? 0;
      if (until > now) next = Math.min(next, until);
      else if (this.#waiting.delete(nonce)) expired++;
    }
    if (expired > 0) {
      this.#options.notify(
        t("You were offline for long, so a message waits for you to send it."),
        "warning",
      );
      this.#options.changed();
    }
    if (next === Infinity) return;
    this.#expiry = setTimeout(() => this.#watch(), Math.min(next - now + 1, MAX_TIMER_MS));
    this.#expiry.unref();
  }

  /** One after the other, so that they arrive in order. */
  async #send(): Promise<void> {
    if (this.#isSending) return;
    this.#isSending = true;
    try {
      this.#watch();
      for (const nonce of [...this.#waiting.keys()]) {
        if (!this.#waiting.has(nonce)) continue;
        try {
          await this.#options.retry(nonce);
        } catch (error) {
          if (isOffline(error)) {
            this.#attempts++;
            this.#schedule();
            return;
          }
          const isGone = error instanceof EngineError && error.code === "notFound";
          // Sent or dropped by the user meanwhile.
          if (!isGone) this.#options.failed(error);
        }
        this.forget(nonce);
        this.#options.changed();
      }
    } finally {
      this.#isSending = false;
    }
  }
}
