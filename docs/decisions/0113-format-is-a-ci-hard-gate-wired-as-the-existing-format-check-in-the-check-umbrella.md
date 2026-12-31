# 0113 — Format is a CI hard gate wired as the existing format:check in the check umbrella

Status: Accepted (2026-07-18)

## Context

Formatting was enforced only by soft local layers: the editor/agent hooks and
the lefthook pre-commit run biome (and prettier for md/yaml, per ADR-0061's
split), but every one of them is bypassable — hand edits outside a hook,
`git commit --no-verify`, or an environment where hooks are silently inert.
CI's `check` job linted (`biome lint`) without ever verifying formatting, so a
drifted file could merge and sit on `main` indefinitely; the next `pnpm format`
run then added unrelated formatting changes to the next PR. The verification command already
existed — `pnpm format:check` (`biome format .` plus
`prettier --check "**/*.{md,yaml,yml}"`) — it was simply wired into neither CI
nor the `pnpm check` umbrella.

## Decision

- **Format is a CI hard gate.** The ci.yml `check` job runs `pnpm format:check`
  as the next gate after `pnpm lint`, with nothing between them, and the
  `pnpm check` umbrella includes it in the same position, so local `check` and CI agree. Any biome- or
  prettier-unformatted file fails the PR.
- **The gate is a plain pass/fail over the whole tree — no baseline ratchet.**
  Existing drift is formatted in the same PR that introduces the gate, so the
  gate merges green with zero frozen debt.
- **Layering stays as-is**: local hooks (PostToolUse biome, lefthook) remain
  the convenience layer and may stay non-blocking; CI is the backstop. The
  ADR-0061 tool split (Biome for code, Prettier for md/yaml) is unchanged —
  this decision only wires its existing check into the gates.

## Alternatives considered

- **`biome ci` as a combined lint+format step** — cannot verify md/yaml
  (prettier's domain under ADR-0061), so a separate prettier step would still
  be needed, and it changes the semantics of the existing lint step. Reusing
  `format:check` is the minimal diff.
- **Baseline ratchet (the `strings:check` style, ADR-0153) freezing existing drift** — right when
  drift is large, but measured drift was trivially small; a baseline file plus
  compare/shrink machinery would cost more than formatting the drift once.
- **Strengthening local hooks only** — hooks are bypassable by construction
  (`--no-verify`, missing node_modules, non-hook writes) and therefore can
  never be the backstop; that gap is the very finding that motivated this
  decision.

## Consequences

- Format drift can no longer reach `main`; unrelated-reformat noise in later
  PRs disappears at the source.
- Every PR runs one static check: biome in seconds, and prettier over the
  Markdown and YAML it holds no record of — the files the PR changed, once
  `check-rest` has restored the record `main` saved, and every file (one to
  three minutes on the 4-vCPU runner) on a run whose lockfile changed
  (ADR-0062). Contributors whose edits bypassed local hooks now get a CI
  failure with a clear `pnpm format` fix.
- A future prettier/biome version bump that changes formatting output will
  fail CI tree-wide until a dedicated reformat commit reaches `main` — that forcing
  function is intended.
