# 0044 — Toolchain version pinning: mise

Status: Accepted (2026-06-23); amended 2026-09-05 — the runner-prerequisite registry and its enforcement lane retired with the test suites that needed `jq`/`sha256sum` (ADR-0220)

## Context

An AI agent's local toolchain must match CI exactly. Version drift between "what
the agent ran" and "what CI runs" is a common, hard-to-debug class of failure, so
the toolchain baseline (ADR-0002) needs one canonical place that pins Node and
pnpm for humans, agents, and CI alike.

## Decision

Pin Node and pnpm in a committed **`mise.toml`** as the single source of truth.
CI consumes it via `jdx/mise-action`; local dev and agents run `mise install` to
match. `packageManager` (Corepack) + `engines` stay for ecosystem compatibility,
but `mise.toml` is canonical when they disagree. `mise` is a fast, single binary
that also runs project tasks, so it doubles as a lightweight task layer.

## Out of scope: runner-supplied utilities

Tools the gate executes but this file does not pin — `jq`, `sha256sum` and
the like — come from the CI runner image and the developer's OS. They are
deliberately not added to `mise.toml`: this file's hash is the
`jdx/mise-action` cache key, so one more line cold-starts every workflow's
mise cache, while a missing binary already fails loudly at the point of use.
betterleaks is pinned, because neither source supplies it and its next major
version takes other arguments (ADR-0038).
(A registry module and an enforcement lane for these binaries existed from
2026-08-21 to 2026-09-05 and retired with the test suites that were their
only requirers — ADR-0220.)

## Alternatives considered

- **asdf**: the established multi-runtime manager, but mise is the faster Rust
  successor with a compatible plugin ecosystem and built-in `mise.toml` tasks.
- **Nix flakes**: byte-identical, fully hermetic environments — but a much steeper
  learning curve and operational weight than a solo + AI-agent project needs.
- **Corepack / `engines` alone**: pins the package manager but not the Node
  runtime, so it does not close the agent-vs-CI drift on its own.

## Consequences

- One file pins the toolchain for humans, agents, and CI; `mise install` reproduces
  CI locally.
- CI consumes `mise.toml` via `jdx/mise-action`; `release.yml` runs
  `release-please-action` and needs no separate Node setup.
