# Roadmap

The goal: for two weeks you can leave the official app closed for text chat without missing a
message, misreading one, or being unable to answer.

## M0. The new Tcord

Everything the Python version did, in one file, on the Rust engine.

- [x] Make the engine safe: HTTP limits, final logout, connection life cycle, dependency upgrades
- [x] Move the chat model, text cleaning and image preparation into Rust
- [x] Call the engine from TypeScript and build a single file
- [x] Remove the Python version
- [x] Base of the interface: canvas, keymaps, themes, icons, configuration
- [x] Drafts, message rendering and terminal images
- [x] Login, then the chat screen
- [x] Quick switcher, commands, help and settings
- [x] Brazilian Portuguese and Spanish
- [x] `login`, `logout`, `doctor`, `config` and shell completions

## M1. Nothing is blank

- [x] Full embeds, voice messages, spoiler files, forwards
- [x] System messages, and a labelled fallback for the rest
- [x] Newer message layouts (Components V2), with buttons and menus as text
- [x] Polls and reaction counts, also while they change

## M2. Know what needs me

- [x] Unread divider, next unread across servers, drafts and the last channel after a restart
- [x] Mute settings: respected everywhere, and changed from Tcord
- [x] Inbox with mentions, unread channels and threads; mark as unread
- [x] Desktop notifications, or the terminal's bell
- [x] Better quick switcher
- [x] [What counts as news](docs/notifications.md), to compare with the official app

## M3. Answer properly

- [x] Reactions, with an emoji picker
- [x] Full mouse support, which can be turned off
- [x] Completion of people, roles, channels and emoji
- [x] Uploads, also of pictures from the clipboard
- [x] Slow mode and permissions in the text box, and sending after being offline

## M4. Find things and people

- [x] Pinned messages, and going to a message wherever it is
- [x] Search through Discord
- [x] An optional copy of loaded messages, for instant and offline results
- [x] Profiles, with status and activity
- [x] Member list beside the messages
- [x] Threads beside the messages
- [x] Voting in polls, and the buttons of bots

## Next

| Milestone | Scope |
|---|---|
| **M5. 1.0** | A line-by-line mode for screen readers, Sixel and iTerm2 checks, macOS and Linux packages |

After 1.0: voice, rich presence, and an optional window for solving a CAPTCHA by hand. Until then,
actions that need a CAPTCHA explain why they cannot be done here.

## Rules for every milestone

- No automatic or bulk account actions, auto-replies, scraping or bulk export.
- Respect rate limits. When Discord challenges or restricts something, stop and say so.
- No work aimed at avoiding Discord's detection, and no automatic CAPTCHA solving.
- Tests use made-up data and local servers, never a live account.
