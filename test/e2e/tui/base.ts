/** A program made of the interface's base, for base.test.ts. Shows what it receives. */
import { createCliRenderer } from "@opentui/core";
import { defaultSettings } from "../../../src/core/config/settings.ts";
import { KeyReader, Keymap } from "../../../src/tui/keymap/keymap.ts";
import { Screen, type ScreenApp } from "../../../src/tui/screen.ts";
import { resolveThemeName } from "../../../src/tui/theme/detect.ts";
import { GLYPHS } from "../../../src/tui/theme/glyphs.ts";
import { THEMES } from "../../../src/tui/theme/themes.ts";

const { stdin, stdout, env } = process;
const theme = await resolveThemeName(defaultSettings().appearance.theme, {
  env,
  input: stdin,
  output: stdout,
});
const renderer = await createCliRenderer({ exitOnCtrlC: false, screenMode: "alternate-screen" });
let last = "nothing yet";
let clicks = 0;
const show = (text: string): void => {
  last = text;
  renderer.requestRender();
};
const reader = new KeyReader(new Keymap("standard"), () => show("sequence ended"));

const app: ScreenApp = {
  theme: THEMES[theme],
  glyphs: GLYPHS.unicode,
  paint(canvas) {
    const rect = { x: 0, y: 0, w: canvas.width, h: 6 };
    canvas.box(rect, true, "accent");
    canvas.text(2, 1, `theme ${theme}, ${canvas.width}x${canvas.height}`, "text");
    canvas.text(2, 2, `last: ${last}`, "text");
    canvas.text(2, 3, `clicks: ${clicks}`, "text");
    canvas.text(2, 4, "hostile \x1b]0;title\x07 \u202etext 漢字", "text");
    canvas.hit({
      rect,
      click: () => show(`click ${++clicks}`),
      wheel: (way) => show(`wheel ${way}`),
    });
    canvas.cursor = { x: 2, y: 8 };
  },
  key(key) {
    const action = reader.read(key, "messages");
    if (action === "app.quit") renderer.destroy();
    show(action ?? `unknown ${key}`);
  },
  paste: (text) => show(`paste ${JSON.stringify(text)}`),
  attention: (present) => show(present ? "focused" : "unfocused"),
};
new Screen(renderer, app);
