/** The input of a terminal that answers what is written to its output. */
import { EventEmitter } from "node:events";

export class FakeTty extends EventEmitter {
  isTTY = true;
  isRaw: boolean;
  paused = true;
  readonly rawCalls: boolean[] = [];
  readonly written: string[] = [];
  /** Each part of an answer arrives as an event of its own. */
  readonly #answer: (question: string) => string[];

  constructor(answer: (question: string) => string[], isRaw = false) {
    super();
    this.#answer = answer;
    this.isRaw = isRaw;
  }

  setRawMode(on: boolean): void {
    this.isRaw = on;
    this.rawCalls.push(on);
  }

  override on(event: string, listener: (...values: never[]) => void): this {
    return super.on(event, listener as () => void);
  }

  resume(): void {
    this.paused = false;
  }

  pause(): void {
    this.paused = true;
  }

  readonly out = {
    isTTY: true,
    write: (question: string): void => {
      this.written.push(question);
      void (async () => {
        for (const part of this.#answer(question)) {
          await Promise.resolve();
          this.emit("data", Buffer.from(part, "latin1"));
        }
      })();
    },
  };
}
