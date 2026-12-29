/** Pictures out of `▀`: each cell shows two pixels, one as its colour and one as its background. */
import { type Hex, fromNumber } from "../../core/color.ts";

export const HALF_BLOCK = "▀";

/** Colours of one cell. */
export type Block = readonly [top: Hex, bottom: Hex];

/**
 * The cells for `width`×`2·rows` RGBA pixels. Terminals know no transparency, so the pixels are laid
 * over `background` first.
 */
export function halfBlocks(rgba: Uint8Array, width: number, background: Hex): Block[] {
  const behind = Number.parseInt(background.slice(1), 16);
  const pixel = (index: number): Hex => {
    const at = index * 4;
    const alpha = (rgba[at + 3] ?? 0) / 255;
    let color = 0;
    for (let channel = 0; channel < 3; channel++) {
      const under = (behind >> (16 - 8 * channel)) & 255;
      const value = Math.round((rgba[at + channel] ?? 0) * alpha + under * (1 - alpha));
      color = (color << 8) | value;
    }
    return fromNumber(color);
  };
  const rows = Math.floor(rgba.length / 4 / width / 2);
  return Array.from({ length: rows * width }, (_, index): Block => {
    const top = Math.floor(index / width) * 2 * width + (index % width);
    return [pixel(top), pixel(top + width)];
  });
}
