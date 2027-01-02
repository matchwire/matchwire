# Review rubric — matchwire

Human reviewers and the AI reviewer use the same criteria. For each finding,
identify the affected line, describe the impact and assign a severity below.
Show the current rule, contract, test or code that supports the finding.
Say what you could not verify.

Leave formatting, type errors and other failures caught by Biome, the
typechecker, a `pnpm *:check` command or a test to those checks. Review
the meaning and intent that the checks miss.

## Local review

Apply all three severity sections and Reviewer conduct below. For the local
`review` skill, report the following design warnings even when a machine
check also flags them. The exclusion above still applies to PR comments.

For UI markup or styles in the directories that `pnpm design:check` scans,
cite the violated section of [the design guideline](../docs/design/README.md)
for each of these §13 violations.

- A new hex colour outside the brand and semantic palette.
- A font size outside the §10 scale or spacing off the 4px grid.
- An amber token defined or referenced outside `AMBER_ALLOWLIST` modules (§9).
- A display name or state hard-coded outside the label modules (§11).
- A list or other empty view that omits `EmptyState`.

## 🔴 Blocking — must be resolved before merge

- **AGPL / EE boundary** — the AGPL core importing `packages/ee` (or any
  `@matchwire/ee*`). EE attaches only across an interface/DI/flag seam.
- **Secrets** — any credential, key, token, or `.env*` content committed.
  Betterleaks is the backstop, not the gate.
- **Supply chain** — a GitHub Action referenced by tag/branch instead of a full
  commit SHA; a new third-party action or dependency with a `postinstall` script;
  letting untrusted issue/PR text drive a privileged `@bot` action.
- **Untrusted-input boundary** — external/model input crossing a trust boundary
  without validation (Zod at the edge); prompt-injection surfaces.
- **Migration safety** — a destructive or irreversible DB migration with no
  guard; a non-concurrent index on a large/hot table.
- **Model indirection broken** — a hard-coded model id instead of
  `modelFor(role)`.
- **Public evidence and decisions** — check the diff against public
  contracts, tests and rules. Only when the change makes or revises a
  tooling or architecture decision, check that the corresponding ADR
  exists and agrees with the change. When you have the PR body, apply the
  [contribution guide](../.github/CONTRIBUTING.md#pull-requests) to either
  author. Repeat the checks. Return missing or contradictory requirements,
  evidence or reasons for correction. Recheck the published body after
  edits. Never require a local spec, a private source or an outsider's
  tracker key. A revert or a return to an earlier state is not a new
  decision: ask for no record or explanation in the tree. In CI,
  `conversation.md` holds the title, the body, the comments and the
  reviewer's own earlier findings, without the text of anyone who lacks
  write access. Use it to learn what the change is for and check its claims
  against the diff. Drop an earlier finding that is fixed, wrong or answered,
  unless the diff shows that the answer is wrong. Do not post one again that
  still holds, but count it in the verdict.
  Leave the review of the body itself to a reader with the PR.
- **README drift** — a changed behavior, public interface, setup/configuration,
  or ownership boundary leaves a material claim or instruction wrong in its
  README. Read the diff against the READMEs that
  [the maintenance guide](../docs/readme-maintenance.md) points to; require the
  correction in this PR.
- **Tool text drift** — a changed tool behaviour, refusal, input or output leaves
  a sentence wrong in the tool's description, a field description, a prompt, the
  server instructions or a refusal sentence. Read the diff against the texts
  that name the tool; require the correction in this PR.

## 🟡 Warn — flag, do not block

- Missing tests for a behaviour change, or tests that mirror the implementation
  instead of checking the promised behavior (prefer property tests).
- A superfluous test: one that stays green whatever is broken, one whose break
  the typecheck, lint, a `pnpm *:check` or a cheaper-layer test already reddens,
  or an identity pin on internal wording or order.
- A superfluous mechanism: a CI job, check, hook, tool or standing rule added
  for a break that has not happened here or that an existing guard already
  reddens, or added with no end condition and reader.
- A new runtime dependency where an existing one suffices, or a heavy dependency.
- A prompt that is not prefix-stable, defeating provider prompt caching.
- A UI-touching diff that violates the design guideline checklist
  (`docs/design/README.md` §13) — cite the violated §.
- A boundary `z.string()` / `z.email()` / `z.url()` without a `.max()` (or a
  reasoned `// unbounded-string:` escape), or AI/import output truncated to
  fit a ceiling instead of regenerated-once-then-failed.
- A VRT baseline change (`apps/web-e2e/tests/vrt/__screenshots__/`) whose PNG
  diff holds a change the code diff does not explain — the PNG diff is the
  design review.

## 🟢 Nit — optional, never blocking

- Naming and minor clarity. (Do **not** raise formatting — Biome owns it.)

## Reviewer conduct

- Prefer "I couldn't verify X" over false certainty; do not invent issues.
- Be concise: one comment per real issue, mapped to a severity above.
- Default to caution on the 🔴 list — when unsure whether something is blocking,
  say so and let a human decide rather than silently approving.
