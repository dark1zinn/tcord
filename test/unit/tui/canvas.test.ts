import { expect, test } from "bun:test";
import { Canvas, hitAt } from "../../../src/tui/canvas.ts";
import { GLYPHS } from "../../../src/tui/theme/glyphs.ts";
import { THEMES } from "../../../src/tui/theme/themes.ts";
import { PlainSurface } from "../../fakes/surface.ts";

function canvas(w: number, h: number): { surface: PlainSurface; canvas: Canvas } {
  const surface = new PlainSurface(w, h);
  return { surface, canvas: new Canvas(surface, THEMES["tcord-dark"], GLYPHS.unicode, w, h) };
}

test("text stays inside the clipped area on every side", () => {
  const { surface, canvas: c } = canvas(10, 5);
  c.clip({ x: 2, y: 1, w: 5, h: 2 }, () => {
    c.text(2, 0, "above", "text");
    c.text(0, 1, "abcdefghij", "text");
    c.text(3, 2, "漢字漢", "text");
    c.text(2, 3, "below", "text");
    c.fill({ x: 0, y: 0, w: 10, h: 5 }, "surface");
    c.text(0, 1, "abcdefghij", "text");
    c.text(3, 2, "漢字漢", "text");
  });
  expect(surface.text()).toBe("\n  cdef…\n   漢…\n\n");
});

test("a box is drawn with the set's characters", () => {
  const { surface, canvas: c } = canvas(4, 3);
  c.box({ x: 0, y: 0, w: 4, h: 3 }, true, "accent");
  expect(surface.text()).toBe("┏━━┓\n┃  ┃\n┗━━┛");
});

test("the topmost target gets the click, and clipped ones only what is visible", () => {
  const { canvas: c } = canvas(10, 5);
  const seen: string[] = [];
  c.hit({ rect: { x: 0, y: 0, w: 10, h: 5 }, wheel: () => seen.push("list") });
  c.clip({ x: 0, y: 1, w: 10, h: 2 }, () => {
    c.hit({ rect: { x: 1, y: 0, w: 3, h: 3 }, click: () => seen.push("row") });
  });
  hitAt(c.hits, 2, 1)?.click?.(2, 1);
  expect(hitAt(c.hits, 2, 0)?.click).toBeUndefined();
  hitAt(c.hits, 2, 1, true)?.wheel?.(1);
  expect(seen).toEqual(["row", "list"]);
});
