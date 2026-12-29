/** gettext catalogues: the subset that Tcord's own files in `locale/` use. */

export interface Entry {
  id: string;
  /** For texts that depend on a count. */
  plural: string | null;
  /** One text, or one for each plural form. Empty where the translation is missing. */
  texts: string[];
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", '"': '"', "\\": "\\" };

const unquote = (quoted: string): string =>
  quoted.slice(1, -1).replace(/\\(.)/g, (_, character: string) => ESCAPES[character] ?? character);

export function parsePo(source: string): Entry[] {
  const entries: Entry[] = [];
  let entry: Entry | null = null;
  /** Adds to the string that the last keyword began. */
  let add: (text: string) => void = () => {};
  for (const line of source.split("\n")) {
    const [, keyword = "", index = "0", quoted] =
      /^(msgid_plural|msgid|msgstr)?(?:\[(\d)\])?\s*(".*")$/.exec(line.trim()) ?? [];
    if (quoted === undefined) continue;
    if (keyword === "msgid") {
      const started: Entry = { id: "", plural: null, texts: [] };
      entries.push(started);
      entry = started;
      add = (text) => (started.id += text);
    } else if (entry && keyword === "msgid_plural") {
      const current = entry;
      add = (text) => (current.plural = (current.plural ?? "") + text);
    } else if (entry && keyword === "msgstr") {
      const { texts } = entry;
      const at = Number(index);
      texts[at] = "";
      add = (text) => (texts[at] += text);
    }
    add(unquote(quoted));
  }
  return entries;
}
