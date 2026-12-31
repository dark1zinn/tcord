/** Runs the interface from the first question to the terminal until the user leaves. */
import { createCliRenderer } from "@opentui/core";
import { loadSettings } from "../core/config/settings.ts";
import { localeOf, useLanguage } from "../core/languages.ts";
import { fileLog, type Log } from "../core/log.ts";
import { openUrl } from "../core/open.ts";
import type { Paths } from "../core/paths.ts";
import { type EngineOptions, openEngine } from "../engine/client.ts";
import { App } from "./app.ts";
import { chooseProtocol, detectPictures, type Protocol } from "./images/detect.ts";
import { Pictures } from "./images/pictures.ts";
import { Screen } from "./screen.ts";
import { resolveThemeName } from "./theme/detect.ts";

export interface InterfaceOptions {
  paths: Paths;
  engine: EngineOptions;
  /** Write a log. */
  debug: boolean;
}

/** When neither the terminal nor OpenTUI knows it. */
const COMMON_CELL = { width: 10, height: 20 };

export async function runInterface(options: InterfaceOptions): Promise<number> {
  const { stdin, stdout, env } = process;
  if (!stdin.isTTY || !stdout.isTTY) {
    console.error("Tcord needs a terminal.");
    return 1;
  }
  const { paths, debug } = options;
  const { settings, warnings } = await loadSettings(paths.settings);
  useLanguage(settings.general.language, env);
  const log: Log = debug ? fileLog(paths.log) : () => {};
  // First, so that a missing module is reported on an ordinary screen.
  const engine = openEngine({
    // Discord hears of another language after a restart.
    locale: localeOf(settings.general.language, env),
    cacheDir: paths.media,
    messagesFile: paths.messages,
    ...(debug && { logFile: paths.log, logLevel: "debug" }),
    ...options.engine,
  });
  // Before OpenTUI reads the keyboard: late answers would count as keys.
  const terminal = { env, input: stdin, output: stdout };
  const autoTheme = await resolveThemeName("auto", terminal);
  const { appearance } = settings;
  const found = await detectPictures({
    ...terminal,
    allowPassthrough:
      appearance.tmux_passthrough &&
      (appearance.image_protocol === "auto" || appearance.image_protocol === "kitty"),
  });

  const done = Promise.withResolvers<void>();
  const renderer = await createCliRenderer({
    screenMode: "alternate-screen",
    exitOnCtrlC: false,
    useMouse: settings.navigation.mouse,
    onDestroy: done.resolve,
  });
  const redraw = (): void => {
    if (!renderer.isDestroyed) renderer.requestRender();
  };
  const session = renderer.nativeScene.driver;
  const write = (bytes: Uint8Array): boolean => session.open && session.write(bytes);
  const resolution = renderer.resolution;
  const measured = resolution && {
    width: Math.floor(resolution.width / renderer.terminalWidth),
    height: Math.floor(resolution.height / renderer.terminalHeight),
  };
  const protocolFor = (wanted: typeof appearance.image_protocol): Protocol =>
    chooseProtocol(wanted, found, env);
  const pictures = new Pictures({
    engine,
    protocol: protocolFor(appearance.image_protocol),
    tmux: found.tmux,
    cell: found.cell ?? (measured && measured.width > 0 ? measured : COMMON_CELL),
    changed: redraw,
  });
  const app = new App({
    engine,
    paths,
    settings,
    autoTheme,
    env,
    pictures,
    protocolFor,
    write,
    redraw,
    copy: (text) => renderer.copyToClipboardOSC52(text),
    openUrl,
    setTitle: (title) => renderer.setTerminalTitle(title),
    useMouse: (enabled) => (renderer.useMouse = enabled),
    quit: () => renderer.destroy(),
    log,
  });
  // Also when a signal ends Tcord: while the terminal still listens.
  renderer.on("destroy", () => pictures.clear(write));
  new Screen(renderer, app);
  for (const warning of warnings) app.notify(warning, "warning");
  void app.start();
  try {
    await done.promise;
    // Fails when the window is gone; then there is nothing to put back.
    await renderer.closed.catch(() => {});
  } finally {
    found.restore();
    await app.close();
  }
  return 0;
}
