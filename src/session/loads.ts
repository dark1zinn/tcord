/** Requests for the messages of channels, one for each channel at a time. */
import type { EnginePort, HistoryPage } from "../engine/port.ts";
import { describeError } from "./errors.ts";

/** A request that is running or failed. */
export interface Load {
  page: HistoryPage;
  since: number;
  /** Null while it runs. */
  failed: string | null;
}

interface LoadsOptions {
  engine: EnginePort;
  /** Messages of this channel are there. */
  arrived(channelId: string): void;
  changed(): void;
}

export class Loads {
  readonly #options: LoadsOptions;
  readonly #byChannel = new Map<string, Load>();

  constructor(options: LoadsOptions) {
    this.#options = options;
  }

  get(channelId: string): Readonly<Load> | null {
    return this.#byChannel.get(channelId) ?? null;
  }

  clear(): void {
    this.#byChannel.clear();
  }

  /** Fetch the newest messages, or another part of the channel. */
  async run(channelId: string, page: HistoryPage): Promise<void> {
    const { engine, arrived, changed } = this.#options;
    const running = this.#byChannel.get(channelId);
    const isRunning = running !== undefined && running.failed === null;
    // What continues the messages there would not fit after a jump.
    if (isRunning && (page === "older" || page === "newer" || running.page === page)) return;
    const load: Load = { page, since: Date.now(), failed: null };
    this.#byChannel.set(channelId, load);
    changed();
    const isCurrent = (): boolean => this.#byChannel.get(channelId) === load;
    try {
      await engine.loadHistory(channelId, page);
      // The change that says so may come later; without this the channel would look empty.
      arrived(channelId);
      if (isCurrent()) this.#byChannel.delete(channelId);
    } catch (error) {
      if (!isCurrent()) return;
      const failed = describeError(error);
      if (failed === null) this.#byChannel.delete(channelId);
      else this.#byChannel.set(channelId, { ...load, failed });
    }
    changed();
  }
}
