---
name: tcord-i18n
description: Adds, changes or removes user-visible text in Tcord and updates the Brazilian Portuguese and Spanish catalogues. Use whenever text shown to the user changes, or when the catalogue check fails.
license: MIT
---

# Change user-visible text

## Mark the text

- Import `t` and `tn` from `src/core/i18n.ts`: `t("Delete {name}?", { name })`, and
  `tn("{n} day", "{n} days", n)` for counts.
- The first argument must be a plain string literal. A template literal cannot be extracted.
- Do not translate log messages, action names, setting keys or error codes.

## Update the catalogues

1. `bun scripts/locale.ts extract`
2. Edit `locale/pt_BR.po` and `locale/es.po`. Fill every new `msgstr`. Keep each `{placeholder}`
   exactly. Match the wording already used in that file.
3. `bun scripts/locale.ts check`

Commit the template and both catalogues together, as `feat(i18n): …` or `fix(i18n): …`.

## Check

- The script reports missing entries and wrong placeholders. It cannot judge meaning.
- Spanish and Portuguese labels can be longer. Look at the screen at 60 and 80 columns.
- Tell the user which translations you wrote, so a speaker can check them.
