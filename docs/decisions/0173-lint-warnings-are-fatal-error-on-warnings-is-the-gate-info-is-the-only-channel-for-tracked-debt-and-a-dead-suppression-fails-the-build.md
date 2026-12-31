# 0173 — Lint warnings are fatal: --error-on-warnings is the gate, info is the only channel for tracked debt, and a dead suppression fails the build

Status: Accepted (2026-08-15)

## Context

`pnpm lint` was `biome lint .`, which exits 0 on warnings. Nothing read them, so
they accumulated: 138 warnings and 10 infos on `main` at `a2abe693b`.

Nine of them were `biome-ignore` comments that suppressed nothing — Biome's
`suppressions/unused` category. Five were removed in #2281; the remaining four
had three distinct causes, and the spread is why this needs a gate rather than
vigilance:

- **The rule was not running.** `noNonNullAssertion` is off for `**/*.test.ts` by
  override, so five test-file suppressions were structurally inert.
  `noArrayIndexKey` never ran anywhere, because the `react` domain was not
  enabled — a `key={index}` suppression in `profile-links.tsx` was the only
  surviving evidence that anyone believed React linting was on.
- **The comment sat on the wrong line.** In
  `packages/db/src/talent-pools.integration.test.ts` a `noExplicitAny`
  suppression sat four lines above the `as any` it meant to cover. The rule
  fired, its finding was the repo's only `noExplicitAny` warning, and nobody saw
  it.
- **The code moved on.** An `a11y/noStaticElementInteractions` suppression in
  `availability-calendar.tsx` outlived the handlers that provoked it.

A dead suppression is worse than no comment at all: it tells the next reader that
a lint rule examined this line and excused it, when the rule never ran on it.
Warning-only reporting is exactly the wrong medium for that message.

The repo also had a deliberate warn tier — `no-inline-style.grit` registered at
`severity="warn"` with `design:check` rule 3's baseline ratchet as its real gate,
and `useExhaustiveDependencies` pinned to `"warn"` for `apps/web`. The first pass
at this decision treated that tier as a fixed constraint and concluded
`--error-on-warnings` was unavailable, then built a bespoke gate around the
conclusion. The constraint was not fixed: **Biome has a third severity below
`warn`, and `--error-on-warnings` ignores it.** Measured:

| severity                                    | `--error-on-warnings` exit |
| ------------------------------------------- | -------------------------- |
| rule at `warn`                              | 1                          |
| rule at `info`                              | 0                          |
| grit `register_diagnostic(severity="info")` | 0                          |
| dead suppression                            | 1                          |

The last row is the one that matters most: Biome reports `suppressions/unused` at
warning severity, so the flag catches dead suppressions natively. Once debt moves
to `info`, the flag is available, and the bespoke gate has nothing left to do.

## Decision

- **Warnings are fatal.** `pnpm lint` is
  `biome lint --error-on-warnings --diagnostic-level=warn .`. Error and warn both
  fail CI; there is no severity a developer can reach that reports a real finding
  and still exits 0.
- **`--diagnostic-level=warn` is load-bearing, not cosmetic.** Once infos
  outnumber the default diagnostic budget, they crowd the one failing warning
  out of the display: CI exits 1 with the reason not printed. Verified by probe — the
  dead-suppression diagnostic is invisible without the flag and visible with it.
  A gate that fails without saying why is the same defect class as a dead
  suppression.
- **`info` is the only non-fatal channel, and only when a gate holds the rule.**
  Debt that is tracked rather than fixed goes to `info`, and a rule may sit there
  only when an exit-code gate holds the rule for it. A rule that no gate holds is
  fixed, or turned off for a path with the reason recorded here — never parked at
  `info` to be quiet. No rule sits at `info`, and there is no inline-style
  plugin: `no-inline-style.grit` does not exist, because `design:check` rule 3
  fails on every inline style outside the custom-property bridge, and an editor
  hint for the same finding would repeat a gate that is already red.
- **Every suppression names its rule and a real reason.** A `biome-ignore`
  carries the rule it suppresses and prose saying why that line is the
  exception — never a bare comment, never "false positive" without the finding
  it refers to. The flag is what makes that a checked claim rather than
  decorative: when the suppression stops suppressing, `pnpm lint` fails and
  prints the line, which is exactly what would have caught the misplaced
  `noExplicitAny` comment above the day it was written.
- **Dead suppressions get no bespoke gate.** The flag is the gate. The
  `scripts/check-dead-suppressions.mjs` script, its test, the
  `suppressions:check` package script, and its CI step are deleted.
- **The `react` domain is enabled** (`linter.domains.react`). Its 20
  `noArrayIndexKey` findings were reviewed one by one and all 20 were deliberate
  — this codebase addresses list entries positionally (`upsert-entry`,
  `data-testid={...-${index}}`, verification paths keyed `/work/<index>`), so the
  index _is_ the identity. Each carries a `biome-ignore` with that reason. No
  latent bug was found; what the domain buys is that the next `key={index}` must
  be argued for.
- **`useExhaustiveDependencies` stays at `warn`, now fatal, at zero findings.**
  Four were real: `gridStart`/`gridEnd` in `availability-calendar.tsx` had become
  render-invariant constants after the grid rework, so they are hoisted to module
  scope and drop out of four dependency arrays. Four were the rule being wrong
  about intent — `value`, `open`, `active` and the `revalidator` identity are
  triggers the effect exists to observe, not values it reads — and carry
  suppressions saying so.
- **Rules cleared to zero are pinned to `error`.** Under the flag this is
  redundant for CI, but it sharpens what an editor shows while typing. The
  exception is `noUndeclaredEnvVars`: naming a domain-scoped rule in
  `linter.rules` enables it outside its domain, which turned 0 findings into 383.
  Domain rules keep their domain default.
- **`docs/**/*.html` is not linted** (`overrides[].linter.enabled: false`). The
  brand proposals and shell mocks there are self-contained, hand-authored
  artifacts — delivered documents, not maintained source — and the only thing
  Biome had to say about them was style advice on their inline `<style>`/
  `<script>`. Nothing formats these files either: Biome does not format HTML, and
  `format:check`'s Prettier half covers only md/yaml.
- **Path-wide noise is turned off for the path.** `noUndeclaredEnvVars` is off
  for `scripts/**`: it is a `turborepo`-domain rule whose premise is that a
  task's env must be declared in `turbo.json` or the task hash is wrong, and root
  `scripts/*.mjs` are not turbo tasks — they run from root pnpm scripts and
  lefthook hooks, and `lint` is deliberately not a turbo task (ADR-0062). The
  declaration mechanism that _does_ matter keeps its drift guard in
  `scripts/turbo-env-decl.test.mjs`. `noTemplateCurlyInString` is off for
  `**/*.test.*`: those tests read a source file and assert it contains a literal
  `` `${…}` `` — the placeholder is the data under test.

## Alternatives considered

- **A bespoke `suppressions:check` script over a preserved warn tier** — what
  this ADR decided one PR earlier, and withdrawn here per AGENTS.md's rule that a
  drifted ADR is corrected where it stands. Three faults. It was a workaround for
  "warn is not fatal" rather than a fix. It parsed Biome's concise reporter with
  a regex, so a reporter format change would yield zero findings and go green —
  a gate that fails open. And it protected exactly one diagnostic category while
  every other warn-level rule stayed invisible: while that PR sat in review,
  `useExhaustiveDependencies` grew 4 → 8 unnoticed, which is the original failure
  mode reproducing itself inside the fix for it.
- **Leaving debt at `warn` and forgoing the flag** — the first pass' conclusion.
  It rests on an unexamined premise, that tracked debt belongs at `warn`. It does
  not; `info` exists for exactly this, and moving debt there costs one word in
  one grit file.
- **A warning-count ratchet** — a count is a weaker statement than a severity
  and needs a baseline file to drift. The severity channel already encodes
  "tracked, not fatal" without new machinery.
- **Prior art.** `biome check --error-on-warnings` is what Koenkk/zigbee2mqtt
  (15.5k★) runs, alongside connectrpc/connect-es and bufbuild/protobuf-es; the
  ESLint-side equivalent `--max-warnings 0` is standard, e.g. mui/material-ui
  (98.8k★). The first pass read these repos' zero-warning state as "they are
  unlike us"; the correct reading is that zero fatal-channel warnings is the
  norm, and debt lives somewhere that is not the fatal channel.

## Consequences

- A `biome-ignore` is a checked claim: when it stops suppressing, `pnpm lint`
  fails and prints the line. That is what makes the 20 index-key justifications
  and the 4 hook-dependency ones trustworthy rather than decorative, and it is
  what would have caught the misplaced `noExplicitAny` comment the day it was
  written.
- The fatal channel is empty and stays empty for every rule, not the twelve that
  happened to be dirty. New warn-level findings from any rule — including ones
  that have never fired here — stop the build on arrival.
- Warnings on `main`: 138 → 0 fatal. Infos are hidden from CLI output by
  `--diagnostic-level=warn`; editors still surface them over the LSP.
- Biome's own operational warnings — a deprecated config key, for instance — now
  fail CI too. That is the intended strictness, and it means a Biome upgrade may
  need a config touch in the same PR.
- The unsafe auto-fixes behind the cleared rules were reviewed hunk by hunk
  rather than trusted: Biome marks `useOptionalChain` unsafe because `a && a.b`
  and `a?.b` differ when `a` is falsy-but-not-nullish, and two of its rewrites
  turned a `boolean`-returning predicate into `boolean | undefined` (one caught
  by `tsc` as a type predicate, one not). Anyone repeating this sweep should
  expect to hand-correct a few.
