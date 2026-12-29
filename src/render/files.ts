/** Attachments: pictures, voice messages, and files by name. */
import { t } from "../core/i18n.ts";
import { truncate, width } from "../core/text.ts";
import type { Attachment } from "../engine/generated/Attachment.ts";
import * as cdn from "./cdn.ts";
import { type Row, type Span, wrap } from "./line.ts";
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

/** Such as `1:05`. */
export function duration(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** Older clients mark spoilers in the name of the file. */
export const isSpoiler = ({ spoiler, filename }: Attachment): boolean =>
  spoiler || filename.startsWith("SPOILER_");

export function fileRows(item: Attachment, page: Page): Row[] {
  const { glyphs, cell, reveal } = page.options;
  const size = ` (${humanSize(item.size)})`;
  if (isSpoiler(item) && !reveal) {
    const name = truncate(item.filename, Math.max(1, page.width - 12 - width(size)));
    const text = `${glyphs.hidden} ${t("[spoiler: {name}]", { name })}${size}`;
    return [textRow({ text: truncate(text, page.width), fg: "muted" })];
  }
  if (item.seconds !== null) {
    const text = `${glyphs.voice} ${t("Voice message")} ${glyphs.separator} ${duration(item.seconds)}`;
    const link = item.url ? { link: item.url } : {};
    return [textRow({ text: truncate(text, page.width), fg: "link", ...link })];
  }
  const isPicture = /^image\/(png|jpeg|gif|webp)$/.test(item.contentType ?? "");
  if (isPicture && item.width && item.height) {
    const cells = page.fit(item.width, item.height, PICTURE_BOX);
    const remote = cdn.attachment(item, cells.cols * cell.width, cells.rows * cell.height);
    if (page.canDraw(remote.url)) return pictureRows({ ...remote, ...cells, fit: "contain" });
  }
  const name: Span = {
    text: truncate(item.filename, Math.max(1, page.width - 2 - width(size))),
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
