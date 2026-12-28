---
name: tcord-security-review
description: Reviews a Tcord change for security problems specific to a terminal Discord client. Use before merging anything that renders Discord content, fetches a URL, handles tokens or login, writes files, runs a process, adds a dependency or edits a GitHub workflow.
license: MIT
---

# Tcord security review

Read the diff, then trace each changed value to where it came from. Report only what you can
support with a file, a line and an input that triggers it. Do not edit code unless asked.

## Who can attack

Any Discord user controls: message text, display names, nicknames, server, role, channel and thread
names, topics, embed fields, filenames, emoji and sticker names, link targets and image bytes. The
Discord server controls the rest of each payload. A dependency or CI action can be compromised.

## Checklist

**Terminal output**
- [ ] No C0 (except newline and tab), DEL, C1 or bidi override character from Discord reaches the
      screen, a hyperlink target, the window title, a notification or the log.
- [ ] Both filters are intact: `chat/clean.rs` in Rust and the one in `src/tui/canvas.ts`.
- [ ] Escape sequences are built only in `src/tui/images/`, from values we generate.

**Network**
- [ ] Media goes through `MediaCache`; `HostPolicy::Discord` is not widened; redirects are re-checked.
- [ ] No automatic request to a URL found in a message.
- [ ] Every download, decompression, page loop and retry has a limit.

**Secrets**
- [ ] Tokens, passwords, MFA codes, tickets and QR secrets are not in errors, `Debug` output, logs,
      fixtures, snapshots or settings files.
- [ ] No new `expose_secret()` call beyond the HTTP header, gateway identify/resume, keyring save and
      the equality check in `auth/`.
- [ ] No token crosses the bridge, and no file fallback for a missing keyring.
- [ ] Logout still wins over any request in flight.

**Parsing and images**
- [ ] A malformed payload is an error or a skipped item, never a panic or a hang.
- [ ] Images are checked for pixel count and frame count before decoding.
- [ ] New regular expressions run in linear time on 4,000 characters of hostile input.

**Files and processes**
- [ ] No path is built from a Discord-supplied name.
- [ ] Settings are written atomically with owner-only permissions.
- [ ] `Bun.spawn` uses an argument list and a timeout. No shell, no Bun `$` with Discord text.

**Supply chain**
- [ ] A new dependency is needed, maintained and has a compatible licence.
- [ ] `bun.lock` changed only as intended, and no new package runs an install script unnoticed.
- [ ] Actions are pinned, `permissions:` is minimal and no PR text is expanded inside `run:`.

## Evidence

For each finding give severity, `file:line`, the attacker's input, the effect and a failing test.
List what you did not check. If nothing is wrong, say so; do not pad the report.
