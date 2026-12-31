# 0061 — Prettier for Markdown/YAML until Biome ships support

Status: Accepted (2026-07-02)

## Context

ADR-0002 makes Biome the formatter for the file types it supports, but Biome does
not format Markdown or YAML. Matchwire has extensive agent-authored Markdown in
`docs/`, `specs/`, `prd/`, and `agents/`, so leaving those formats without a
canonical formatter creates predictable drift. Matchwire-infra already formats
Markdown/YAML/JSON with a Prettier lefthook hook, so the two repos disagreed on
whether prose and workflow files are format-enforced at all. Biome's roadmap does
not close the gap yet: as of mid-2026, YAML support is in progress and Markdown is
still seeking a champion, with neither shipped in Biome 2.5.

## Decision

Adopt **Prettier, scoped to Markdown and YAML only**, mirroring the infra repo's
hook structure:

- `prettier` is a root devDependency (single consumer, so it lives in the root
  `package.json`, not the pnpm catalog — ADR-0059 strict mode).
- A lefthook pre-commit `format` command runs
  `pnpm exec prettier --write {staged_files}` for `*.{md,yaml,yml}` with
  `stage_fixed: true`, alongside the existing Biome command.
- `pnpm format` / `pnpm format:check` run Biome first, then Prettier over
  `**/*.{md,yaml,yml}`.
- **JSON/JSONC stay with Biome** — unlike infra, this repo has Biome formatting
  JS/TS/JSON/CSS, and Prettier must not compete with it. The Prettier glob never
  includes JSON.
- `.prettierignore` excludes everything generated: `.claude/`, `.agents/`,
  `.gemini/` (agent consumption views, ADR-0053), `CHANGELOG.md` (release-please),
  `apps/web/public/llms*.txt` (ADR-0042), plus lockfile and build outputs.
  Generated Markdown is only ever changed by its generator.

## Alternatives considered

- **Keep Markdown/YAML tidy by hand** — rejected: it does not scale with
  agent-authored docs; every agent formats prose slightly differently and nothing
  machine-checks the result, which is exactly the drift this repo eliminates
  elsewhere.
- **markdownlint** — rejected: it is a linter, not a formatter — it flags style
  violations but cannot rewrite files into one canonical shape, and it leaves YAML
  uncovered.
- **Wait for Biome** — rejected as a blocking option: YAML is in progress and
  Markdown has no champion yet, with no shipping date; parity with infra is
  needed now. Waiting is instead encoded as the exit criterion below.

## Consequences

- Markdown/YAML formatting is enforced at commit time and checkable via
  `pnpm format:check`, matching matchwire-infra's behavior; a one-time mass
  reformat accompanies this decision.
- A second formatter exists in the repo. The trade is contained by scoping:
  Prettier's glob is `*.{md,yaml,yml}` only, so Biome remains the sole authority
  for JS/TS/JSON/CSS and the two tools can never disagree about the same file.
- **Revisit trigger: drop Prettier when Biome ships Markdown and YAML
  formatting** — this ADR is explicitly temporary; when Biome covers both, remove
  the dependency, the lefthook command, the script suffixes, and
  `.prettierignore`, and fold the globs back into the Biome hook.
- ADR-0002 and ADR-0044 define the primary toolchain; this ADR defines the
  Markdown/YAML exception and AGENTS.md references that scope explicitly.
- **Where the enforcement lives, for both halves of `pnpm format`.** This ADR
  decides the tool split only. **ADR-0113** makes formatting a CI hard gate
  (`pnpm format:check`, with local hooks as convenience and CI as the backstop),
  and **ADR-0173** makes lint warnings fatal (`--error-on-warnings`; `info` is
  the only non-fatal level, and only with an exit-code gate that holds the rule for it). The
  root instruction file points here, and here is where a reader picks up those
  two.
