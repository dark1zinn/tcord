/** Which panes are on screen, and where. The pane with the keyboard is always one of them. */
import type { Settings } from "../core/config/settings.ts";
import type { Rect } from "./canvas.ts";

export type Pane = "servers" | "channels" | "messages" | "composer" | "panel";

export interface Layout {
  servers: Rect | null;
  channels: Rect | null;
  /** The open channel: title, messages, text box. */
  main: Rect | null;
  /** Beside the messages: pins, members or a thread. */
  panel: Rect | null;
  /** Columns with a line between two panes. */
  walls: number[];
  /** Few rows: leave out what is only nice to have. */
  isLow: boolean;
}

const WIDE = 120;
const STANDARD = 80;
const SERVERS_WIDTH = 17;
const PANEL_WIDTH = { share: 0.3, min: 34, max: 49 };
/** With less, a panel covers the messages. */
const MIN_MESSAGES = 40;
const LOW = 24;

export function layoutFor(
  area: Rect,
  focus: Pane,
  settings: Settings["layout"],
  /** The messages take the whole width. */
  zoomed: boolean,
  hasPanel: boolean,
): Layout {
  const { x, y, w, h } = area;
  const layout: Layout = {
    servers: null,
    channels: null,
    main: null,
    panel: null,
    walls: [],
    isLow: h < LOW - 1, // without the line of hints
  };
  if (w < STANDARD) {
    layout[focus === "messages" || focus === "composer" ? "main" : focus] = area;
    return layout;
  }
  let left = x;
  const add = (pane: "servers" | "channels", width: number): void => {
    layout[pane] = { x: left, y, w: width, h };
    layout.walls.push(left + width);
    left += width + 1;
  };
  const showServers = focus === "servers" || (!zoomed && settings.show_server_rail && w >= WIDE);
  const showChannels = focus === "channels" || (!zoomed && settings.show_channel_list);
  if (showServers) add("servers", w >= WIDE ? SERVERS_WIDTH : settings.channel_list_width);
  // Below the full width the servers take the place of the channels.
  if (showChannels && (!showServers || w >= WIDE)) add("channels", settings.channel_list_width);
  const main = { x: left, y, w: x + w - left, h };
  layout.main = main;
  if (!hasPanel) return layout;
  const { share, min, max } = PANEL_WIDTH;
  const width = Math.max(min, Math.min(max, Math.round(w * share)));
  if (main.w - width - 1 >= MIN_MESSAGES) {
    main.w -= width + 1;
    layout.panel = { x: main.x + main.w + 1, y, w: width, h };
    layout.walls.push(main.x + main.w);
  } else if (focus === "panel") {
    layout.panel = main;
    layout.main = null;
  }
  return layout;
}
