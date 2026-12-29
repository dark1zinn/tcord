/**
 * The pictures on screen. A painter asks for one and gets what is there: nothing at first, then the
 * picture once the engine has fetched and decoded it. Only what is painted is fetched.
 */
import { promisify } from "node:util";
import { deflate } from "node:zlib";
import type { Hex } from "../../core/color.ts";
import { EngineError, type EnginePort, type PreparedImage } from "../../engine/port.ts";
import type { Picture } from "../../render/line.ts";
import type { Canvas } from "../canvas.ts";
import type { Protocol } from "./detect.ts";
import { type Block, HALF_BLOCK, halfBlocks } from "./halfblock.ts";
import {
  idColor,
  KittyImages,
  MAX_CELLS,
  placeholderRow,
  type Upload,
  type Write,
} from "./kitty.ts";

const compress = promisify(deflate);

/** Fetched and decoded at the same time. */
const PARALLEL = 6;
/** Compressed pictures, or half blocks, that are kept to be shown again. */
const KEPT_BYTES = 96 * 1024 * 1024;
/** Faster than this looks no better and costs a lot over a slow line. */
const SHORTEST_FRAME_MS = 125;

type Frame =
  | { kind: "kitty"; upload: Upload }
  | { kind: "halfblock"; rgba: Uint8Array; blocks: Block[]; background: Hex | null };

interface Loaded {
  frames: Frame[];
  /** When each frame ends, counted from the start of the animation. */
  ends: number[];
  bytes: number;
}

export interface PicturesOptions {
  engine: Pick<EnginePort, "prepareImage">;
  protocol: Protocol;
  tmux: boolean;
  /** Pixels of a cell. */
  cell: { width: number; height: number };
  /** A picture is ready or failed, so the screen has to be drawn again. */
  changed(): void;
  random?: () => number;
}

export class Pictures {
  readonly #options: PicturesOptions;
  #protocol: Protocol;
  readonly #kitty: KittyImages;
  /** Least recently used first. */
  readonly #loaded = new Map<string, Loaded>();
  #bytes = 0;
  readonly #loading = new Set<string>();
  readonly #waiting: { key: string; picture: Picture; animate: boolean }[] = [];
  readonly #broken = new Set<string>();
  /** Those of them that may work later. */
  readonly #unreachable = new Set<string>();
  /** Counts what changes how messages look: which pictures are broken, and the protocol. */
  revision = 0;
  /** After how many milliseconds the next frame of something on screen is due. */
  nextFrame: number | null = null;
  /** Grows when everything is forgotten, so that late answers are dropped. */
  #generation = 0;
  /** Requests the engine works on. */
  #running = 0;

  constructor(options: PicturesOptions) {
    this.#options = options;
    this.#protocol = options.protocol;
    const { tmux, random } = options;
    this.#kitty = new KittyImages(random ? { tmux, random } : { tmux });
  }

  get protocol(): Protocol {
    return this.#protocol;
  }

  get cell(): { width: number; height: number } {
    return this.#options.cell;
  }

  /** Whether the text for this picture should be shown instead. */
  broken = (url: string): boolean => this.#broken.has(url);

  /** Draw another way from now on. */
  use(protocol: Protocol, write: Write): void {
    if (protocol === this.#protocol) return;
    this.clear(write);
    this.#protocol = protocol;
  }

  /** Forget all pictures, also in the terminal: they belong to the account that logs out. */
  clear(write: Write): void {
    this.#generation++;
    this.#loaded.clear();
    this.#bytes = 0;
    this.#waiting.length = 0;
    this.#loading.clear();
    this.#broken.clear();
    this.#unreachable.clear();
    this.revision++;
    this.#kitty.deleteAll(write);
  }

  /** The connection is back: pictures that could not be reached get another chance. */
  retry(): void {
    if (this.#unreachable.size === 0) return;
    for (const url of this.#unreachable) this.#broken.delete(url);
    this.#unreachable.clear();
    this.revision++;
  }

  /** The terminal may have lost its pictures. */
  reset(): void {
    this.#kitty.reset();
  }

  /** Before a frame is painted. */
  begin(): void {
    this.nextFrame = null;
  }

  /** After a frame was painted: send what it needs. False when some of it has to wait. */
  end(write: Write): boolean {
    return this.#kitty.pump(write);
  }

  /**
   * Draw one row of a picture. With `playing`, the milliseconds since the animation began, it moves.
   */
  draw(
    canvas: Canvas,
    picture: Picture,
    row: number,
    x: number,
    y: number,
    playing: number | null = null,
  ): void {
    const still = this.#get(picture, false);
    const all = playing !== null && picture.animated ? this.#get(picture, true) : null;
    // Without frames, the animation could not be had.
    const moving = all && all.frames.length > 0 ? all : null;
    const loaded = moving ?? still;
    const cols = Math.min(picture.cols, MAX_CELLS);
    if (!loaded) {
      canvas.fill({ x, y, w: cols, h: 1 }, "surface");
      return;
    }
    const index = moving && playing !== null ? this.#frameAt(moving, playing) : 0;
    const frame = loaded.frames[index];
    if (!frame) return;
    const visible = canvas.visible(x, y, cols);
    if (!visible) return;
    const [from, count] = visible;
    if (frame.kind === "kitty") {
      const key = `${this.#key(picture, moving !== null)}#${index}`;
      const id = this.#kitty.use(key, cols, picture.rows, () => frame.upload);
      if (id !== null) canvas.raw(x + from, y, placeholderRow(row, count, from), idColor(id));
      return;
    }
    if (frame.background !== canvas.theme.background) {
      frame.background = canvas.theme.background;
      frame.blocks = halfBlocks(frame.rgba, cols, frame.background);
    }
    for (let col = from; col < from + count; col++) {
      const block = frame.blocks[row * cols + col];
      if (block) canvas.raw(x + col, y, HALF_BLOCK, block[0], block[1]);
    }
  }

  /** The frame to show, which also says when the next one is due. */
  #frameAt(loaded: Loaded, playing: number): number {
    const total = loaded.ends.at(-1) ?? 0;
    if (loaded.frames.length < 2 || total <= 0) return 0;
    const time = playing % total;
    const index = Math.max(
      0,
      loaded.ends.findIndex((end) => time < end),
    );
    const left = Math.max(SHORTEST_FRAME_MS, (loaded.ends[index] ?? total) - time);
    this.nextFrame = Math.min(this.nextFrame ?? Infinity, left);
    return index;
  }

  #key(picture: Picture, animate: boolean): string {
    const { url, cols, rows, fit, decoration = "" } = picture;
    return `${cols}x${rows} ${fit} ${animate} ${url} ${decoration}`;
  }

  #get(picture: Picture, animate: boolean): Loaded | null {
    const key = this.#key(picture, animate);
    const loaded = this.#loaded.get(key);
    if (loaded) {
      this.#loaded.delete(key);
      this.#loaded.set(key, loaded);
      return loaded;
    }
    if (this.#protocol === "off" || this.#broken.has(picture.url) || this.#loading.has(key)) {
      return null;
    }
    this.#loading.add(key);
    // What was painted last is looked at now.
    this.#waiting.unshift({ key, picture, animate });
    // Pictures nobody waits for any more after fast scrolling.
    for (const dropped of this.#waiting.splice(64)) this.#loading.delete(dropped.key);
    this.#next();
    return null;
  }

  #next(): void {
    while (this.#running < PARALLEL) {
      const job = this.#waiting.shift();
      if (!job) return;
      this.#running++;
      void this.#load(job.key, job.picture, job.animate).finally(() => {
        this.#running--;
        this.#next();
      });
    }
  }

  async #load(key: string, picture: Picture, animate: boolean): Promise<void> {
    const generation = this.#generation;
    const { engine, cell, changed } = this.#options;
    const { url, cols, rows, fit, decoration } = picture;
    // Half blocks show one pixel in a column and two in a row.
    const small = this.#protocol === "halfblock";
    try {
      const prepared = await engine.prepareImage({
        url,
        width: small ? cols : cols * cell.width,
        height: small ? rows * 2 : rows * cell.height,
        fit,
        animate,
        ...(decoration && { decoration }),
      });
      const loaded = small
        ? blocksOf(prepared, cols, rows * 2)
        : await uploadsOf(prepared, cols * cell.width, rows * cell.height);
      if (generation !== this.#generation) return;
      this.#keep(key, loaded);
    } catch (error) {
      if (generation !== this.#generation) return;
      const code = error instanceof EngineError ? error.code : null;
      if (code === "cancelled") return;
      // Without the moving picture the still one stays.
      if (!animate) {
        this.#broken.add(url);
        if (code === "network" || code === "rateLimited") this.#unreachable.add(url);
        this.revision++;
      } else this.#keep(key, { frames: [], ends: [], bytes: 0 });
    }
    this.#loading.delete(key);
    changed();
  }

  #keep(key: string, loaded: Loaded): void {
    this.#loaded.set(key, loaded);
    this.#bytes += loaded.bytes;
    for (const [oldest, { bytes }] of this.#loaded) {
      if (this.#bytes <= KEPT_BYTES || oldest === key) break;
      this.#loaded.delete(oldest);
      this.#bytes -= bytes;
    }
  }
}

/** The engine keeps the shape of a picture; the cells need exactly their size. */
function padded(
  { width, height }: PreparedImage,
  rgba: Uint8Array,
  toWidth: number,
  toHeight: number,
): Uint8Array {
  if (width === toWidth && height === toHeight) return rgba;
  const out = new Uint8Array(toWidth * toHeight * 4);
  const left = Math.max(0, Math.floor((toWidth - width) / 2));
  const top = Math.max(0, Math.floor((toHeight - height) / 2));
  const columns = Math.min(width, toWidth);
  for (let y = 0; y < Math.min(height, toHeight); y++) {
    const from = y * width * 4;
    out.set(rgba.subarray(from, from + columns * 4), ((top + y) * toWidth + left) * 4);
  }
  return out;
}

const endsOf = (image: PreparedImage): number[] => {
  let end = 0;
  return image.frames.map(({ milliseconds }) => (end += milliseconds));
};

async function uploadsOf(image: PreparedImage, width: number, height: number): Promise<Loaded> {
  const frames = await Promise.all(
    image.frames.map(async ({ rgba }): Promise<Frame> => {
      // Off the main thread. The fastest level is nearly as small for pictures.
      const zlib = await compress(padded(image, rgba, width, height), { level: 1 });
      return { kind: "kitty", upload: { width, height, zlib } };
    }),
  );
  const bytes = frames.reduce(
    (sum, frame) => sum + (frame.kind === "kitty" ? frame.upload.zlib.length : 0),
    0,
  );
  return { frames, ends: endsOf(image), bytes };
}

function blocksOf(image: PreparedImage, width: number, height: number): Loaded {
  const frames = image.frames.map(({ rgba }): Frame => ({
    kind: "halfblock",
    rgba: padded(image, rgba, width, height),
    blocks: [],
    background: null,
  }));
  return { frames, ends: endsOf(image), bytes: frames.length * width * height * 20 };
}
