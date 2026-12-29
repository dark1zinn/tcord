import { afterEach, describe, expect, test } from "bun:test";
import { problemsOf, textsOf } from "../../../scripts/locale.ts";
import { t, tn, useCatalogue } from "../../../src/core/i18n.ts";
import { localeOf, systemLanguage, useLanguage } from "../../../src/core/languages.ts";
import { parsePo } from "../../../src/core/po.ts";

afterEach(() => useCatalogue(null));

test("the system's language is used unless another one is chosen", () => {
  expect(systemLanguage({ LANG: "pt_BR.UTF-8" })).toBe("pt_BR");
  expect(systemLanguage({ LANG: "pt_BR.UTF-8", LC_ALL: "es_AR.UTF-8" })).toBe("es");
  expect(systemLanguage({ LANG: "de_DE.UTF-8", LC_ALL: "" })).toBe("en");
  expect(localeOf("auto", { LANG: "es_ES.UTF-8" })).toBe("es-ES");
  useLanguage("auto", { LANG: "es_ES.UTF-8" });
  expect(t("Reply")).toBe("Responder");
  expect(localeOf("en", { LANG: "es_ES.UTF-8" })).toBe("en-US");
  useLanguage("en", { LANG: "es_ES.UTF-8" });
  expect(t("Reply")).toBe("Reply");
});

test("counts take the form of the language", () => {
  const messages = (count: number): string => tn("{n} message", "{n} messages", count);
  expect([0, 1, 2].map(messages)).toEqual(["0 messages", "1 message", "2 messages"]);
  useLanguage("pt_BR", {});
  // Zero is singular in Portuguese.
  expect([0, 1, 2].map(messages)).toEqual(["0 mensagem", "1 mensagem", "2 mensagens"]);
  useLanguage("es", {});
  expect([0, 1, 2].map(messages)).toEqual(["0 mensajes", "1 mensaje", "2 mensajes"]);
});

test("catalogues can break and escape their texts", () => {
  const source = String.raw`# comment
msgid ""
msgstr "Language: es\n"

msgid ""
"a "
"\"b\"\\\n"
msgstr "x"

msgid "one"
msgid_plural "many"
msgstr[0] "uno"
msgstr[1] ""
"muchos"
`;
  expect(parsePo(source).slice(1)).toEqual([
    { id: 'a "b"\\\n', plural: null, texts: ["x"] },
    { id: "one", plural: "many", texts: ["uno", "muchos"] },
  ]);
});

describe("the script for the catalogues", () => {
  test("finds every text in the sources and refuses what it cannot read", () => {
    const problems: string[] = [];
    const source = [
      't("plain"); t("two " + "parts"); tn("{n} day", "{n} days", 2); const x = msg("marked");',
      "t(x); t(`with ${x}`); msg(x);",
    ].join("\n");
    expect(textsOf(source, "a.ts", problems)).toEqual([
      { id: "plain", plural: null },
      { id: "two parts", plural: null },
      { id: "{n} day", plural: "{n} days" },
      { id: "marked", plural: null },
    ]);
    expect(problems).toEqual([
      "a.ts:2: t() needs a plain string",
      "a.ts:2: msg() needs a plain string",
    ]);
  });

  test("finds missing translations and lost placeholders", () => {
    const check = (id: string, plural: string | null, ...texts: string[]) =>
      problemsOf({ id, plural, texts });
    expect(check("{a} and {b}", null, "{b} y {a}")).toEqual([]);
    expect(check("{a} and {b}", null, "{a} y")).toEqual(["placeholders differ: {a} y"]);
    expect(check("a", null, "")).toEqual(["not translated"]);
    expect(check("{n} day ago", "{n} days ago", "ayer", "hace {n} días")).toEqual([]);
    expect(check("{n} day ago", "{n} days ago", "ayer", "hace días")).toHaveLength(1);
    expect(check("{n} day ago", "{n} days ago", "ayer")).toEqual(["not translated"]);
  });
});
