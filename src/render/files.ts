/** Attachments: pictures, voice messages, and files by name. */
import { t } from "../core/i18n.ts";
import { truncate, width } from "../core/text.ts";
import type { Attachment } from "../engine/generated/Attachment.ts";
import * as cdn from "./cdn.ts";
import { REVEAL, type Row, type Span, wrap } from "./line.ts";
import { indented, type Page, pictureRows, textRow } from "./page.ts";

/** The most a picture in the text takes. */
export const PICTURE_BOX = { cols: 60, rows: 20 };

export function humanSize(bytes: number): string {
  let value = bytes;
  for (const unit of ["B", "KB", "MB"]) {
    if (value < 1024) return `${unit === "B" ? value : value.toFixed(1)} ${unit}`;
    value /= 1024;
  }
  return `${value.toFixed(1)} GB`;
}

/** Such as `1:05` or `2:01:05`. */
export function duration(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const pad = (value: number): string => String(value).padStart(2, "0");
  const minutes = Math.floor(whole / 60);
  const end = pad(whole % 60);
  if (minutes < 60) return `${minutes}:${end}`;
  return `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${end}`;
}

/** Older clients mark spoilers in the name of the file. */
export const isSpoiler = ({ spoiler, filename }: Attachment): boolean =>
  spoiler || filename.startsWith("SPOILER_");

export function fileRows(item: Attachment, page: Page, box = PICTURE_BOX): Row[] {
  const { glyphs, cell, reveal } = page.options;
  // Discord does not say the size of a picture in a layout.
  const size = item.size > 0 ? ` (${humanSize(item.size)})` : "";
  if (isSpoiler(item) && !reveal) {
    const name = truncate(item.filename, Math.max(1, page.width - 12 - width(size)));
    const text = `${glyphs.hidden} ${t("[spoiler: {name}]", { name })}${size}`;
    return [textRow({ text: truncate(text, page.width), fg: "muted", target: REVEAL })];
  }
  if (item.seconds !== null) {
    const text = `${glyphs.voice} ${t("Voice message")} ${glyphs.separator} ${duration(item.seconds)}`;
    const link = item.url ? { link: item.url } : {};
    return [textRow({ text: truncate(text, page.width), fg: "link", ...link })];
  }
  // Without a type, only something with a size in pixels can be a picture.
  const isPicture = /^image\/(png|jpeg|gif|webp)$/.test(
    item.contentType ?? (item.width ? "image/png" : ""),
  );
  if (isPicture && item.width && item.height) {
    const cells = page.fit(item.width, item.height, box);
    const remote = cdn.attachment(item, cells.cols * cell.width, cells.rows * cell.height);
    if (page.canDraw(remote.url)) {
      const link = item.url ? { link: item.url } : {};
      return pictureRows({ ...remote, ...cells, fit: "contain", ...link });
    }
  }
  const name: Span = {
    text: truncate(item.filename || t("file"), Math.max(1, page.width - 2 - width(size))),
    fg: "link",
    underline: true,
    ...(item.url && { link: item.url }),
  };
  const icon = `${isPicture ? glyphs.image : glyphs.file} `;
  const rows = [textRow({ text: icon, fg: "muted" }, name, { text: size, fg: "muted" })];
  if (!item.description) return rows;
  const about = wrap([{ text: item.description, fg: "muted" }], page.width - 2);
  return [
    ...rows,
    ...indented(
      about.map((spans) => ({ spans })),
      { text: "  " },
    ),
  ];
}
