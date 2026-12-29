/**
 * Keeps the catalogues in `locale/` in step with the sources.
 *
 *   bun scripts/locale.ts extract   Collect the texts of src/ and add them to every catalogue.
 *   bun scripts/locale.ts check     Fail when something is missing, unused or malformed.
 */
import ts from "typescript";
import { type Entry, parsePo } from "../src/core/po.ts";

const TEMPLATE = "locale/tcord.pot";
const CATALOGUES = ["locale/pt_BR.po", "locale/es.po"];

interface Found {
  id: string;
  plural: string | null;
}

/** A string literal, or several joined with `+`. */
function literal(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const [left, right] = [literal(node.left), literal(node.right)];
    return left === null || right === null ? null : left + right;
  }
  return null;
}

/** The texts that a source file gives to `t`, `tn` and `msg`. */
export function textsOf(source: string, name: string, problems: string[]): Found[] {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const found: Found[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const [first, second] = node.arguments;
      const call = node.expression.text;
      if (call === "t" || call === "tn" || call === "msg") {
        const id = literal(first);
        const plural = call === "tn" ? literal(second) : null;
        if (id !== null && (call !== "tn" || plural !== null)) found.push({ id, plural });
        else if (call !== "t" || (first && ts.isTemplateExpression(first))) {
          // `t` may get a variable: its text was marked with `msg` where it was written.
          const { line } = file.getLineAndCharacterOfPosition(node.getStart());
          problems.push(`${name}:${line + 1}: ${call}() needs a plain string`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const placeholders = (text: string): string =>
  [...new Set(text.match(/\{\w+\}/g))].toSorted().join(" ");

/** What is wrong with a translation. */
export function problemsOf({ id, plural, texts }: Entry): string[] {
  const wanted = plural === null ? 1 : 2;
  if (texts.length !== wanted || texts.some((text) => !text)) return ["not translated"];
  return texts.flatMap((text, form) => {
    const original = form === 0 ? id : (plural ?? id);
    // "a day ago" may leave out the number.
    const isFine =
      placeholders(text) === placeholders(original) ||
      (plural !== null && form === 0 && placeholders(`${text}{n}`) === placeholders(`${id}{n}`));
    return isFine ? [] : [`placeholders differ: ${text}`];
  });
}

const quote = (text: string): string =>
  `"${text.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;

/** The comments and the entry without an id at the start of a file. */
const headerOf = (source: string): string => source.slice(0, source.indexOf("\n\n") + 1);

function write(header: string, entries: readonly Entry[]): string {
  const blocks = entries.map(({ id, plural, texts }) =>
    [
      `msgid ${quote(id)}`,
      ...(plural === null
        ? [`msgstr ${quote(texts[0] ?? "")}`]
        : [
            `msgid_plural ${quote(plural)}`,
            ...[0, 1].map((form) => `msgstr[${form}] ${quote(texts[form] ?? "")}`),
          ]),
      "",
    ].join("\n"),
  );
  return [header, ...blocks].join("\n");
}

async function collect(problems: string[]): Promise<Found[]> {
  const found = new Map<string, Found>();
  for await (const path of new Bun.Glob("src/**/*.ts").scan()) {
    if (path.includes("/generated/")) continue;
    for (const text of textsOf(await Bun.file(path).text(), path, problems)) {
      const known = found.get(text.id);
      if (known && known.plural !== text.plural) {
        if (known.plural !== null && text.plural !== null) {
          problems.push(`${path}: "${text.id}" has two plurals`);
        } else problems.push(`${path}: "${text.id}" is used with and without a count`);
      }
      found.set(text.id, text);
    }
  }
  return [...found.values()].toSorted((one, other) => (one.id < other.id ? -1 : 1));
}

async function main(command: string | undefined): Promise<number> {
  if (command !== "extract" && command !== "check") {
    console.error("usage: bun scripts/locale.ts extract|check");
    return 2;
  }
  const problems: string[] = [];
  const found = await collect(problems);
  let missing = 0;
  for (const path of [TEMPLATE, ...CATALOGUES]) {
    const source = await Bun.file(path).text();
    const known = new Map(parsePo(source).map((entry) => [entry.id, entry]));
    const entries = found.map(({ id, plural }): Entry => {
      const old = known.get(id);
      const texts = path !== TEMPLATE && old?.plural === plural ? old.texts : [];
      return { id, plural, texts };
    });
    const updated = write(headerOf(source), entries);
    if (command === "extract") await Bun.write(path, updated);
    else if (updated !== source) {
      problems.push(`${path}: out of date, run \`bun scripts/locale.ts extract\``);
    }
    if (path === TEMPLATE) continue;
    for (const entry of entries) {
      for (const problem of problemsOf(entry)) {
        missing++;
        problems.push(`${path}: "${entry.id}": ${problem}`);
      }
    }
  }
  for (const problem of problems) console.error(problem);
  console.log(`${found.length} texts, ${missing} translations to fix`);
  return command === "check" && problems.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv[2]);
