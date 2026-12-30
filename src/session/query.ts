/** What is typed into the search: words, and filters such as `from:ana` or `has:link`. */

export const FILTERS = [
  "from",
  "in",
  "mentions",
  "has",
  "before",
  "after",
  "on",
  "pinned",
] as const;
export type Filter = (typeof FILTERS)[number];

/** What `has:` takes, as Discord calls it. */
export const HAS = {
  link: "link",
  file: "file",
  image: "image",
  video: "video",
  sound: "sound",
  sticker: "sticker",
  embed: "embed",
  poll: "poll",
  forward: "snapshot",
} as const;

export interface Term {
  filter: Filter;
  value: string;
}

export interface Query {
  /** What is left without the filters. */
  words: string;
  terms: Term[];
}

const TERM = new RegExp(`(?:^|(?<=\\s))(${FILTERS.join("|")}):(?:"([^"]*)"?|(\\S*))`, "gi");

export function parseQuery(text: string): Query {
  const terms: Term[] = [];
  const words = text.replace(TERM, (_, filter: string, quoted?: string, plain?: string) => {
    const value = (quoted ?? plain ?? "").trim();
    if (value) terms.push({ filter: filter.toLowerCase() as Filter, value });
    return "";
  });
  return { words: words.replace(/\s+/g, " ").trim(), terms };
}

/** The filter the cursor is in: where its value starts, and what is typed of it. */
export function filterAt(
  text: string,
  cursor: number,
): { filter: Filter; start: number; typed: string } | null {
  const match = /(?:^|\s)(\w+):("?)([^"\s]*|(?<=")[^"]*)$/.exec(text.slice(0, cursor));
  const filter = match?.[1]?.toLowerCase() as Filter | undefined;
  if (!match || !filter || !FILTERS.includes(filter)) return null;
  const typed = match[3] ?? "";
  return { filter, start: cursor - typed.length - (match[2] ?? "").length, typed };
}

/** The first moment of a day such as `2026-12-24` here, or null when it is none. */
export function dayOf(text: string, now: number): Date | null {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  if (text === "today") return today;
  if (text === "yesterday") return new Date(today.setDate(today.getDate() - 1));
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number) as [number, number, number];
  const date = new Date(year, month - 1, day);
  // The 31st of February becomes some day in March.
  return date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

const DISCORD_EPOCH = 1_420_070_400_000;

/** The smallest id a message of that moment can have. */
export const idAt = (time: number): string =>
  String(BigInt(Math.max(0, time - DISCORD_EPOCH)) << 22n);
