/** Arithmetic on `#rrggbb` colours. */

export type Hex = `#${string}`;

const channels = (hex: Hex): [number, number, number] => {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
};

/** Discord sends colours as numbers. */
export const fromNumber = (rgb: number): Hex =>
  `#${(rgb & 0xffffff).toString(16).padStart(6, "0")}`;

/** `from` moved `amount` (0 to 1) of the way to `to`. */
export function mix(from: Hex, to: Hex, amount: number): Hex {
  const target = channels(to);
  const [red = 0, green = 0, blue = 0] = channels(from).map((value, index) =>
    Math.round(value + ((target[index] ?? 0) - value) * amount),
  );
  return fromNumber((red << 16) | (green << 8) | blue);
}

/** Relative luminance as WCAG defines it: 0 is black, 1 is white. */
export function luminance(hex: Hex): number {
  const [red = 0, green = 0, blue = 0] = channels(hex).map((value) => {
    const share = value / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** Contrast ratio as WCAG defines it, 1 to 21. */
export function contrast(one: Hex, other: Hex): number {
  const [light = 0, dark = 0] = [luminance(one), luminance(other)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

/** Black or white, whichever is easier to read on `background`. */
export const inkOn = (background: Hex): Hex =>
  contrast("#ffffff", background) >= contrast("#000000", background) ? "#ffffff" : "#000000";

/** `color`, made lighter or darker until it can be read as text on `background`. */
export function readable(color: Hex, background: Hex): Hex {
  const target = inkOn(background);
  for (let step = 0; step < 10; step++) {
    const candidate = mix(color, target, step / 10);
    if (contrast(candidate, background) >= 4.5) return candidate;
  }
  return target;
}
