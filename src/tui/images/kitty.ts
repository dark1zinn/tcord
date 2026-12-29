/**
 * kitty graphics with Unicode placeholders. A picture is sent once; the screen then shows it through
 * ordinary cells whose colour is the picture's id. So popups cover it, scrolling cuts it, and tmux
 * can redraw it. All output goes through one queue, because nothing may come between the parts of a
 * picture. Copied from `wv` and reduced.
 */
import type { Hex } from "../../core/color.ts";
import { DIACRITICS, PLACEHOLDER } from "./diacritics.ts";
import { wrapTmux } from "./tmux.ts";

/** Base64 in one command: kitty's limit, and small enough for tmux once wrapped. */
export const CHUNK = 4096;
/** Ids are 24-bit, so that they fit into a colour. */
const MAX_ID = 0xffffff;
/** The largest picture placeholders can address. */
export const MAX_CELLS = DIACRITICS.length;

/** False when the output is full; throws a RangeError for more than it can ever take. */
export type Write = (bytes: Uint8Array) => boolean;

/** RGBA pixels compressed with zlib. */
export interface Upload {
  width: number;
  height: number;
  zlib: Uint8Array;
}

const encoder = new TextEncoder();

/** The colour that stands for picture `id`. */
export const idColor = (id: number): Hex => `#${id.toString(16).padStart(6, "0")}`;

/** Row `row` of a picture: `cols` cells from column `from` on. */
export function placeholderRow(row: number, cols: number, from = 0): string {
  const start = String.fromCodePoint(PLACEHOLDER, DIACRITICS[row] ?? 0);
  let text = "";
  for (let col = from; col < from + cols; col++) {
    text += start + String.fromCodePoint(DIACRITICS[col] ?? 0);
  }
  return text;
}

const command = (body: string, tmux: boolean): string => {
  const sequence = `\x1b_G${body}\x1b\\`;
  return tmux ? wrapTmux(sequence) : sequence;
};

/** The commands that send a picture and say how many cells it takes. */
export function transmitChunks(
  picture: Upload,
  options: { id: number; cols: number; rows: number; tmux: boolean },
): string[] {
  const { id, cols, rows, tmux } = options;
  const base64 = Buffer.from(picture.zlib).toString("base64");
  const chunks: string[] = [];
  for (let at = 0; at < base64.length || at === 0; at += CHUNK) {
    const more = at + CHUNK < base64.length ? 1 : 0;
    const first = `a=T,U=1,f=32,o=z,t=d,s=${picture.width},v=${picture.height},i=${id},c=${cols},r=${rows},`;
    chunks.push(
      command(`${at === 0 ? first : ""}q=2,m=${more};${base64.slice(at, at + CHUNK)}`, tmux),
    );
  }
  return chunks;
}

/** Delete a picture and its data. */
export const deleteSequence = (id: number, tmux: boolean): string =>
  command(`a=d,d=I,i=${id},q=2`, tmux);

/** Ends a picture that was not sent completely; the terminal drops it. */
const abortSequence = (tmux: boolean): string => command("q=2,m=0;", tmux);

interface Entry {
  id: number;
  bytes: number;
  /** Sent, or waiting to be. */
  sent: boolean;
  /** The output can never take one of its parts. */
  failed: boolean;
}

/** Commands that go out one after the other. */
interface Job {
  id: number | null;
  sequences: Uint8Array[];
  /** The first one that was not accepted yet. */
  next: number;
}

export interface KittyOptions {
  tmux: boolean;
  random?: () => number;
  /** The pictures used longest ago are deleted beyond these. */
  maxImages?: number;
  maxBytes?: number;
}

/** The pictures in the terminal. `use` is called while painting, `pump` once after it. */
export class KittyImages {
  readonly #tmux: boolean;
  readonly #maxImages: number;
  readonly #maxBytes: number;
  /** Least recently used first. */
  readonly #entries = new Map<string, Entry>();
  #bytes = 0;
  readonly #queue: Job[] = [];
  #nextId: number;
  /** Bytes in one write; less when the output says that is too much. */
  #budget = 64 * 1024;

  constructor(options: KittyOptions) {
    this.#tmux = options.tmux;
    this.#maxImages = options.maxImages ?? 1024;
    this.#maxBytes = options.maxBytes ?? 192 * 1024 * 1024;
    // Two programs in one terminal must not use the same ids.
    this.#nextId = 1 + Math.floor((options.random ?? Math.random)() * MAX_ID);
  }

  /**
   * The id that shows picture `key`, or null when it cannot be sent. `load` is called when the
   * terminal does not have it.
   */
  use(key: string, cols: number, rows: number, load: () => Upload): number | null {
    let entry = this.#entries.get(key);
    if (entry) {
      this.#entries.delete(key);
      this.#entries.set(key, entry);
    }
    if (entry?.failed) return null;
    if (entry?.sent) return entry.id;
    const picture = load();
    if (!entry) {
      entry = { id: this.#newId(), bytes: 0, sent: false, failed: false };
      this.#entries.set(key, entry);
    }
    this.#bytes += picture.width * picture.height * 4 - entry.bytes;
    entry.bytes = picture.width * picture.height * 4;
    entry.sent = true;
    while (
      this.#entries.size > 1 &&
      (this.#entries.size > this.#maxImages || this.#bytes > this.#maxBytes)
    ) {
      this.#evict();
    }
    const { id } = entry;
    const chunks = transmitChunks(picture, { id, cols, rows, tmux: this.#tmux });
    this.#queue.push({ id, sequences: chunks.map((chunk) => encoder.encode(chunk)), next: 0 });
    return id;
  }

  /** Write what is waiting. False when the output is full: call it again after the next frame. */
  pump(write: Write): boolean {
    for (let job = this.#queue[0]; job; job = this.#queue[0]) {
      while (job.next < job.sequences.length) {
        let count = 0;
        let size = 0;
        for (const sequence of job.sequences.slice(job.next)) {
          if (count > 0 && size + sequence.length > this.#budget) break;
          size += sequence.length;
          count++;
        }
        const bytes = Buffer.concat(job.sequences.slice(job.next, job.next + count));
        try {
          if (!write(bytes)) return false;
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          if (count > 1) this.#budget = Math.max(1, Math.floor(size / 2));
          else this.#fail(job);
          continue;
        }
        job.next += count;
      }
      this.#queue.shift();
    }
    return true;
  }

  /** The terminal may have lost the pictures, so each is sent again when it is used. */
  reset(): void {
    const abort = this.#abort();
    this.#queue.length = 0;
    if (abort) this.#queue.push({ id: null, sequences: [encoder.encode(abort)], next: 0 });
    for (const entry of this.#entries.values()) entry.sent = false;
  }

  /** Delete everything Tcord sent, in one write. */
  deleteAll(write: Write): boolean {
    const deletions = [...this.#entries.values()].map(({ id }) => deleteSequence(id, this.#tmux));
    const text = this.#abort() + deletions.join("");
    this.#queue.length = 0;
    this.#entries.clear();
    this.#bytes = 0;
    return text === "" || write(encoder.encode(text));
  }

  /** What ends a picture that was sent halfway, if there is one. */
  #abort(): string {
    const job = this.#queue[0];
    const halfway = job && job.next > 0 && job.next < job.sequences.length;
    return halfway ? abortSequence(this.#tmux) : "";
  }

  #newId(): number {
    const used = new Set(Array.from(this.#entries.values(), ({ id }) => id));
    let id = this.#nextId;
    while (used.has(id)) id = (id % MAX_ID) + 1;
    this.#nextId = (id % MAX_ID) + 1;
    return id;
  }

  #evict(): void {
    const oldest = this.#entries.entries().next().value;
    if (!oldest) return;
    const [key, { id, bytes }] = oldest;
    this.#entries.delete(key);
    this.#bytes -= bytes;
    // One that has not started is not sent at all; one that has is finished first.
    const waiting = this.#queue.findIndex((job) => job.id === id && job.next === 0);
    if (waiting >= 0) this.#queue.splice(waiting, 1);
    const sequences = [encoder.encode(deleteSequence(id, this.#tmux))];
    this.#queue.push({ id: null, sequences, next: 0 });
  }

  /** The output can never take the next part: give the picture up. */
  #fail(job: Job): void {
    for (const entry of this.#entries.values()) if (entry.id === job.id) entry.failed = true;
    if (job.next === 0) {
      job.next = job.sequences.length;
      return;
    }
    job.sequences = [encoder.encode(abortSequence(this.#tmux))];
    job.next = 0;
    job.id = null;
  }
}
