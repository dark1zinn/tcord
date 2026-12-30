/**
 * Unsent text, one draft for each channel. Editing a message sets the draft aside until the edit is
 * saved or given up. Everything survives a restart, unless the user turned that off.
 */

import type { OutgoingFile } from "../engine/generated/OutgoingFile.ts";
import { type Mark, type Marked, moveMarks } from "./marks.ts";

/** Where drafts are kept between runs. */
export interface TextStore {
  read(): Promise<string | null>;
  /** Null removes it. */
  write(text: string | null): Promise<void>;
}

export interface Reply {
  messageId: string;
  author: string;
  /** The start of the message replied to. */
  preview: string;
}

export interface Typed extends Marked {
  /** Position in `text`. */
  cursor: number;
}

/** A file waiting to be sent. */
export interface DraftFile extends OutgoingFile {
  size: number;
}

export interface Draft extends Typed {
  reply: Reply | null;
  files: readonly DraftFile[];
}

export interface Edit extends Typed {
  messageId: string;
  /** The message before the edit, as Discord has it. */
  original: string;
}

interface Entry {
  draft: Draft;
  edit: Edit | null;
}

interface Saved {
  version: 1;
  /** Drafts of another account are not shown. */
  userId: string;
  channels: Record<string, Entry>;
}

/** Both, with what was lost in front of what was typed in the meantime. */
export function joined(lost: Draft, draft: Draft): Draft {
  const gap = lost.text && draft.text ? "\n" : "";
  const text = lost.text + gap + draft.text;
  const start = lost.text.length + gap.length;
  return {
    text,
    marks: [...lost.marks, ...draft.marks.map((mark) => ({ ...mark, at: mark.at + start }))],
    cursor: text.length,
    reply: draft.reply ?? lost.reply,
    files: [...lost.files, ...draft.files],
  };
}

const SAVE_AFTER_MS = 500;
export const NOTHING: Draft = { text: "", marks: [], cursor: 0, reply: null, files: [] };

export class Drafts {
  readonly #store: TextStore;
  readonly #failed: (error: unknown) => void;
  #entries = new Map<string, Entry>();
  #userId: string | null = null;
  #saved = true;
  #timer: Timer | undefined;
  /** Writes happen one after the other. */
  #writing: Promise<void> = Promise.resolve();
  #enabled: boolean;
  /** By channel, what Discord did not get. */
  readonly #unsent: () => Iterable<[string, Draft]>;

  /**
   * What `unsent` returns is saved as if it were in the drafts, so that it is there again however
   * Tcord ends. `failed` hears of drafts that could not be saved.
   */
  constructor(
    store: TextStore,
    enabled: boolean,
    unsent: () => Iterable<[string, Draft]>,
    failed: (error: unknown) => void,
  ) {
    this.#store = store;
    this.#unsent = unsent;
    this.#enabled = enabled;
    this.#failed = failed;
  }

  /** Read what this account left. Text typed since then wins. */
  async load(userId: string): Promise<void> {
    if (this.#userId === userId) return;
    if (this.#userId !== null) this.#entries.clear();
    this.#userId = userId;
    if (!this.#enabled) return;
    try {
      const saved = JSON.parse((await this.#store.read()) ?? "null") as Saved | null;
      if (saved?.version !== 1 || saved.userId !== userId || this.#userId !== userId) return;
      for (const [channelId, entry] of Object.entries(saved.channels)) {
        if (this.#entries.has(channelId)) continue;
        // Older versions did not have marks and files.
        const { draft, edit } = entry;
        this.#entries.set(channelId, {
          draft: { ...NOTHING, ...draft },
          edit: edit && { ...edit, marks: edit.marks ?? [] },
        });
      }
    } catch (error) {
      this.#failed(error);
    }
  }

  draft(channelId: string): Readonly<Draft> {
    return this.#entries.get(channelId)?.draft ?? NOTHING;
  }

  edit(channelId: string): Readonly<Edit> | null {
    return this.#entries.get(channelId)?.edit ?? null;
  }

  /** What the text box shows for a channel. */
  current(channelId: string): Readonly<Typed> {
    return this.edit(channelId) ?? this.draft(channelId);
  }

  /** Whether something unsent is waiting there. */
  has(channelId: string): boolean {
    const { text, files } = this.draft(channelId);
    return text.trim() !== "" || files.length > 0 || this.edit(channelId) !== null;
  }

  #change(channelId: string, change: (entry: Entry) => void): void {
    const entry = this.#entries.get(channelId) ?? { draft: NOTHING, edit: null };
    change(entry);
    const { text, reply, files } = entry.draft;
    const isEmpty = !entry.edit && !text && !reply && files.length === 0;
    if (isEmpty) this.#entries.delete(channelId);
    else this.#entries.set(channelId, entry);
    this.touch();
  }

  /** Something to be saved changed. */
  touch(): void {
    this.#saved = false;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.flush(), SAVE_AFTER_MS);
    this.#timer.unref();
  }

  /** The text box changed. */
  type(channelId: string, text: string, cursor: number): void {
    const before = this.current(channelId);
    const marks = text === before.text ? before.marks : moveMarks(before, text, cursor);
    this.#put(channelId, { text, cursor, marks });
  }

  #put(channelId: string, typed: Typed): void {
    this.#change(channelId, (entry) => {
      if (entry.edit) entry.edit = { ...entry.edit, ...typed };
      else entry.draft = { ...entry.draft, ...typed };
    });
  }

  /** Put `text` in the place of what stands between `from` and the cursor; it means `value`. */
  complete(channelId: string, from: number, text: string, value: string | null): void {
    const before = this.current(channelId);
    const rest = before.text.slice(before.cursor);
    const gap = rest.startsWith(" ") ? "" : " ";
    const cursor = from + text.length + 1;
    const whole = before.text.slice(0, from) + text + gap + rest;
    const marks: Mark[] = moveMarks(before, whole, from + text.length + gap.length);
    if (value !== null) marks.push({ at: from, text, value });
    marks.sort((one, other) => one.at - other.at);
    this.#put(channelId, { text: whole, cursor, marks });
  }

  /** Answer a message; the text already typed stays. Null takes it back. */
  reply(channelId: string, reply: Reply | null): void {
    this.#change(channelId, (entry) => (entry.draft = { ...entry.draft, reply }));
  }

  setFiles(channelId: string, files: readonly DraftFile[]): void {
    this.#change(channelId, (entry) => (entry.draft = { ...entry.draft, files }));
  }

  /** The files of all drafts. */
  get files(): DraftFile[] {
    return [...this.#entries.values()].flatMap(({ draft }) => draft.files);
  }

  /** Put a text into the draft, in front of what was typed in the meantime. */
  restore(channelId: string, lost: Draft): void {
    this.#change(channelId, (entry) => (entry.draft = joined(lost, entry.draft)));
  }

  /** Change a message; `typed` is what the box shows. */
  startEdit(channelId: string, messageId: string, original: string, typed: Marked): void {
    const { text, marks } = typed;
    this.#change(channelId, (entry) => {
      entry.edit = { messageId, original, text, marks, cursor: text.length };
    });
  }

  /** The draft from before the edit is back. */
  endEdit(channelId: string): void {
    this.#change(channelId, (entry) => (entry.edit = null));
  }

  /** The draft was sent. */
  sent(channelId: string): void {
    this.#change(channelId, (entry) => (entry.draft = NOTHING));
  }

  /** Save now what is not saved yet. */
  flush(): Promise<void> {
    clearTimeout(this.#timer);
    if (!this.#saved && this.#enabled && this.#userId !== null) {
      this.#saved = true;
      const all = new Map(this.#entries);
      // The last one first, since each goes in front of the others.
      for (const [channelId, lost] of [...this.#unsent()].toReversed()) {
        const { draft, edit } = all.get(channelId) ?? { draft: NOTHING, edit: null };
        all.set(channelId, { draft: joined(lost, draft), edit });
      }
      const channels = Object.fromEntries(all);
      const saved: Saved = { version: 1, userId: this.#userId, channels };
      this.#write(all.size > 0 ? JSON.stringify(saved) : null);
    }
    return this.#writing;
  }

  /** Whether they are there again after a restart. */
  get isKept(): boolean {
    return this.#enabled;
  }

  /** Whether drafts are kept on disk. Turning it off removes the file. */
  enable(enabled: boolean): Promise<void> {
    if (enabled === this.#enabled) return this.#writing;
    this.#enabled = enabled;
    this.#saved = false;
    if (enabled) return this.flush();
    this.#write(null);
    return this.#writing;
  }

  /** The user logged out: forget everything, on disk too. */
  clear(): Promise<void> {
    clearTimeout(this.#timer);
    this.#entries.clear();
    this.#userId = null;
    this.#saved = true;
    this.#write(null);
    return this.#writing;
  }

  #write(text: string | null): void {
    this.#writing = this.#writing.then(() => this.#store.write(text)).catch(this.#failed);
  }
}
