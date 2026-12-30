/** Voting in polls, and using the buttons and menus of apps. */
import { fromNumber, readable } from "../../core/color.ts";
import { t } from "../../core/i18n.ts";
import type { ChatMessage } from "../../engine/generated/ChatMessage.ts";
import type { Component } from "../../engine/generated/Component.ts";
import { controlsOf, controlText, emojiText } from "../../render/component.ts";
import type { Room } from "../../session/room.ts";
import type { Host } from "../layer.ts";
import { Menu } from "../menu.ts";
import { channelLabel } from "../parts.ts";
import { among, type Choice, ChooseView, type Option } from "./choose.ts";

type Select = Extract<Component, { type: "menu" }>;

/** Choose answers, with `marked` under the cursor. */
export function vote(host: Host, message: ChatMessage, marked?: number): void {
  const { poll } = message;
  if (!poll) return;
  const options = poll.answers.map(({ id, text, emoji, voted }) => ({
    id: String(id),
    label: [emoji && emojiText(emoji), text].filter(Boolean).join(" "),
    note: voted ? t("your vote") : "",
    voted,
  }));
  const choice: Choice = {
    title: poll.question,
    find: among(options),
    isOpen: false,
    chosen: options.filter(({ voted }) => voted),
    min: 0,
    max: poll.multiple ? options.length : 1,
    yes: t("vote"),
    done: (ids) => host.session.vote(message, ids.map(Number)),
  };
  host.push(new ChooseView(host, choice, marked === undefined ? undefined : String(marked)));
}

/** Use one of the buttons and menus of a message, or first choose which. */
export function useControls(host: Host, room: Room, message: ChatMessage): void {
  const all = controlsOf(message.components);
  const [only] = all;
  if (only && all.length === 1 && only.type === "menu" && !only.disabled) {
    return useControl(host, room, message, only.customId);
  }
  const items = all.map((control) => ({
    text: controlText(control),
    note: control.type === "menu" ? t("menu") : "",
    blocked: control.disabled ? t("The app turned it off.") : null,
    run: () => useControl(host, room, message, control.customId),
  }));
  host.push(new Menu(host, t("Buttons and menus"), items));
}

export function useControl(host: Host, room: Room, message: ChatMessage, customId: string): void {
  const control = controlsOf(message.components).find((other) => other.customId === customId);
  // A forwarded message shows them, but its app only knows the original.
  if (!control) return host.notify(t("It only works in the original message."), "info");
  if (control.disabled) return host.notify(t("The app turned it off."), "info");
  if (control.type === "button") return host.session.interact(message, customId, []);
  const chosen = control.options.filter((option) => option.chosen).map(optionOf);
  const choice: Choice = {
    title: controlText(control),
    find: finder(host, room, control),
    isOpen: control.kind !== "options" && control.kind !== "channels",
    chosen,
    min: control.min,
    max: control.max,
    yes: t("send"),
    done: (values) => host.session.interact(message, customId, values),
  };
  host.push(new ChooseView(host, choice));
}

const optionOf = ({ value, label, description, emoji }: Select["options"][number]): Option => ({
  id: value,
  label: [emoji && emojiText(emoji), label].filter(Boolean).join(" "),
  note: description ?? "",
});

/** Where the choices of a menu come from. */
function finder(host: Host, room: Room, { kind, options }: Select): Choice["find"] {
  const { theme, session } = host;
  switch (kind) {
    case "options":
      return among(options.map(optionOf));
    case "channels": {
      const channels = session.view.channels(room.channel?.guildId ?? null);
      return among(
        channels
          .filter((item) => item.kind !== "category" && item.accessible)
          .map((item) => ({ id: item.id, label: channelLabel(item), note: "" })),
      );
    }
    default: {
      const kinds = { users: ["user"], roles: ["role"], mentionables: ["user", "role"] }[kind];
      return (query) =>
        room.completer
          .mentionables(query)
          .filter((one) => kinds.includes(one.kind))
          .map((one) => ({
            id: one.id,
            label: one.name,
            note: one.kind === "role" ? t("role") : (one.username ?? ""),
            ...(one.color !== null && { color: readable(fromNumber(one.color), theme.surface) }),
          }));
    }
  }
}
