/** The languages of the interface. The catalogues are part of the program. */
import es from "../../locale/es.po" with { type: "text" };
import ptBR from "../../locale/pt_BR.po" with { type: "text" };
import type { Settings } from "./config/settings.ts";
import { type Catalogue, useCatalogue } from "./i18n.ts";
import { parsePo } from "./po.ts";

type Language = Settings["general"]["language"];

const CATALOGUES = {
  pt_BR: { source: ptBR, tag: "pt-BR", plural: (count: number) => Number(count > 1) },
  es: { source: es, tag: "es-ES", plural: (count: number) => Number(count !== 1) },
};

/** What `auto` stands for: the first of the usual variables that is set. */
export function systemLanguage(env: Record<string, string | undefined>): Exclude<Language, "auto"> {
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
  if (/^pt/i.test(locale)) return "pt_BR";
  return /^es/i.test(locale) ? "es" : "en";
}

/** Discord's name for the language. */
export function localeOf(wanted: Language, env: Record<string, string | undefined>): string {
  const language = wanted === "auto" ? systemLanguage(env) : wanted;
  return language === "en" ? "en-US" : CATALOGUES[language].tag;
}

export function useLanguage(wanted: Language, env: Record<string, string | undefined>): void {
  const language = wanted === "auto" ? systemLanguage(env) : wanted;
  if (language === "en") return useCatalogue(null);
  const { source, tag, plural } = CATALOGUES[language];
  const texts = new Map(
    parsePo(source).map((entry): [string, string[]] => [entry.id, entry.texts]),
  );
  const catalogue: Catalogue = { language: tag, texts, plural };
  useCatalogue(catalogue);
}
