# Tcord agent instructions

Terminal Discord client. Rust (`crates/`) owns Discord, credentials, the chat model and media.
TypeScript on Bun (`src/`) owns the interface and the command line. User docs: `README.md`, `docs/`.

This is the `rewrite` branch. `src/` is being built step by step, so some scripts and files named
here and in the skills do not exist yet. The Python version in `pkgs/` and `tests/` is frozen: do
not change it, and keep it passing (`just check`) until it is removed.

## Commands

| Task | Command |
|---|---|
| Install / rebuild the native module | `bun install` / `bun run native:dev` (`native`: optimised) |
| Run from source | `bun src/bin/tcord.ts` |
| Everything CI checks | `bun run ci` |
| One TypeScript test | `bun test test/unit/render/markdown.test.ts` |
| One Rust test file | `cargo test -p tcord-engine --test gateway` |
| Single file for this machine | `bun run build` |

- After editing any `.rs` file run `bun run native:dev`, or TypeScript tests use the old module.
- After changing a type with `#[derive(TS)]` run `bun run types` and commit `src/engine/generated/`.
- Bun is 1.5.0 or newer. Use `bun check`, `bun lint` and `bun fmt`; do not add ESLint or Prettier.
  The `typescript` package is there for `bun run deps` only and stays at version 6.
- `@opentui/core` is pinned exactly. Read its release notes before changing the version.

## Layers (one direction only)

`src/tui`, `src/cli` -> `src/session`, `src/render` -> `src/engine` -> `crates/tcord-node` ->
`crates/tcord-engine`. `bun run deps` checks the TypeScript part.

- Only `src/tui/` imports OpenTUI. Only `src/engine/native.ts` loads the native module.
- `src/session/` and `src/render/` run in tests with `test/fakes/engine.ts` and no Rust build.
- `tcord-node` has no Discord logic. `tcord-engine` does not know JavaScript exists.
- Only Rust changes chat data. TypeScript calls, then shows the changes that come back.
- Never `await` the engine in a key handler. Start the call and handle its result.

## Rules

- Everything from Discord is untrusted, including names, filenames and URLs. Rust cleans text in
  `chat/clean.rs`; `src/tui/canvas.ts` strips control characters again. Keep both.
- Tokens stay in `SecretString` and never cross to TypeScript. No keyring means no saved login:
  never add a file fallback.
- Tests never contact Discord and never contain real tokens, messages or QR tickets.
- Never automate a live Discord account to test a change.
- MIT only. Do not copy or port code from Endcord, Concord, Discordo or Oxicord.
- Do not hand-edit `client-identity.json`, `src/engine/generated/` or snapshots.
- Kitty images use `src/tui/images/`, not OpenTUI's image component, which shows blocks in tmux.
- Commits: `type(scope): summary`, scope one of `engine`, `bridge`, `tui`, `cli`, `i18n`, `deps`.

Task procedures are in `.agents/skills/`.
