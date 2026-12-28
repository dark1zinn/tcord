---
name: tcord-bridge
description: Changes what crosses between Rust and TypeScript in Tcord, meaning crates/tcord-node, src/engine and the generated types. Use when adding a native call, a change type, an error code or a field that TypeScript must see, or when the native module fails to load.
license: MIT
---

# Change the bridge

The bridge moves data. If a line decides something about Discord, it belongs in `tcord-engine`.

## Rust side (`crates/tcord-node/src`)

- Calls are `async fn` that return JSON bytes (`Buffer`) or nothing.
- Changes leave in batches through one threadsafe function. Do not add a second channel.
- Map every `EngineError` to a stable code in `errors.rs`. Never put a token, password or response
  body in an error message.
- No `unwrap` on data from outside. Add `catch_unwind` to synchronous functions.
- `close()` must be safe to call twice and during any running call.

## Types

- Derive `Serialize` and `TS` on the Rust struct. Run `bun run types`. Commit the generated files.
- 64-bit integers do not fit a JavaScript number. Send Discord IDs as strings.

## TypeScript side (`src/engine`)

- `port.ts` is the interface the app uses. Change it first, then `client.ts` and the fake.
- Load the module only in `native.ts`, with a literal `require("….node")`. A computed path is not
  included in the single file.
- Do not validate engine output at run time. Do that in tests.

## Check

1. `cargo clippy -p tcord-node -- -D warnings`
2. `bun run native && bun test test/unit/engine`
3. The same contract tests pass for the fake and the real engine.
4. For a new call: test success, a typed error, and closing while it runs.
5. `bun run build` and start the file once with an empty `HOME`.
