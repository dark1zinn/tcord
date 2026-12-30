/** Files that wait in a draft: from disk, dropped on the terminal, or pasted. */
import { readdir, rm, stat } from "node:fs/promises";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writePrivate } from "../core/files.ts";
import { t } from "../core/i18n.ts";
import type { ChannelItem } from "../engine/generated/ChannelItem.ts";
import type { OutgoingFile } from "../engine/generated/OutgoingFile.ts";
import { EngineError, type EnginePort } from "../engine/port.ts";
import { humanSize } from "../render/files.ts";
import type { DraftFile, Drafts } from "./drafts.ts";
import type { Notify } from "./errors.ts";

/** Discord's limit for one message. */
export const MAX_FILES = 10;
const SPOILER = "SPOILER_";
/** Another window may still use what is younger. */
const LEFT_BEHIND_MS = 24 * 60 * 60 * 1000;

const home = (path: string): string => path.replace(/^~(?=\/|$)/, () => homedir());

/** Undo what terminals do to a dropped path: quotes, backslashes, or an address. */
function plainPath(text: string): string {
  const path = text.trim();
  if (path.startsWith("file://")) {
    try {
      return fileURLToPath(path);
    } catch {
      return "";
    }
  }
  const quoted = /^(['"])(.*)\1$/.exec(path);
  return quoted ? (quoted[2] ?? "").replaceAll("'\\''", "'") : home(path);
}

function isFile(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The files a pasted text names, if it is nothing but their paths. */
export function droppedFiles(text: string): string[] {
  const lines = text.split("\n").filter((line) => line.trim());
  if (lines.length === 0 || lines.length > MAX_FILES || text.length > 8192) return [];
  const paths = lines.map((line) => {
    const path = plainPath(line);
    if (isFile(path)) return path;
    const plain = path.replace(/\\(.)/g, "$1");
    return isFile(plain) ? plain : null;
  });
  return paths.every((path) => path !== null) ? paths : [];
}

export interface AttachmentsOptions {
  engine: EnginePort;
  /** The channel it is for. */
  open(): ChannelItem | null;
  drafts: Drafts;
  /** Where pasted pictures and texts are kept. */
  folder: string;
  notify: Notify;
  changed(): void;
}

export class Attachments {
  readonly #options: AttachmentsOptions;

  constructor(options: AttachmentsOptions) {
    this.#options = options;
  }

  get #channelId(): string {
    return this.#options.open()?.id ?? "";
  }

  /** Those of the open channel. */
  get files(): readonly DraftFile[] {
    return this.#options.drafts.draft(this.#channelId).files;
  }

  /** Why no file can be added now. */
  get refusal(): string | null {
    const { open, drafts } = this.#options;
    const channel = open();
    if (!channel?.attachable) return t("You don't have permission to send files here.");
    if (drafts.edit(channel.id)) return t("Files can't be added while you edit a message.");
    return null;
  }

  /** Add files from disk to the draft of the open channel. */
  add(paths: readonly string[]): Promise<void> {
    return this.#add(
      paths.map((path) => {
        const full = resolve(home(path));
        return { path: full, name: basename(full), temporary: false };
      }),
    );
  }

  async #add(files: readonly OutgoingFile[]): Promise<void> {
    const { open, drafts, notify, changed } = this.#options;
    const channel = open();
    for (const file of files) {
      const refusal = this.refusal ?? (channel && (await this.#problemOf(file, channel)));
      if (channel && refusal === null) {
        const { size } = await stat(file.path);
        drafts.setFiles(channel.id, [...drafts.draft(channel.id).files, { ...file, size }]);
        continue;
      }
      if (file.temporary) await rm(file.path, { force: true });
      if (refusal) notify(refusal, "warning");
    }
    changed();
  }

  async #problemOf(
    { path, name }: OutgoingFile,
    channel: { id: string; maxFileSize: number },
  ): Promise<string | null> {
    const known = await stat(path).catch(() => null);
    if (!known?.isFile()) return t("{name} can't be read.", { name });
    if (known.size === 0) return t("{name} is empty.", { name });
    if (known.size > channel.maxFileSize) {
      const [size, limit] = [known.size, channel.maxFileSize].map(humanSize);
      return t("{name} is too large: {size}, and at most {limit} are allowed here.", {
        name,
        size: size ?? "",
        limit: limit ?? "",
      });
    }
    if (this.#options.drafts.draft(channel.id).files.length >= MAX_FILES) {
      return t("A message can have at most {limit} files.", { limit: MAX_FILES });
    }
    return null;
  }

  #newFile(ending: string): string {
    return join(this.#options.folder, `${crypto.randomUUID()}${ending}`);
  }

  /** Add a text as a file. */
  async addText(text: string): Promise<void> {
    const path = this.#newFile(".txt");
    await writePrivate(path, text);
    await this.#add([{ path, name: "message.txt", temporary: true }]);
  }

  /** Add the picture or the files in the clipboard. Text is returned; the caller inserts it. */
  async paste(): Promise<string | null> {
    const { engine, notify } = this.#options;
    const held = await engine.clipboard(this.#newFile(".png")).catch((error: unknown) => {
      if (!(error instanceof EngineError) || error.code !== "desktop") throw error;
      notify(t("Tcord can't read the clipboard."), "warning");
      return null;
    });
    if (held === null) return null;
    switch (held.kind) {
      case "files":
        await this.add(held.paths);
        return null;
      case "picture":
        await this.#add([{ path: held.path, name: "picture.png", temporary: true }]);
        return null;
      case "text":
        return held.text;
      case "empty":
        notify(t("The clipboard is empty."), "info");
        return null;
    }
  }

  remove(file: DraftFile): void {
    const { drafts } = this.#options;
    drafts.setFiles(
      this.#channelId,
      this.files.filter((other) => other !== file),
    );
    if (file.temporary) void rm(file.path, { force: true });
  }

  isSpoiler({ name }: DraftFile): boolean {
    return name.startsWith(SPOILER);
  }

  /** Hide a file behind a spoiler, or not any more. */
  toggleSpoiler(file: DraftFile): void {
    const name = this.isSpoiler(file) ? file.name.slice(SPOILER.length) : SPOILER + file.name;
    this.#options.drafts.setFiles(
      this.#channelId,
      this.files.map((other) => (other === file ? { ...file, name } : other)),
    );
  }

  /** Those of all drafts and of messages that are not sent yet. */
  get #wanted(): OutgoingFile[] {
    const { drafts, engine } = this.#options;
    return [...drafts.files, ...engine.unsent().flatMap(({ files }) => files)];
  }

  /** Delete pasted files that no draft has any more, such as after a crash. */
  async clean(): Promise<void> {
    const { folder } = this.#options;
    const names = await readdir(folder).catch(() => []);
    const kept = new Set(this.#wanted.map(({ path }) => path));
    for (const path of names.map((name) => join(folder, name))) {
      const known = await stat(path).catch(() => null);
      const isOld = known !== null && Date.now() - known.mtimeMs > LEFT_BEHIND_MS;
      if (isOld && !kept.has(path)) await rm(path, { force: true });
    }
  }

  /** Tcord ends. Without drafts to come back to, their files go too. */
  async close(): Promise<void> {
    const { drafts } = this.#options;
    if (drafts.isKept) return;
    const made = this.#wanted.filter(({ temporary }) => temporary);
    await Promise.all(made.map(({ path }) => rm(path, { force: true })));
  }

  /** The user logged out. */
  clear(): Promise<void> {
    return rm(this.#options.folder, { recursive: true, force: true });
  }
}
