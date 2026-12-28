---
name: tcord-engine-feature
description: Adds a Discord capability to Tcord end to end, from the Rust engine through the napi-rs bridge to the TypeScript interface. Use when adding or changing a REST call, gateway event, model field or anything the interface needs from Discord.
license: MIT
---

# Add an engine-to-interface feature

Work bottom-up. Finish and test each layer before starting the next. Find a similar feature first
and follow it.

## 1. Engine (`crates/tcord-engine/src`)

- REST: add the method under `rest/`, through the shared client, so rate limits and errors apply.
- Gateway: add the event in `gateway/event.rs` and its parsing in `gateway/dispatch.rs`.
- Chat data: apply it in `chat/store.rs` and return a typed change from `chat/changes.rs`.
- Treat optional and unknown fields as normal. One malformed item must not fail the whole payload.
- Limit anything the server controls: page sizes, retries, buffered bytes, queue length.
- Test in `crates/tcord-engine/tests/` with wiremock or the in-process gateway: one success, one
  Discord error, one malformed payload.

## 2. Bridge

Follow the `tcord-bridge` skill.

## 3. App behaviour (`src/session`)

- Add the action or view logic here, not in the interface. Extend `test/fakes/engine.ts` first.
- Never lose typed text: a failure keeps the draft and offers a retry.

## 4. Interface (`src/render`, `src/tui`)

- New message part: one function in `src/render/` that returns styled lines.
- Follow `tcord-tui-view` for panes and keys, and `tcord-i18n` for text.
- Show loading, failed and empty as three different states.

## 5. Finish

- Update `README.md`, `ROADMAP.md` and, for a new action, the key table in `docs/`.
- Run the `tcord-security-review` checklist if the feature shows, fetches or sends new data.
- Run `bun run ci` and report its real result.
