/** Embeds: previews of links, and what bots write. */
import { fromNumber, readable } from "../core/color.ts";
import { t } from "../core/i18n.ts";
import { truncate } from "../core/text.ts";
import type { Embed } from "../engine/generated/Embed.ts";
import type { EmbedField } from "../engine/generated/EmbedField.ts";
import type { EmbedMedia } from "../engine/generated/EmbedMedia.ts";
import * as cdn from "./cdn.ts";
import { PICTURE_BOX } from "./files.ts";
import { lineWidth, type Picture, type Row, type Span } from "./line.ts";
import { markdown } from "./markdown.ts";
import { indented, type Page, pictureRows, textRow } from "./page.ts";
import { clockTime, dayLabel } from "./time.ts";

const SMALL_BOX = { cols: 24, rows: 8 };
/** Bots use invisible characters for fields without a name. */
const BLANK = /^[\s\u200b\u200e\u200f\u2060]*$/;

/** Their link is in the text of the message already. */
const isMedia = ({ kind }: Embed): boolean => kind === "gifv" || kind === "image";

export function embedPicture(embed: Embed, page: Page): Picture | null {
  const media =
    embed.kind === "gifv" ? (embed.thumbnail ?? embed.image) : (embed.image ?? embed.thumbnail);
  if (!media) return null;
  const remote = cdn.embedMedia(media);
  if (!page.canDraw(remote.url)) return null;
  const box = isMedia(embed) || embed.image ? PICTURE_BOX : SMALL_BOX;
  const cells = page.fit(media.width ?? 400, media.height ?? 300, box);
  return { ...remote, ...cells, fit: "contain", link: embed.url ?? media.url };
}

/** The last part of an address, for pictures that are not drawn. */
function nameOf({ url }: EmbedMedia): string {
  const name = new URL(url).pathname.split("/").at(-1) ?? "";
  try {
    return decodeURIComponent(name) || t("picture");
  } catch {
    return name;
  }
}

function fieldRows({ name, value, inline }: EmbedField, page: Page): Row[] {
  const title = BLANK.test(name) ? [] : page.inline(name, { bold: true });
  const lines = BLANK.test(value) ? [] : markdown(value, page.markdown);
  const [only] = lines;
  if (inline && title.length > 0 && only && lines.length === 1 && !only.code) {
    const line = [...title, { text: "  " }, ...only.first, ...only.spans];
    if (lineWidth(line) <= page.width) return [textRow(...line)];
  }
  const heading = page.layout(title.length > 0 ? [{ spans: title, first: [], rest: [] }] : []);
  return [...heading, ...page.layout(lines)];
}

export function embedRows(embed: Embed, outer: Page): Row[] {
  const { glyphs, background, clock, now } = outer.options;
  const picture = embedPicture(embed, outer.narrower(2));
  if (isMedia(embed)) return picture ? pictureRows(picture) : [];
  const page = outer.narrower(2);
  const line = (spans: Span[]): Row[] => page.layout([{ spans, first: [], rest: [] }]);
  const rows: Row[] = [];
  if (embed.provider) rows.push(...line([{ text: embed.provider, fg: "muted" }]));
  if (embed.author) {
    const { name, url } = embed.author;
    rows.push(...line([{ text: name, bold: true, ...(url && { link: url }) }]));
  }
  if (embed.title) {
    const link: Omit<Span, "text"> = embed.url
      ? { fg: "link", underline: true, link: embed.url }
      : {};
    rows.push(...line(page.inline(embed.title, { ...link, bold: true })));
  }
  if (embed.description) rows.push(...page.text(embed.description));
  rows.push(...embed.fields.flatMap((field) => fieldRows(field, page)));
  if (picture) rows.push(...pictureRows(picture));
  else if (embed.image) {
    const text = `${glyphs.image} ${truncate(nameOf(embed.image), page.width - 2)}`;
    rows.push(textRow({ text, fg: "link", link: embed.image.url }));
  }
  const when = embed.timestamp
    ? `${dayLabel(embed.timestamp, now)} ${clockTime(embed.timestamp, clock)}`
    : "";
  const footer = [embed.footer, when].filter(Boolean).join(` ${glyphs.separator} `);
  if (footer) rows.push(...line([{ text: footer, fg: "muted" }]));
  // The colour is decoration: it says nothing that the text does not.
  const color = embed.color ? readable(fromNumber(embed.color), background) : "border";
  return indented(rows, { text: `${glyphs.wall} `, fg: color });
}
