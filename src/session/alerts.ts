/** Gathers what the user should hear about right away. */
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { ChatMessage } from "../engine/generated/ChatMessage.ts";

export interface Alert {
  message: ChatMessage;
  channel: ChannelItem;
}

/** After a lost connection many can come at once. */
const GATHER_MS = 300;

export class Alerts {
  readonly #show: (alerts: Alert[]) => void;
  /** The last one of each channel. */
  readonly #waiting = new Map<string, Alert>();
  #timer: Timer | undefined;

  constructor(show: (alerts: Alert[]) => void) {
    this.#show = show;
  }

  add(alert: Alert): void {
    this.#waiting.delete(alert.channel.id);
    this.#waiting.set(alert.channel.id, alert);
    this.#timer ??= setTimeout(() => {
      const alerts = [...this.#waiting.values()];
      this.clear();
      this.#show(alerts);
    }, GATHER_MS);
  }

  clear(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#waiting.clear();
  }
}
