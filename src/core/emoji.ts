/** The emoji that are ordinary text, with their names in Discord and in the user's language. */
import { language } from "./i18n.ts";
import { fold } from "./text.ts";

export interface TextEmoji {
  emoji: string;
  /** What Discord calls it, without the colons. */
  name: string;
  /** In the user's language. */
  label: string;
  /** Everything it can be found by, folded. */
  words: string[];
}

/** The parts used of emojibase's data. */
interface CompactEmoji {
  unicode: string;
  hexcode: string;
  label: string;
  /** Parts of other emoji have none. */
  group?: number;
  order?: number;
  tags?: string[];
}
type Shortcodes = Record<string, string | string[]>;

/** Loaded when they are first needed; together they are larger than the rest of Tcord. */
const LABELS: Record<string, () => Promise<{ default: unknown }>> = {
  en: () => import("emojibase-data/en/compact.json"),
  pt: () => import("emojibase-data/pt/compact.json"),
  es: () => import("emojibase-data/es/compact.json"),
};

const loaded = new Map<string, Promise<readonly TextEmoji[]>>();

async function load(name: string): Promise<readonly TextEmoji[]> {
  const labels = LABELS[name] ?? LABELS.en!;
  const [{ default: all }, { default: codes }] = await Promise.all([
    labels() as Promise<{ default: CompactEmoji[] }>,
    // The set whose names are closest to Discord's.
    import("emojibase-data/en/shortcodes/joypixels.json") as unknown as Promise<{
      default: Shortcodes;
    }>,
  ]);
  return all
    .filter(({ group }) => group !== undefined)
    .toSorted((one, other) => (one.order ?? 0) - (other.order ?? 0))
    .map(({ unicode, hexcode, label, tags = [] }) => {
      const names = [codes[hexcode] ?? label.replace(/\W+/g, "_")].flat();
      return {
        emoji: unicode,
        name: names[0] ?? label,
        label,
        words: [...names, label, ...tags].map(fold),
      };
    });
}

/** All of them, in the usual order: faces first, flags last. */
export function textEmoji(): Promise<readonly TextEmoji[]> {
  const name = language().slice(0, 2);
  let list = loaded.get(name);
  if (!list) loaded.set(name, (list = load(name)));
  return list;
}
