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
import { Canvas } from "./canvas.ts";
import { type Key, keysFromEvent } from "./keymap/keys.ts";
import type { Glyphs } from "../core/glyphs.ts";
import type { Theme } from "./theme/themes.ts";

export interface ScreenApp {
  readonly theme: Theme;
  readonly glyphs: Glyphs;
  paint(canvas: Canvas): void;
  key(key: Key): void;
  paste(text: string): void;
  mouse(input: MouseInput): void;
  /** The terminal window got or lost the keyboard. */
  attention(present: boolean): void;
}

export interface MouseInput {
  kind: "move" | "down" | "drag" | "up" | "wheel";
  x: number;
  y: number;
  right?: boolean;
  /** Of the wheel; -1 is up. */
  direction?: -1 | 1;
}

export class Screen extends Renderable {
  readonly #renderer: CliRenderer;
  readonly #app: ScreenApp;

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
    const { cursor } = canvas;
    // Terminals count from 1.
    this.#renderer.setCursorPosition((cursor?.x ?? 0) + 1, (cursor?.y ?? 0) + 1, cursor !== null);
  }

  protected override onMouseEvent(event: MouseEvent): void {
    const { type, button, x, y } = event;
    switch (type) {
      case "down":
        // The middle button pastes in many terminals; the wheel's have events of their own.
        if (button === 0 || button === 2)
          this.#app.mouse({ kind: "down", x, y, right: button === 2 });
        return;
      case "scroll": {
        const direction = event.scroll?.direction;
        if (direction !== "up" && direction !== "down") return;
        this.#app.mouse({ kind: "wheel", x, y, direction: direction === "up" ? -1 : 1 });
        return;
      }
      case "drag":
        this.#app.mouse({ kind: "drag", x, y });
        return;
      case "up":
      case "drag-end":
        this.#app.mouse({ kind: "up", x, y });
        return;
      case "move":
      case "over":
        this.#app.mouse({ kind: "move", x, y });
        return;
      default:
        return;
    }
  }
}
