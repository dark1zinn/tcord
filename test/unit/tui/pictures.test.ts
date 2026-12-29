import { beforeEach, describe, expect, test } from "bun:test";
import { GLYPHS } from "../../../src/core/glyphs.ts";
import type { ImageRequest } from "../../../src/engine/generated/ImageRequest.ts";
import { EngineError, type PreparedImage } from "../../../src/engine/port.ts";
import type { Picture } from "../../../src/render/line.ts";
import { Canvas } from "../../../src/tui/canvas.ts";
import {
  chooseProtocol,
  detectPictures,
  type PictureOptions,
  type Protocol,
  type TerminalPictures,
} from "../../../src/tui/images/detect.ts";
import { DIACRITICS } from "../../../src/tui/images/diacritics.ts";
import { Pictures } from "../../../src/tui/images/pictures.ts";
import { THEMES } from "../../../src/tui/theme/themes.ts";
import { PlainSurface } from "../../fakes/surface.ts";
import { FakeTty } from "../../fakes/tty.ts";

describe("asking the terminal", () => {
  const CELL = "\x1b[6;20;10t";
  const ATTRIBUTES = "\x1b[?62;22c";
  const accepts = (question: string): string =>
    `\x1b_Gi=${/_Gi=(\d+),/.exec(question)?.[1]};OK\x1b\\`;

  const detect = (
    tty: FakeTty,
    env: Record<string, string>,
    more: Partial<PictureOptions> = {},
  ): Promise<TerminalPictures> =>
    detectPictures({
      env,
      input: tty,
      output: tty.out,
      allowPassthrough: true,
      run: async () => null,
      timeoutMs: 100,
      ...more,
    });

  test("kitty and Ghostty have pictures, however their answer arrives", async () => {
    for (const TERM of ["xterm-kitty", "xterm-ghostty"]) {
      const tty = new FakeTty((question) => [...(accepts(question) + CELL + ATTRIBUTES)]);
      const found = await detect(tty, { TERM }, { timeoutMs: 5000 });
      expect(found).toMatchObject({ kitty: true, tmux: false, cell: { width: 10, height: 20 } });
      expect([tty.isRaw, tty.paused, tty.listenerCount("data")]).toEqual([false, true, 0]);
    }
  });

  test("other terminals are not asked, because some say yes and show garbage", async () => {
    const tty = new FakeTty((question) => [accepts(question) + ATTRIBUTES]);
    const found = await detect(tty, { TERM_PROGRAM: "WezTerm", COLORTERM: "truecolor" });
    expect(found).toMatchObject({ kitty: false, truecolor: true });
    expect(found.reason).toContain("WezTerm");
    expect(tty.written).toEqual([]);
  });

  test("silence ends after a moment", async () => {
    const found = await detect(new FakeTty(() => []), { TERM: "xterm-kitty" }, { timeoutMs: 20 });
    expect(found.kitty).toBe(false);
  });

  const tmux = (answers: Record<string, string>) => {
    const calls: string[] = [];
    const run = async (args: readonly string[]): Promise<string | null> => {
      calls.push(args.join(" "));
      return answers[args.join(" ")] ?? null;
    };
    return { calls, run };
  };
  const CLIENT = "display -p #{client_termtype}\t#{client_termname}";
  const inTmux = { TMUX: "/tmp/tmux,1,0", TERM: "tmux-256color" };

  test("in tmux the terminal outside counts, and its answer comes after tmux's own", async () => {
    const { run, calls } = tmux({
      [CLIENT]: "kitty(0.39.1)\txterm-kitty",
      "show -Apv allow-passthrough": "on",
    });
    const tty = new FakeTty((question) => [
      `\x1b[6;32;16t${ATTRIBUTES}`,
      accepts(question.replaceAll("\x1b\x1b", "\x1b")),
      `${CELL}\x1b[0n`,
    ]);
    const found = await detect(tty, inTmux, { run, timeoutMs: 5000 });
    expect(found).toMatchObject({ kitty: true, tmux: true, cell: { width: 10, height: 20 } });
    expect(tty.written[0]).toStartWith("\x1bPtmux;\x1b\x1b_G");
    expect(calls.some((call) => call.startsWith("set"))).toBe(false);
  });

  test("tmux is told to let pictures through, unless the user does not want that", async () => {
    const answers = {
      [CLIENT]: "ghostty 1.2\txterm-ghostty",
      "show -Apv allow-passthrough": "off",
      "show -pv allow-passthrough": "",
      "set -p allow-passthrough on": "",
    };
    const answer = (question: string) => [ATTRIBUTES + accepts(question), "\x1b[0n"];
    const allowed = tmux(answers);
    expect((await detect(new FakeTty(answer), inTmux, allowed)).kitty).toBe(true);
    expect(allowed.calls).toContain("set -p allow-passthrough on");

    const forbidden = tmux(answers);
    const found = await detect(new FakeTty(answer), inTmux, {
      run: forbidden.run,
      allowPassthrough: false,
    });
    expect(found).toMatchObject({ kitty: false, reason: "tmux does not let pictures through" });
    expect(forbidden.calls).not.toContain("set -p allow-passthrough on");
  });

  test("a terminal from before tmux was started does not count", async () => {
    const { run } = tmux({ [CLIENT]: "WezTerm 20240203\txterm-256color" });
    const env = { ...inTmux, KITTY_WINDOW_ID: "1" };
    expect((await detect(new FakeTty(() => []), env, { run })).kitty).toBe(false);
  });

  test("the setting wins over what was found", () => {
    const none: TerminalPictures = {
      kitty: false,
      truecolor: true,
      tmux: false,
      cell: null,
      reason: "",
      restore: () => {},
    };
    expect(chooseProtocol("auto", { ...none, kitty: true }, {})).toBe("kitty");
    expect(chooseProtocol("auto", none, {})).toBe("halfblock");
    expect(chooseProtocol("auto", { ...none, truecolor: false }, {})).toBe("off");
    expect(chooseProtocol("auto", { ...none, kitty: true }, { NO_COLOR: "1" })).toBe("off");
    expect(chooseProtocol("kitty", none, {})).toBe("kitty");
    expect(chooseProtocol("off", { ...none, kitty: true }, {})).toBe("off");
  });
});

describe("drawing", () => {
  let requests: ImageRequest[];
  let answer: (request: ImageRequest) => Promise<PreparedImage>;
  let output: string;
  let full: boolean;
  let changes: number;

  const write = (bytes: Uint8Array): boolean => {
    if (full) return false;
    output += new TextDecoder().decode(bytes);
    return true;
  };

  /** Frames of one colour each. */
  const image = ({ width, height }: ImageRequest, frames = 1): PreparedImage => ({
    width,
    height,
    sourceWidth: width,
    sourceHeight: height,
    frames: Array.from({ length: frames }, (_, index) => ({
      rgba: new Uint8Array(width * height * 4)
        .fill(100 + index)
        .map((value, at) => (at % 4 === 3 ? 255 : value)),
      milliseconds: frames > 1 ? 200 : 0,
    })),
  });

  beforeEach(() => {
    requests = [];
    output = "";
    full = false;
    changes = 0;
    answer = async (request) => image(request, request.animate ? 3 : 1);
  });

  const pictures = (protocol: Protocol): Pictures =>
    new Pictures({
      engine: {
        prepareImage: (request) => {
          requests.push(request);
          return answer(request);
        },
      },
      protocol,
      tmux: false,
      cell: { width: 4, height: 8 },
      changed: () => changes++,
      random: () => 0,
    });

  const PICTURE: Picture = {
    url: "https://cdn.discordapp.com/a.png",
    cols: 3,
    rows: 2,
    animated: false,
    fit: "contain",
  };

  /** Paint a frame with the picture at (x, y), and return the screen. */
  function paint(
    shown: Pictures,
    options: { x?: number; y?: number; picture?: Picture; playing?: number } = {},
  ): PlainSurface {
    const { x = 1, y = 1, picture = PICTURE, playing } = options;
    const surface = new PlainSurface(8, 4);
    const canvas = new Canvas(surface, THEMES["tcord-dark"], GLYPHS.unicode, 8, 4);
    shown.begin();
    for (let row = 0; row < picture.rows; row++) {
      shown.draw(canvas, picture, row, x, y + row, playing ?? null);
    }
    shown.end(write);
    return surface;
  }

  async function until(holds: () => boolean): Promise<void> {
    const deadline = performance.now() + 3000;
    while (!holds()) {
      if (performance.now() > deadline) throw new Error("timed out");
      await Bun.sleep(1);
    }
  }

  const cell = (row: number, column: number): string =>
    String.fromCodePoint(0x10eeee, DIACRITICS[row]!, DIACRITICS[column]!);

  test("a picture is fetched when it is painted, sent once and shown by its id", async () => {
    const shown = pictures("kitty");
    expect(paint(shown).at(1, 1)?.bg).toBe(THEMES["tcord-dark"].surface);
    expect(requests).toEqual([
      { url: PICTURE.url, width: 12, height: 16, fit: "contain", animate: false },
    ]);
    await until(() => changes === 1);
    const surface = paint(shown);
    expect(surface.at(1, 1)).toMatchObject({ text: cell(0, 0), fg: "#000001" });
    expect(surface.at(3, 2)).toMatchObject({ text: cell(1, 2), fg: "#000001" });
    expect(output).toContain("a=T,U=1,f=32,o=z,t=d,s=12,v=16,i=1,c=3,r=2,");
    const sent = output.length;
    paint(shown);
    expect(output).toHaveLength(sent);
    expect(requests).toHaveLength(1);
  });

  test("at the edges it is cut, not hidden", async () => {
    const shown = pictures("kitty");
    paint(shown);
    await until(() => changes === 1);
    const above = paint(shown, { x: -1, y: -1 });
    expect(above.at(0, 0)?.text).toBe(cell(1, 1));
    expect(above.at(2, 0)?.text).toBe(" ");
    const below = paint(shown, { x: 6, y: 3 });
    expect([below.at(6, 3)?.text, below.at(7, 3)?.text]).toEqual([cell(0, 0), cell(0, 1)]);
  });

  test("half blocks show two pixels in each cell", async () => {
    const shown = pictures("halfblock");
    answer = async (request) => {
      const prepared = image(request);
      prepared.frames[0]?.rgba.set([255, 0, 0, 255], 0);
      // The pixel below it can be seen through.
      prepared.frames[0]?.rgba.set([255, 255, 255, 0], request.width * 4);
      return prepared;
    };
    paint(shown);
    expect(requests[0]).toMatchObject({ width: 3, height: 4 });
    await until(() => changes === 1);
    const { background } = THEMES["tcord-dark"];
    expect(paint(shown).at(1, 1)).toMatchObject({ text: "▀", fg: "#ff0000", bg: background });
    expect(output).toBe("");
  });

  test("a picture smaller than its cells is put in the middle", async () => {
    const shown = pictures("halfblock");
    answer = async () => image({ url: "", width: 1, height: 4 });
    paint(shown);
    await until(() => changes === 1);
    const surface = paint(shown);
    const { background } = THEMES["tcord-dark"];
    expect([1, 2, 3].map((x) => surface.at(x, 1)?.fg)).toEqual([background, "#646464", background]);
  });

  test("an animation plays only where it is asked for, and says when to draw again", async () => {
    const shown = pictures("kitty");
    const picture = { ...PICTURE, animated: true };
    paint(shown, { picture });
    await until(() => changes === 1);
    paint(shown, { picture });
    expect(shown.nextFrame).toBeNull();
    // The still picture stays until all frames are there.
    expect(paint(shown, { picture, playing: 0 }).at(1, 1)?.fg).toBe("#000001");
    await until(() => changes === 2);
    const colors = [0, 250, 450, 650].map(
      (playing) => paint(shown, { picture, playing }).at(1, 1)?.fg,
    );
    expect(colors).toEqual(["#000002", "#000003", "#000004", "#000002"]);
    paint(shown, { picture, playing: 50 });
    expect(shown.nextFrame).toBe(150);
    paint(shown, { picture, playing: 190 });
    expect(shown.nextFrame).toBe(125);
  });

  test("an animation that cannot be had leaves the still picture", async () => {
    const shown = pictures("kitty");
    const picture = { ...PICTURE, animated: true };
    answer = async (request) => {
      if (request.animate) throw failure("invalidInput");
      return image(request);
    };
    paint(shown, { picture, playing: 0 });
    await until(() => changes === 2);
    expect(paint(shown, { picture, playing: 0 }).at(1, 1)?.fg).toBe("#000001");
    expect(shown.broken(picture.url)).toBe(false);
  });

  const failure = (code: EngineError["code"]): EngineError =>
    new EngineError({ code, message: code, retryAfter: null, status: null, discordCode: null });

  test("a broken picture is reported once; one out of reach gets another chance", async () => {
    const shown = pictures("kitty");
    answer = () => Promise.reject(failure("network"));
    paint(shown);
    await until(() => changes === 1);
    expect([shown.broken(PICTURE.url), shown.revision]).toEqual([true, 1]);
    paint(shown);
    expect(requests).toHaveLength(1);
    shown.retry();
    expect([shown.broken(PICTURE.url), shown.revision]).toEqual([false, 2]);

    answer = () => Promise.reject(failure("notFound"));
    paint(shown);
    await until(() => changes === 2);
    shown.retry();
    expect(shown.broken(PICTURE.url)).toBe(true);
  });

  test("after logging out nothing is left, and late answers are dropped", async () => {
    const shown = pictures("kitty");
    paint(shown);
    await until(() => changes === 1);
    paint(shown);
    const late = Promise.withResolvers<PreparedImage>();
    answer = () => late.promise;
    const other = { ...PICTURE, url: "https://cdn.discordapp.com/b.png" };
    paint(shown, { picture: other });
    shown.clear(write);
    expect(output).toContain("a=d,d=I,i=1,q=2");
    late.resolve(image({ url: "", width: 12, height: 16 }));
    await Bun.sleep(10);
    paint(shown, { picture: other });
    expect(requests.filter(({ url }) => url === other.url)).toHaveLength(2);
  });

  test("a few are fetched at a time, the last painted first", async () => {
    const shown = pictures("kitty");
    const answers: (() => void)[] = [];
    answer = (request) => {
      const { promise, resolve } = Promise.withResolvers<PreparedImage>();
      answers.push(() => resolve(image(request)));
      return promise;
    };
    for (let index = 0; index < 20; index++) {
      paint(shown, { picture: { ...PICTURE, url: `https://cdn.discordapp.com/${index}.png` } });
    }
    expect(requests).toHaveLength(6);
    answers[0]?.();
    await until(() => requests.length === 7);
    expect(requests.at(-1)?.url).toEndWith("/19.png");
  });

  test("when the output is full, the rest is sent with the next frame", async () => {
    const shown = pictures("kitty");
    paint(shown);
    await until(() => changes === 1);
    full = true;
    paint(shown);
    expect(output).toBe("");
    full = false;
    expect(shown.end(write)).toBe(true);
    expect(output).toContain("a=T");
  });
});
