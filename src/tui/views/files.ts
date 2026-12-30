/** Choose a file by its path. */
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { t } from "../../core/i18n.ts";
import { fold, fuzzy, truncate, width } from "../../core/text.ts";
import { humanSize } from "../../render/files.ts";
import { dayLabel } from "../../render/time.ts";
import type { Canvas } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { paintPopup } from "../menu.ts";
import { paintMarker, scrollTo } from "../parts.ts";

interface Entry {
  name: string;
  folded: string;
  isFolder: boolean;
  size: number;
  changed: number;
}

const COLUMNS = 72;
const ROWS = 14;
/** The folder of the last file, for the next one. */
let lastFolder: string | null = null;

const short = (path: string): string => {
  const home = homedir();
  return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
};

/** Folders by name, then files with the newest first. */
async function entriesOf(folder: string): Promise<Entry[]> {
  const names = await readdir(folder);
  const entries = await Promise.all(
    names.map(async (name): Promise<Entry | null> => {
      // Links that lead nowhere, and files that are gone already.
      const known = await stat(join(folder, name)).catch(() => null);
      const isFolder = known?.isDirectory() ?? false;
      if (!known || (!isFolder && !known.isFile())) return null;
      return { name, folded: fold(name), isFolder, size: known.size, changed: known.mtimeMs };
    }),
  );
  return entries
    .filter((entry) => entry !== null)
    .sort(
      (one, other) =>
        Number(other.isFolder) - Number(one.isFolder) ||
        (one.isFolder ? one.name.localeCompare(other.name) : other.changed - one.changed),
    );
}

export class FilePicker implements Layer {
  readonly #host: Host;
  readonly #pick: (path: string) => void;
  readonly #input = new TextInput();
  /** The folder whose content is listed. */
  #folder = "";
  #entries: Entry[] = [];
  #matches: Entry[] = [];
  #problem: string | null = null;
  #isLoading = false;
  /** Enter was pressed before the folder was read. */
  #isChosen = false;
  #cursor = 0;
  #top = 0;

  constructor(host: Host, pick: (path: string) => void) {
    this.#host = host;
    this.#pick = pick;
    this.#enter(lastFolder ?? homedir());
  }

  #enter(folder: string): void {
    this.#input.set(short(folder).replace(/\/?$/, "/"));
    this.#typed();
  }

  /** The folder and the start of a name in the text. */
  get #path(): { folder: string; name: string } {
    const text = this.#input.text.replace(/^~(?=\/|$)/, () => homedir());
    const path = isAbsolute(text) ? text : join(homedir(), text);
    const at = path.lastIndexOf("/");
    return { folder: path.slice(0, at) || "/", name: path.slice(at + 1) };
  }

  #typed(): void {
    this.#isChosen = false;
    const { folder } = this.#path;
    if (folder !== this.#folder) {
      this.#folder = folder;
      this.#entries = [];
      this.#problem = null;
      this.#isLoading = true;
      void this.#load(folder);
    }
    this.#search();
  }

  async #load(folder: string): Promise<void> {
    let entries: Entry[] = [];
    let problem: string | null = null;
    try {
      entries = await entriesOf(folder);
    } catch {
      problem = t("This folder can't be read.");
    }
    if (folder !== this.#folder) return;
    this.#entries = entries;
    this.#problem = problem;
    this.#isLoading = false;
    this.#search();
    if (this.#isChosen) this.#open(this.#matches[0]);
    this.#host.redraw();
  }

  #search(): void {
    const { name } = this.#path;
    const query = fold(name);
    this.#cursor = 0;
    this.#top = 0;
    this.#matches = this.#entries
      // Hidden ones only for those who ask for them.
      .filter((entry) => name.startsWith(".") || !entry.name.startsWith("."))
      .map((entry) => {
        const start = query && entry.folded.startsWith(query) ? 10 : 0;
        const score = fuzzy(query, entry.folded);
        return { entry, score: score && score + start };
      })
      .filter(({ score }) => score > 0)
      .sort((one, other) => other.score - one.score)
      .map(({ entry }) => entry);
  }

  #open(entry: Entry | undefined): void {
    if (!entry) return;
    const path = join(this.#folder, entry.name);
    if (entry.isFolder) return this.#enter(path);
    lastFolder = this.#folder;
    this.#host.remove(this);
    this.#pick(path);
  }

  #move(by: number): void {
    this.#cursor = Math.max(0, Math.min(this.#matches.length - 1, this.#cursor + by));
  }

  key(key: Key): void {
    switch (key) {
      case "escape":
        return this.#host.remove(this);
      case "enter":
        if (this.#isLoading) this.#isChosen = true;
        else this.#open(this.#matches[this.#cursor]);
        return;
      case "tab": {
        // As in a shell: write the marked name.
        const entry = this.#matches[this.#cursor];
        if (entry?.isFolder) this.#enter(join(this.#folder, entry.name));
        else if (entry) this.#input.set(short(join(this.#folder, entry.name)));
        return;
      }
      case "shift+tab":
        return this.#up();
      case "down":
        return this.#move(1);
      case "up":
        return this.#move(-1);
      case "pagedown":
        return this.#move(ROWS);
      case "pageup":
        return this.#move(-ROWS);
      default: {
        const before = this.#input.text;
        this.#input.key(key);
        if (this.#input.text !== before) this.#typed();
      }
    }
  }

  /** To the folder above, with the one the user comes from marked. */
  #up(): void {
    this.#enter(dirname(this.#folder));
  }

  paste(text: string): void {
    // A path takes the place of the one that is there.
    if (isAbsolute(text) || text.startsWith("~")) this.#input.set("");
    this.#input.insert(text.trim());
    this.#typed();
  }

  hints(): Hint[] {
    const isFolder = this.#matches[this.#cursor]?.isFolder;
    return [
      { keys: "Enter", text: isFolder ? t("open") : t("attach") },
      { keys: "Up/Down", text: t("move") },
      { keys: "Shift+Tab", text: t("folder above") },
      { keys: "Esc", text: t("close") },
    ];
  }

  paint(canvas: Canvas): void {
    const rows = Math.min(ROWS, canvas.area.h - 5);
    const inner = paintPopup(canvas, t("Attach a file"), COLUMNS, rows + 2, {
      close: () => this.#host.remove(this),
    });
    canvas.clip(inner, () => {
      const { x, y, w } = inner;
      this.#input.paint(canvas, { x: x + 1, y, w: w - 2, h: 1 }, true);
      canvas.rule(x, y + 1, w, canvas.glyphs.line, "border");
      this.#paintMatches(canvas, x, y + 2, w, rows);
    });
  }

  #paintMatches(canvas: Canvas, x: number, y: number, w: number, rows: number): void {
    if (this.#matches.length === 0) {
      const text = this.#problem ?? (this.#entries.length > 0 ? t("Nothing matches.") : "");
      canvas.text(x + 1, y, text, "muted");
      return;
    }
    this.#top = scrollTo(this.#top, this.#cursor, this.#matches.length, rows);
    canvas.hit({ rect: { x, y, w, h: rows }, wheel: (direction) => this.#move(direction) });
    this.#matches.slice(this.#top, this.#top + rows).forEach((entry, index) => {
      const row = { x, y: y + index, w, h: 1 };
      if (this.#top + index === this.#cursor) paintMarker(canvas, row, true);
      else canvas.hover(row);
      const note = entry.isFolder
        ? ""
        : `${humanSize(entry.size)}  ${dayLabel(entry.changed, Date.now())}`;
      const name = entry.isFolder ? `${entry.name}/` : entry.name;
      const room = w - 4 - width(note);
      const color = entry.isFolder ? "accent" : "text";
      canvas.text(
        x + 2,
        row.y,
        truncate(basename(name) + (entry.isFolder ? "/" : ""), room),
        color,
      );
      canvas.textRight(x + w - 1, row.y, note, "muted");
      canvas.hit({ rect: row, click: () => this.#open(entry) });
    });
  }
}
