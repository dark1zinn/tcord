/** Every action with its keys. Help, the command palette and the hint line read this table. */
import { msg } from "../../core/i18n.ts";
import type { Settings } from "../../core/config/settings.ts";

export type Preset = Settings["navigation"]["preset"];

/** Where the keyboard is. `other` is a view without actions of its own, such as help. */
export type Focus = "servers" | "channels" | "messages" | "composer" | "other";

/**
 * Where an action works. `everywhere` includes typing, for its keys with Ctrl, Alt or F. `panes` is
 * everywhere but the composer.
 */
export type Scope = "everywhere" | "panes" | "channels" | "messages" | "composer";

interface Definition {
  scope: Scope;
  /** English, marked for translation. */
  text: string;
  keys: readonly string[];
  /** Keys that replace `keys` in a preset. */
  vim?: readonly string[];
  helix?: readonly string[];
}

const definitions = {
  "app.switcher": {
    scope: "everywhere",
    text: msg("Go to a channel, person or server"),
    keys: ["ctrl+k"],
  },
  "app.palette": {
    scope: "everywhere",
    text: msg("All commands"),
    keys: ["ctrl+p"],
    vim: ["ctrl+p", ":"],
    helix: ["ctrl+p", ":"],
  },
  "app.inbox": {
    scope: "everywhere",
    text: msg("Inbox: mentions, unread channels and threads"),
    keys: ["alt+i", "f4"],
  },
  "app.help": { scope: "everywhere", text: msg("Keyboard shortcuts"), keys: ["f1", "?"] },
  "app.settings": { scope: "everywhere", text: msg("Settings"), keys: ["f2"] },
  "app.search": { scope: "everywhere", text: msg("Search messages"), keys: ["ctrl+f"] },
  "app.quit": { scope: "everywhere", text: msg("Quit"), keys: ["ctrl+q"] },
  "app.logout": { scope: "everywhere", text: msg("Log out"), keys: [] },
  "app.leader": { scope: "panes", text: msg("Show the next keys"), keys: ["space"] },
  "channel.next_unread": {
    scope: "everywhere",
    text: msg("Next unread, mentions first"),
    keys: ["alt+a", "f3", "n"],
  },
  "channel.prev_unread": {
    scope: "everywhere",
    text: msg("Previous unread"),
    keys: ["shift+f3", "N"],
  },
  "channel.next": { scope: "everywhere", text: msg("Next channel"), keys: ["alt+down", "J"] },
  "channel.prev": { scope: "everywhere", text: msg("Previous channel"), keys: ["alt+up", "K"] },
  "history.back": { scope: "everywhere", text: msg("Back"), keys: ["alt+left", "H"] },
  "history.forward": { scope: "everywhere", text: msg("Forward"), keys: ["alt+right", "L"] },
  "guild.next": {
    scope: "everywhere",
    text: msg("Next server"),
    keys: ["ctrl+alt+down"],
    vim: ["ctrl+alt+down", "g t"],
    helix: ["ctrl+alt+down", "g n"],
  },
  "guild.prev": {
    scope: "everywhere",
    text: msg("Previous server"),
    keys: ["ctrl+alt+up"],
    vim: ["ctrl+alt+up", "g T"],
    helix: ["ctrl+alt+up", "g p"],
  },
  "guild.direct": { scope: "everywhere", text: msg("Direct Messages"), keys: [] },
  "focus.next": { scope: "everywhere", text: msg("Next pane"), keys: ["f6", "tab"] },
  "focus.prev": {
    scope: "everywhere",
    text: msg("Previous pane"),
    keys: ["shift+f6", "shift+tab"],
  },
  "focus.servers": { scope: "everywhere", text: msg("Servers"), keys: ["alt+s", "alt+1"] },
  "focus.channels": { scope: "everywhere", text: msg("Channels"), keys: ["alt+c", "f7", "alt+2"] },
  "focus.messages": { scope: "everywhere", text: msg("Messages"), keys: ["alt+3"] },
  "focus.composer": {
    scope: "everywhere",
    text: msg("Write a message"),
    keys: ["i", "alt+4"],
    vim: ["i", "a", "alt+4"],
    helix: ["i", "a", "alt+4"],
  },
  "channel.members": { scope: "everywhere", text: msg("Members"), keys: ["alt+m", "f8"] },
  "channel.thread": {
    scope: "everywhere",
    text: msg("Thread beside the messages"),
    keys: ["alt+t"],
  },
  "attach.file": { scope: "everywhere", text: msg("Attach a file"), keys: ["ctrl+o"] },
  "attach.paste": {
    scope: "everywhere",
    text: msg("Paste a picture or files from the clipboard"),
    keys: ["ctrl+v"],
  },
  "attach.list": { scope: "everywhere", text: msg("Files of the message"), keys: ["alt+o"] },
  "layout.zoom": { scope: "everywhere", text: msg("Messages in full width"), keys: ["alt+z"] },

  "cursor.down": { scope: "panes", text: msg("Move down"), keys: ["j", "down"] },
  "cursor.up": { scope: "panes", text: msg("Move up"), keys: ["k", "up"] },
  "cursor.left": {
    scope: "panes",
    text: msg("Pane to the left, or collapse"),
    keys: ["h", "left"],
  },
  "cursor.right": { scope: "panes", text: msg("Pane to the right, or open"), keys: ["l", "right"] },
  "cursor.top": { scope: "panes", text: msg("Go to the top"), keys: ["g g", "home"] },
  "cursor.bottom": {
    scope: "panes",
    text: msg("Go to the bottom"),
    keys: ["G", "end"],
    helix: ["G", "g e", "end"],
  },
  "half.down": { scope: "panes", text: msg("Half a page down"), keys: ["ctrl+d"] },
  "half.up": { scope: "panes", text: msg("Half a page up"), keys: ["ctrl+u"] },
  "page.down": { scope: "panes", text: msg("Page down"), keys: ["pagedown"] },
  "page.up": { scope: "panes", text: msg("Page up"), keys: ["pageup"] },
  "item.open": { scope: "panes", text: msg("Open"), keys: ["enter"] },
  "item.back": { scope: "panes", text: msg("Back one step"), keys: ["escape"] },

  "channel.mute": {
    scope: "panes",
    text: msg("Mute the marked channel or server"),
    keys: ["z"],
  },
  "channel.mark_read": { scope: "panes", text: msg("Mark as read"), keys: ["m"] },
  "guild.mark_read": { scope: "panes", text: msg("Mark the server as read"), keys: ["M"] },
  "channel.pins": { scope: "panes", text: msg("Pinned messages"), keys: ["p"] },
  "channels.filter": { scope: "channels", text: msg("Filter the channels"), keys: ["/"] },

  "message.search": { scope: "messages", text: msg("Search messages"), keys: ["/"] },
  "message.reply": { scope: "messages", text: msg("Reply"), keys: ["r"] },
  "message.react": { scope: "messages", text: msg("Add a reaction"), keys: ["+"] },
  "message.thread": { scope: "messages", text: msg("Open the thread"), keys: ["t"] },
  "message.edit": { scope: "messages", text: msg("Edit your message"), keys: ["e"], helix: ["c"] },
  "message.delete": {
    scope: "messages",
    text: msg("Delete your message"),
    keys: ["d", "delete"],
    vim: ["d d", "delete"],
  },
  "message.copy": { scope: "messages", text: msg("Copy the text"), keys: ["y"] },
  "message.copy_link": {
    scope: "messages",
    text: msg("Copy the link to the message"),
    keys: ["Y"],
  },
  "message.open": { scope: "messages", text: msg("Open a link or file"), keys: ["o"] },
  "message.goto_reply": { scope: "messages", text: msg("Go to the replied message"), keys: ["s"] },
  "message.profile": { scope: "messages", text: msg("Profile of the author"), keys: ["v"] },
  "message.use": {
    scope: "messages",
    text: msg("Vote, or use the buttons of an app"),
    keys: ["x"],
  },
  "message.retry": { scope: "messages", text: msg("Try again"), keys: ["R"] },
  "message.pin": { scope: "messages", text: msg("Pin the message, or unpin it"), keys: ["P"] },
  "message.mark_unread": {
    scope: "messages",
    text: msg("Mark as unread from here"),
    keys: ["u"],
  },

  "composer.send": { scope: "composer", text: msg("Send"), keys: ["enter"] },
  "composer.newline": {
    scope: "composer",
    text: msg("New line"),
    keys: ["ctrl+j", "shift+enter", "alt+enter"],
  },
  "composer.cancel": {
    scope: "composer",
    text: msg("Cancel, or leave the text box"),
    keys: ["escape"],
  },
  "composer.edit_last": {
    scope: "composer",
    text: msg("Edit your last message, when the box is empty"),
    keys: ["up"],
  },
} as const satisfies Record<string, Definition>;

export type ActionId = keyof typeof definitions;

export const ACTIONS: Readonly<Record<ActionId, Definition>> = definitions;
export const ACTION_IDS = Object.keys(definitions) as ActionId[];

export const isAction = (id: string): id is ActionId => Object.hasOwn(definitions, id);
