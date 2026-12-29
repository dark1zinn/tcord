# Resource limits for every compile: 4 parallel jobs, lowered CPU priority.
export CARGO_BUILD_JOBS := "4"
_nice := "nice -n 10"

# List recipes
default:
    @just --list

# Abort (after cleaning build output) when the disk is nearly full
disk-guard:
    scripts/disk-guard.sh

# Install packages and build the engine for development
setup: disk-guard
    bun install --frozen-lockfile
    {{_nice}} bun run native:dev

# Run Tcord from the sources
run *args:
    bun src/bin/tcord.ts {{args}}

# Build the single file for this machine
build *args: disk-guard
    {{_nice}} bun run build {{args}}

# Format Rust and TypeScript sources
fmt:
    cargo fmt --all
    bun fmt --no-script

# Check the Rust sources
lint: disk-guard
    cargo fmt --all --check
    {{_nice}} cargo clippy --locked --workspace --all-targets -- -D warnings

# Audit Rust dependencies (advisories, licenses, sources)
deny:
    cargo deny --locked check

# Run the Rust tests
test-rust: disk-guard
    {{_nice}} cargo test --locked --workspace

# Check and test the TypeScript app
app: setup
    bun run ci

# Everything CI checks
check: lint deny test-rust app
