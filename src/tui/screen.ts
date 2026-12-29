/** The whole terminal as one OpenTUI element that an app paints. */
import {
  type CliRenderer,
  type KeyEvent,
  type MouseEvent,
  type OptimizedBuffer,
  type PasteEvent,
  Renderable,
  type RenderContext,
} from "@opentui/core";
import { Canvas, type Hit, hitAt } from "./canvas.ts";
import { type Key, keysFromEvent } from "./keymap/keys.ts";
import type { Glyphs } from "../core/glyphs.ts";
import type { Theme } from "./theme/themes.ts";

export interface ScreenApp {
  readonly theme: Theme;
  readonly glyphs: Glyphs;
  paint(canvas: Canvas): void;
  key(key: Key): void;
  paste(text: string): void;
  /** The terminal window got or lost the keyboard. */
  attention(present: boolean): void;
}

export class Screen extends Renderable {
  readonly #renderer: CliRenderer;
  readonly #app: ScreenApp;
  #hits: Hit[] = [];

  constructor(renderer: CliRenderer, app: ScreenApp) {
    // OpenTUI's own types do not agree under `exactOptionalPropertyTypes`.
    super(renderer as RenderContext, { position: "absolute", width: "100%", height: "100%" });
    this.#renderer = renderer;
    this.#app = app;
    renderer.root.add(this);
    renderer.keyInput.on("keypress", (event: KeyEvent) => {
      for (const key of keysFromEvent(event)) app.key(key);
    });
    renderer.keyInput.on("paste", (event: PasteEvent) => {
      app.paste(new TextDecoder().decode(event.bytes));
    });
    renderer.on("focus", () => app.attention(true));
    renderer.on("blur", () => app.attention(false));
  }

  protected override renderSelf(buffer: OptimizedBuffer): void {
    const { theme, glyphs } = this.#app;
    const canvas = new Canvas(buffer, theme, glyphs, this.width, this.height);
    canvas.fill(canvas.area, "background");
    this.#app.paint(canvas);
    this.#hits = canvas.hits;
    const { cursor } = canvas;
    // Terminals count from 1.
    this.#renderer.setCursorPosition((cursor?.x ?? 0) + 1, (cursor?.y ?? 0) + 1, cursor !== null);
  }

  protected override onMouseEvent(event: MouseEvent): void {
    if (event.type === "down" && event.button === 0) {
      hitAt(this.#hits, event.x, event.y)?.click?.(event.x, event.y);
    } else if (event.type === "scroll") {
      const direction = event.scroll?.direction;
      if (direction !== "up" && direction !== "down") return;
      hitAt(this.#hits, event.x, event.y, true)?.wheel?.(direction === "up" ? -1 : 1);
    } else return;
    this.requestRender();
  }
}
