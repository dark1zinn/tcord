/** The layouts, buttons and menus of apps. */
import { fromNumber, readable } from "../core/color.ts";
import { t } from "../core/i18n.ts";
import type { Component } from "../engine/generated/Component.ts";
import type { Emoji } from "../engine/generated/Emoji.ts";
import { fileRows, isSpoiler, PICTURE_BOX } from "./files.ts";
import { REVEAL, type Row, type Span } from "./line.ts";
import { indented, type Page, textRow } from "./page.ts";

/** Pictures share the space with others, or stand beside a text. */
const GALLERY_BOX = { cols: 30, rows: 10 };
const THUMBNAIL_BOX = { cols: 12, rows: 4 };
const LONGEST_RULE = 40;

export const emojiText = ({ id, name }: Emoji): string =>
  id === null ? name : `:${name || t("deleted emoji")}:`;

/** A button that tells its app, or a menu. */
export type Control =
  | (Extract<Component, { type: "button" }> & { customId: string })
  | Extract<Component, { type: "menu" }>;

const isControl = (component: Component): component is Control =>
  component.type === "menu" || (component.type === "button" && component.customId !== null);

/** Those of a message in order, also in boxes. */
export const controlsOf = (components: readonly Component[]): Control[] =>
  flat(components).filter(isControl);

/** What a button or menu says. */
export function controlText(component: Extract<Component, { type: "button" | "menu" }>): string {
  if (component.type === "menu") return component.placeholder ?? t("Choose…");
  const { label, emoji } = component;
  return [emoji && emojiText(emoji), label].filter(Boolean).join(" ") || t("button");
}

/** A button or a menu in one piece. */
function control(component: Component, page: Page): Span[] | null {
  if (component.type !== "menu" && component.type !== "button") return null;
  const mark = component.type === "menu" ? ` ${page.options.glyphs.expanded}` : "";
  const text = `[ ${controlText(component)}${mark} ]`;
  if (component.type === "button" && component.url) {
    return [{ text, fg: "link", link: component.url }];
  }
  if (component.disabled || !isControl(component)) return [{ text, fg: "border" }];
  const target = { kind: "control", customId: component.customId } as const;
  return [{ text, fg: "accent", target }];
}

function rowsOf(component: Component, page: Page): Row[] {
  const { glyphs, reveal, background } = page.options;
  const warn = (text: string): Row[] => [
    textRow({ text: `${glyphs.warning} ${text}`, fg: "muted" }),
  ];
  switch (component.type) {
    case "text":
      return page.text(component.content);
    case "button":
    case "menu":
    case "row": {
      const all = component.type === "row" ? component.components : [component];
      return page.flow(all.map((one) => control(one, page)).filter((piece) => piece !== null));
    }
    case "section": {
      const { components, accessory } = component;
      const beside =
        accessory?.type === "gallery"
          ? accessory.items.flatMap((item) => fileRows(item, page, THUMBNAIL_BOX))
          : accessory
            ? rowsOf(accessory, page)
            : [];
      return [...componentRows(components, page), ...beside];
    }
    case "gallery": {
      const { items } = component;
      const box = items.length > 1 ? GALLERY_BOX : PICTURE_BOX;
      return items.flatMap((item) => fileRows(item, page, box));
    }
    case "file":
      return fileRows(component.file, page);
    case "separator": {
      const length = Math.min(LONGEST_RULE, page.width);
      const text = component.divider ? glyphs.line.repeat(length) : "";
      return [textRow({ text, fg: "border" })];
    }
    case "container": {
      const { components, color, spoiler } = component;
      const bar: Span = {
        text: `${glyphs.wall} `,
        fg: color ? readable(fromNumber(color), background) : "border",
      };
      const rows =
        spoiler && !reveal
          ? [
              textRow({
                text: `${glyphs.hidden} ${t("[spoiler]")}`,
                fg: "muted",
                target: REVEAL,
              }),
            ]
          : componentRows(components, page.narrower(2));
      return indented(rows, bar);
    }
    case "unknown":
      return warn(t("[a part Tcord does not know yet: {kind}]", { kind: component.kind }));
  }
}

export const componentRows = (components: readonly Component[], page: Page): Row[] =>
  components.flatMap((component) => rowsOf(component, page));

/** Every component, with those inside of others. */
export const flat = (components: readonly Component[]): Component[] =>
  components.flatMap((component) => {
    switch (component.type) {
      case "row":
      case "container":
        return [component, ...flat(component.components)];
      case "section":
        return [
          component,
          ...flat(component.components),
          ...(component.accessory ? flat([component.accessory]) : []),
        ];
      default:
        return [component];
    }
  });

export const isHidden = (component: Component): boolean =>
  (component.type === "container" && component.spoiler) ||
  (component.type === "file" && isSpoiler(component.file)) ||
  (component.type === "gallery" && component.items.some(isSpoiler));

/** All texts in order. With `hide`, a hidden box only says that it is one. */
export const textsIn = (components: readonly Component[], hide: boolean): string[] =>
  components.flatMap((component) => {
    if (component.type === "container") {
      return hide && component.spoiler ? [t("[spoiler]")] : textsIn(component.components, hide);
    }
    return component.type === "section" ? textsIn(component.components, hide) : [textOf(component)];
  });

/** Its own text, for finding links and spoilers. */
export const textOf = (component: Component): string =>
  component.type === "text" ? component.content : "";

/** Where it leads. */
export function linksIn(component: Component): string[] {
  switch (component.type) {
    case "button":
      return component.url ? [component.url] : [];
    case "file":
      return [component.file.url];
    case "gallery":
      return component.items.map(({ url }) => url);
    default:
      return [];
  }
}
