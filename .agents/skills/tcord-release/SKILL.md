---
name: tcord-release
description: Prepares a Tcord release by checking the tree, setting the version, writing the changelog and drafting the tag. Use only when the user explicitly asks to cut, prepare or dry-run a release.
license: MIT
---

# Prepare a release

Stop before every step that publishes. The user pushes the tag, not you.

## 1. Before you start

- On `main`, clean tree, latest CI green, `bun run ci` passes here.
- `cargo deny check advisories` and `bun audit` report nothing, or the user has accepted each
  finding by its ID.
- The pinned client identity is current.

## 2. Version

One version for the whole app: `package.json` and `[workspace.package]` in `Cargo.toml`. Check that
only workspace versions moved in both lock files. Before 1.0, a breaking change to settings, key
names or commands raises the minor version.

## 3. Changelog

Summarise `git log <last-tag>..HEAD` for users, as Added, Changed, Fixed and Security. Leave out
`chore`, `ci`, `test` and `refactor`. Move finished items in `ROADMAP.md`.

## 4. Check the file people will download

- Build with upstream Bun, not a Nix build of it: the executable copies its loader path.
- `--version` shows the new version, and `ldd` shows no `libdbus`.
- Run it with an empty `HOME` and no network. The login screen must appear.
- Run the end-to-end tests against the built file.
- The licence notices of Bun, OpenTUI and the Rust crates are in the archive.

## 5. Hand over

Show the user the diff, the changelog text and these commands. Do not run them:

    git commit -am "chore(release): vX.Y.Z"
    git tag -s vX.Y.Z -m "vX.Y.Z"
    git push origin main vX.Y.Z

If a published release is bad, release a new patch version. Do not move or reuse a tag.
