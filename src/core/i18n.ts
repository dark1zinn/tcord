/** Visible text. English is written in the code; a catalogue replaces it. */

type Values = Record<string, string | number>;

/** Translations by English text. Texts with a plural have one entry for each of its forms. */
export interface Catalogue {
  /** Such as `pt-BR`. */
  language: string;
  texts: ReadonlyMap<string, readonly string[]>;
  /** Which form a number takes. */
  plural(count: number): number;
}

let current: Catalogue | null = null;

/** For dates and numbers. */
export const language = (): string => current?.language ?? "en";

/** Null is English. */
export function useCatalogue(catalogue: Catalogue | null): void {
  current = catalogue;
}

const fill = (text: string, values: Values): string =>
  text.replace(/\{(\w+)\}/g, (whole, name: string) => String(values[name] ?? whole));

/** The text in the user's language, with each `{name}` replaced. */
export function t(text: string, values: Values = {}): string {
  return fill(current?.texts.get(text)?.[0] || text, values);
}

/** Like `t` for a text with a number, which is also available as `{n}`. */
export function tn(one: string, many: string, count: number, values: Values = {}): string {
  const translated = current?.texts.get(one)?.[current.plural(count)];
  return fill(translated || (count === 1 ? one : many), { n: count, ...values });
}

/** Marks a text for translation where it is defined; `t` translates it where it is shown. */
export const msg = (text: string): string => text;
