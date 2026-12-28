---
name: tcord-tui-view
description: Adds or changes a pane, overlay, view, key or colour in Tcord's OpenTUI interface. Use for any edit under src/tui or src/render, including layout, focus, key maps, themes, icons and images.
license: MIT
---

# Change the interface

`Tcord TUI design.md` in `docs/` is the reference for layout, keys and states. Read the part you
are changing. For OpenTUI's API, use its own skill at the pinned version.

## Draw

- Paint through `Canvas` from session state. A painter reads state; it never changes it.
- Draw only visible rows. Do no decoding, parsing or awaiting while painting.
- Measure text with `Bun.stringWidth` and cut it with the helpers in `text.ts`, never `slice`.
- Use theme names, not literal colours. Give every state a symbol or word as well as a colour.
- Icons come from the icon table with all three sets. Layout must not change between sets.
- Kitty images are placeholder cells from `images/kitty.ts`. Send an image once, delete it on exit.

## Keys

- `h` `j` `k` `l` and the arrows move. Letters act on the focused pane; text goes only to the
  composer and input boxes.
- Every `Alt` action needs a second way: an F-key, a list key or a command.
- Never bind `Ctrl+I`, `Ctrl+M`, `Ctrl+[`, `Ctrl+H` or `Ctrl+B`.
- Add the action to the key table once. Help, palette and docs read from it.

## Test

- Frame tests at 140x40, 100x30 and 60x24 with `createTestRenderer`.
- Focus: `Esc` goes back one step and focus never lands on a hidden pane.
- Hostile text: names and messages with control characters, `[/nope]`, very long words, wide
  characters and emoji.
- One test in `test/e2e/` in a real pseudo-terminal when input, resize or images change.
- Look at the frame yourself before you accept a new snapshot, and say what changed.
