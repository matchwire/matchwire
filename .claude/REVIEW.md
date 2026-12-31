# Review rubric — matchwire

Repo-specific signal for anyone (human or AI) reviewing a PR. The AI reviewer
(claude-code-action, ADR-0004) reads this file as its standard; humans use the
same rubric. Each finding should name a severity and, where relevant, the ADR it
derives from. **Never raise what a machine check reddens** — Biome formatting
(ADR-0002), typecheck, a `pnpm *:check` or a test; raise the meaning and intent
that no machine reads (ADR-0264).

## Local review

Apply all three severity sections and Reviewer conduct below. For the local
`review` skill, report the following design warnings even when a machine
check also flags them. The exclusion above still applies to PR comments.

For UI markup or styles in the directories that `pnpm design:check` scans,
cite the violated section of [the design guideline](../docs/design/README.md)
for each of these §13 violations (ADR-0097).

- A new hex colour outside the brand and semantic palette.
- A font size outside the §10 scale or spacing off the 4px grid.
- An amber token defined or referenced outside `AMBER_ALLOWLIST` modules (§9).
- A display name or state hard-coded outside the label modules (§11).
- A list or other empty view that omits `EmptyState`.

## 🔴 Blocking — must be resolved before merge

- **AGPL / EE boundary** — the AGPL core importing `packages/ee` (or any
  `@matchwire/ee*`). EE attaches only across an interface/DI/flag seam. ADR-0037.
- **Secrets** — any credential, key, token, or `.env*` content committed.
  Betterleaks is the backstop, not the gate. ADR-0038.
- **Supply chain** — a GitHub Action referenced by tag/branch instead of a full
  commit SHA; a new third-party action or dependency with a `postinstall` script;
  letting untrusted issue/PR text drive a privileged `@bot` action. ADR-0040.
- **Untrusted-input boundary** — external/model input crossing a trust boundary
  without validation (Zod at the edge); prompt-injection surfaces. ADR-0045.
- **Migration safety** — a destructive or irreversible DB migration with no
  guard; a non-concurrent index on a large/hot table.
- **Model indirection broken** — a hard-coded model id instead of
  `modelFor(role)`. ADR-0018.
- **Public evidence or ADR drift** — check the diff against public
  contracts, tests and rules. Require an ADR for tooling or architecture
  decisions. When you have the PR body, apply the
  [contribution guide](../.github/CONTRIBUTING.md#pull-requests) to either
  author. Repeat the checks. Return missing or contradictory requirements,
  evidence or reasons for correction. Recheck the published body after
  edits. Never require a local spec, a private source or an outsider's
  tracker key. CI receives review identity in `metadata.json`. Judge
  only the evidence in the tree there and leave body review to a reader
  with the PR.
- **README drift** — a changed behavior, public interface, setup/configuration,
  or ownership boundary leaves a material claim or instruction wrong in its
  README. Read the diff against the READMEs that
  [the maintenance guide](../docs/readme-maintenance.md) points to; require the
  correction in this PR. ADR-0222.
- **Tool text drift** — a changed tool behaviour, refusal, input or output leaves
  a sentence wrong in the tool's description, a field description, a prompt, the
  server instructions or a refusal sentence. Read the diff against the texts
  that name the tool; require the correction in this PR.

## 🟡 Warn — flag, do not block

- Missing tests for a behaviour change, or tests that mirror the implementation
  instead of checking the promised behavior (prefer property tests). ADR-0045.
- A superfluous test: one that stays green whatever is broken, one whose break
  the typecheck, lint, a `pnpm *:check` or a cheaper-layer test already reddens,
  or an identity pin on internal wording or order. ADR-0264.
- A superfluous mechanism: a CI job, check, hook, tool or standing rule added
  for a break that has not happened here or that an existing guard already
  reddens, or added with no end condition and reader. ADR-0264.
- A new runtime dependency where an existing one suffices, or a heavy dependency.
- A prompt that is not prefix-stable, defeating provider prompt caching. ADR-0018.
- A UI-touching diff that violates the design guideline checklist
  (`docs/design/README.md` §13) — cite the violated §. ADR-0097.
- A boundary `z.string()` / `z.email()` / `z.url()` without a `.max()` (or a
  reasoned `// unbounded-string:` escape), or AI/import output truncated to
  fit a ceiling instead of regenerated-once-then-failed. ADR-0153.
- A VRT baseline change (`apps/web-e2e/tests/vrt/__screenshots__/`) whose PNG
  diff holds a change the code diff does not explain — the PNG diff is the
  design review. ADR-0097.

## 🟢 Nit — optional, never blocking

- Naming and minor clarity. (Do **not** raise formatting — Biome owns it.)

## Reviewer conduct

- Prefer "I couldn't verify X" over false certainty; do not invent issues.
- Be concise: one comment per real issue, mapped to a severity above.
- Default to caution on the 🔴 list — when unsure whether something is blocking,
  say so and let a human decide rather than silently approving.
