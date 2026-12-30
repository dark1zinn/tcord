/**
 * What the user writes shows names; Discord wants ids. A mark says which part of a text stands for
 * something else, such as `@Ana` for `<@123>`.
 */
import type { NameRef } from "../engine/generated/NameRef.ts";

export interface Mark {
  /** Where it starts in the text. */
  at: number;
  text: string;
  /** What is sent instead. */
  value: string;
}

export interface Marked {
  text: string;
  /** In order, without overlaps. */
  marks: readonly Mark[];
}

/**
 * The marks after `before` was edited into `after` in one place, which ends at `cursor`. Those that
 * were touched are ordinary text now.
 */
export function moveMarks({ text: before, marks }: Marked, after: string, cursor: number): Mark[] {
  if (marks.length === 0) return [];
  // What follows the cursor was not touched, unless the whole text is another one.
  const rest = after.slice(cursor);
  if (!before.endsWith(rest)) return [];
  const end = before.length - rest.length;
  let start = 0;
  while (start < Math.min(end, cursor) && before[start] === after[start]) start++;
  const shift = after.length - before.length;
  return marks.flatMap((mark) => {
    if (mark.at + mark.text.length <= start) return [mark];
    return mark.at >= end ? [{ ...mark, at: mark.at + shift }] : [];
  });
}

/** What Discord gets. */
export function encode({ text, marks }: Marked): string {
  let encoded = "";
  let at = 0;
  for (const mark of marks) {
    encoded += text.slice(at, mark.at) + mark.value;
    at = mark.at + mark.text.length;
  }
  return encoded + text.slice(at);
}

const TAG = /<(?:(@!?|@&|#)(\d+)|a?:(\w+):\d+)>/g;

/** The other way: a message as its author would write it. Unknown ids stay as they are. */
export function decode(content: string, names: readonly NameRef[]): Marked {
  const marks: Mark[] = [];
  let text = "";
  let at = 0;
  for (const match of content.matchAll(TAG)) {
    const [value, sign, id, emoji] = match;
    const kind = sign === "#" ? "channel" : sign === "@&" ? "role" : "user";
    const name = names.find((other) => other.kind === kind && other.id === id)?.name;
    const shown = emoji ? `:${emoji}:` : name && `${kind === "channel" ? "#" : "@"}${name}`;
    if (!shown) continue;
    text += content.slice(at, match.index);
    marks.push({ at: text.length, text: shown, value });
    text += shown;
    at = match.index + value.length;
  }
  return { text: text + content.slice(at), marks };
}
