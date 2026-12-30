/** Somebody whose profile is on screen. */
import type { Presence } from "../engine/generated/Presence.ts";
import type { ProfileView } from "../engine/generated/ProfileView.ts";
import type { EnginePort } from "../engine/port.ts";
import { describeError } from "./errors.ts";
import type { View } from "./view.ts";

interface PersonOptions {
  engine: EnginePort;
  view: View;
  me: string | null;
  changed(): void;
}

export class Person {
  readonly id: string;
  readonly #guildId: string | null;
  readonly #options: PersonOptions;
  /** At first what the engine knows, then what Discord says. */
  profile: ProfileView | null;
  isLoading = true;
  /** Why there is no more than what was known. */
  failure: string | null = null;

  constructor(id: string, guildId: string | null, options: PersonOptions) {
    this.id = id;
    this.#guildId = guildId;
    this.#options = options;
    this.profile = options.engine.person(id, guildId);
    void this.#load();
  }

  /** Null for the user: Discord does not tell them how others see them. */
  get presence(): Presence | null {
    return this.id === this.#options.me ? null : this.#options.view.presence(this.id);
  }

  async #load(): Promise<void> {
    try {
      this.profile = await this.#options.engine.loadProfile(this.id, this.#guildId);
    } catch (error) {
      this.failure = describeError(error);
    }
    this.isLoading = false;
    this.#options.changed();
  }
}
