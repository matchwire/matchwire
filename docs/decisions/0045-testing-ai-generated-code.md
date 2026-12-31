# 0045 — Testing AI-generated code: spec-derived + property-based + mutation

Status: Accepted (2026-06-27)

## Context

Most of this repo's code is written by AI agents. The dominant failure mode is the
**tautological test** — an agent writes a test that mirrors the buggy code it just
produced, so the suite is green but the bug ships. Example-based unit tests alone
don't catch this: the test and the code share the same blind spot.

## Decision

Reinforcing practices on top of Vitest (ADR-0002):

- **Spec-derived tests**: derive tests / invariants from the spec, not the
  implementation — ideally authored before the agent writes the code, or from a
  different prompt/context. The `specs/` layer (ADR-0009) is the source.
- **Property-based testing** with **fast-check**: state invariants the code must
  hold across a large generated input space — far harder to "game" than examples,
  and it surfaces edge cases the model never reasoned about. Seeded with
  `packages/prompts/src/render.property.test.ts`.
- **Mutation testing** with **StrykerJS**: proves the tests actually kill bugs
  (catches "asserts nothing" suites — more important when an agent writes the
  tests). Run locally per package (`pnpm --filter @matchwire/<package>
mutate`) and in `.github/workflows/mutation.yml`, with `workflow_dispatch`
  for reproduction; each package fails deterministically on its config's
  `thresholds.break`. Every `mutate` script first runs ADR-0056's
  dependency-dist gate (`scripts/check-int-preconditions.mjs --mutate`), which
  stops before StrykerJS starts, naming the packages and the rebuild command,
  when a workspace dependency's `dist` is missing or older than its `src`: the
  vitest runner counts a test file that cannot load as no tests and still
  reports a score, and a stale `dist` runs old code. CI builds those first
  (`^build`), so the gate passes there. The population is every package that carries a
  `stryker.config.json` and a `mutate` script (`prompts`, `schema`, `vc`,
  `rag`, `observability`), and a package joins it by adding those two
  files — nothing in the workflow names packages.
  - **Placement**: one job, and on a PR it measures exactly the packages
    whose score the diff can move. A package's score is a function of the
    files its Stryker sandbox receives — its own manifest, configuration,
    source and tests, as its `stryker.config.json` `ignorePatterns` let them
    through, and the two root files every sandbox copies (`vitest.base.ts`,
    `tsconfig.base.json`) — of the workspace packages those tests resolve
    through `dist`, and of its external dependencies in the lockfile. The
    change set is the script's (`scripts/mutation-affected.mjs`). A package
    is reached by a file its `mutate` task reads — its declared `inputs`, or
    while none are declared every file under the package except its
    top-level Markdown or MDX, README and CHANGELOG and its `docs/` — by
    its own importer in `pnpm-lock.yaml`, or by what reaches every package:
    one of `turbo.json`'s `globalDependencies` (the two root files) and the
    root `mutate` task definition itself. The graph is turbo's: the job
    runs one `turbo run mutate --concurrency=1` carrying one filter per
    reached package, with the merge commit's first parent as the base, one
    Stryker run at a time (each already saturates the runner), and nothing
    when the diff reaches none. The filter is `--filter=...<name>`, the
    package and its dependents, when the package's own score can move: a
    changed file is one its sandbox receives, its Stryker config or its own
    `turbo.json`'s `mutate` task definition changed, or the reach came
    through the lockfile, a global dependency or the root task definition.
    It is `--filter=...^<name>`, the dependents without the package, when
    none of that holds and the package is reached only by files that stay
    outside the sandbox — a test at the package's
    top level that reads its own `dist`, the package's `turbo.json`: the
    package would only reproduce the score `main` carries, while what it
    builds may have moved under a dependent's tests. The script reads the
    sandbox from the head's `ignorePatterns` with Stryker's own matcher and
    walk; a list that does not open with `**` is not read, nor is a config
    that runs `inPlace`, and every input then counts as received, as does
    an input declared from outside the package; a package without a Stryker
    config always goes in with its dependents. Reusing an earlier run's results (Stryker's
    `incremental`) is not part of the selection: it compares only a
    mutant's own text and the test files that covered it, so a change
    elsewhere in the same file, in another source file, in a dependency or
    in shared configuration would be reported from the old result.
    turbo's own `--affected` is not the selection because its lockfile
    analysis attributes a change outside every importer (an `overrides` or
    `settings` line; measured, a `catalogs` line does not) to every package,
    which ran the job past its ceiling on a change that could move no score
    ; a lockfile change reaches a package only through what its
    importer resolves — the direct entries and their transitive closure
    through `snapshots` and `packages`, so a floor moved under a package
    still reaches it. Growing the population
    grows the worst case (a shared-floor or test-runner change reaches every
    package) but never the job count. Measured on the 4-vCPU runner with
    five packages: the job took 16.7 minutes on 2026-11-15 and 20.2 and 21.0
    minutes on 2026-11-16, when the same runner ran about 1.1–1.3 times
    slower; `schema` alone took 8.3 and then 10.4–10.5 minutes,
    `observability` 5.0–5.6 and 5.6–6.3, `rag` 1.4–1.9 and 1.7–2.5, `vc` and
    `prompts` about a minute and under ten seconds. That is inside the job's
    60-minute ceiling and above the fifteen minutes ADR-0257 holds a PR's CI
    to; the knobs for the worst case are a larger runner with
    `--concurrency` above one, not more jobs. There
    is no schedule: `main` moves only through PRs, and the PR that moved a
    package measured it. The job's row, `mutation`, is a required context
    (registered in matchwire-infra's ruleset, replacing the per-package
    `mutation-prompts` / `mutation-schema` rows); a PR that reaches no
    package still gets the row, green, because the job runs and the script
    selects nothing. ADR-0062 keeps diff-based selection out of `check`;
    this is the one required row that uses it, because its inputs are
    modeled and it verifies package measurements, not the merge. Measured before this
    placement: two fixed
    package jobs on every PR, `schema` alone 10–13 minutes, and the six
    most recent runs were all Renovate PRs that touched neither package.
    `scripts/mutation-affected.test.ts` runs the measuring step's own body
    over a merge-shaped fixture and reads the `mutate` call each arm makes,
    pins the population's config⇔script parity and the
    selection semantics — the script's change set and turbo's propagation,
    with the real turbo binary over a fixture workspace — and walks every
    tracked file: each input a sandbox does not receive selects the
    dependents alone, and nothing a
    sandbox copies from outside its package is missing from
    `globalDependencies`. `scripts/mutation-sandbox.test.ts`
    runs the real Stryker wiring of every package in the population over a
    synthetic source, and holds the script's reading of each config against
    the sandbox Stryker built.
  - **Target policy**: mutate targets are the explicitly listed pure
    fold/derivation modules per package `stryker.config.json` (impure layers —
    `packages/db`, `apps/*`, MCP handlers, plain Zod shape declarations — stay
    out). When a package gains a new pure fold, its file joins that package's
    mutate list **in the same PR**.
  - **Break-floor ratchet**: each config's `thresholds.break` sits below the
    measured baseline (prompts 90, schema 60 at introduction) — it alarms on
    regression, it is not an aspiration. Raising a floor is manual
    survivor-triage follow-up work, never automated.
  - **pnpm note**: under pnpm's isolated `node_modules`, Stryker's default
    plugin discovery globs next to `@stryker-mutator/core` and never finds the
    sibling runner — every config must declare
    `"plugins": ["@stryker-mutator/vitest-runner"]` explicitly.
  - **Sandbox layout**: package `mutate` scripts launch from the repository
    root, with package-scoped mutation and Vitest paths. Copy the shared
    `vitest.base.ts` and TypeScript floor alongside the selected package's
    source, configuration and contract fixtures; keep reports beneath that
    package. A package-only sandbox loses the shared floor, while `inPlace`
    or references back to the original checkout break mutation isolation.
    The PR gate exercises this wiring with a tiny synthetic real-Stryker
    fixture; the full package populations run in their own PR jobs. That
    fixture runs the package script through `sh` directly and holds no link
    of its own to the checkout's virtual store, so no package manager can
    install or prune from inside it.
  - **Prompt measurement boundary**: retain renderer substitution and failures,
    executable branches/composition, exported absence sentinels, closed heading
    vocabularies, their interpolation and strings carrying required input
    placeholders. A full template deletion that removes input remains measured.
    Pure prose chunks in the three import arrays only instruct a model; deleting
    a sentence does not establish a production bug or equivalence. Use native
    scoped `Stryker disable StringLiteral` / `restore` comments around those
    chunks, with the reason visible in the report. Apply this rule to killed
    and surviving chunks alike; never select by survivor status. Array removal,
    joins and input/heading chunks stay active. No package-wide mutator exclusion,
    whole mixed-module exclusion, prose snapshots, or floor reduction is allowed.
    The existing import goldens test representative model outputs, including
    injection and structured fields; they do not establish every sentence's
    necessity. Excluded prose is unmeasured by mutation, not certified harmless.
    HTML and JSON reports keep ignored mutants visible, and CI retains both
    passing and failing reports for seven days, named by package, SHA and attempt.
- **Runtime validation** with **Zod** at boundaries: a standing net for when code
  passes data the types only _claimed_ was valid.
- Snapshots sparingly; never let an agent blind-update them (`-u`).
- **No test asserts over a namespace it shares with concurrent checkouts** — the
  system temp root, a fixed port, a well-known filename. Sibling unit worktrees
  from separate sessions are common here (`LOOP.md` §Parallel drivers), so a
  before/after set difference taken over `tmpdir()` measures a SIBLING session's
  churn and reports it as this run's leak. Own a parent the run created
  (`mkdtemp`) and assert an absolute over it instead. Measured: a
  harness suite that audited its teardown over `tmpdir()` failed twice on
  `main` this way, both times with directory names belonging to neither run.
- **Lane-wide knobs are decided once, in one file: ADR-0178.** `testTimeout` and
  the turbo-scoped pool cap live in the root `vitest.base.ts`, every lane spreads
  `unitLaneDefaults`, and `scripts/vitest-lane-floor.test.mjs` holds that line
  inside `pnpm check`. One consequence belongs here rather than there: never
  shrink a property's `numRuns` to fit a clock — cutting a property's input space
  to fit a budget is the tautological drift this ADR exists to prevent.

## Alternatives considered

- **Example tests only**: the status quo that tautological tests defeat.
- **Daily-only mutation**: rejects pre-merge feedback for exactly the PRs a
  survivor belongs to. The populations are deterministic and secret-free, so
  the PR run costs nothing but runner time, and measuring only the reached
  packages spends that time only where the answer can differ from `main`'s.
- **A nightly run beside the PR jobs**: measures a `main` that only PRs can
  move, each of which was measured on its own PR; the red would belong to
  no implementer and to no diff.
- **Every PR, unfiltered**: bought no signal on the PRs that left the
  mutated packages untouched and, with `cancel-in-progress`, discarded most
  of the minutes it spent on the ones that revised quickly.
- **One job per package** (a fixed matrix, or a `select` job computing one
  from the diff): the job count follows the population, so every package
  added to the measurement is one more runner slot on every PR — measured
  as a longer queue for every workflow, not just this one. One job whose
  contents follow the diff decouples the population from the slot count.
- **A fixed matrix of named packages**: cannot grow without editing the
  workflow, and each named job measures nothing on most PRs while still
  taking a slot.
- **A hand-kept `paths` filter**: a second list of the mutated packages
  beside the matrix, blind to workspace and lockfile dependencies — a
  `vitest` bump moves `schema`'s score without touching `packages/schema`.
- **Prose identity assertions**: an unchanged sentence is not evidence of
  output quality. Existing unit tests remain, but new copies of prompt text
  are not a way to improve the mutation score.
- **Custom ignore plugin or blanket string exclusion**: unnecessary machinery
  or a scope broad enough to hide sentinels and inputs. Native
  [scoped comments](https://stryker-mutator.io/docs/stryker-js/disable-mutants/)
  preserve a visible semantic boundary without introducing a new runtime.
- **No property tests**: leaves invariants (e.g. private-condition rule
  exclusion, disclosure stages, credit consumption at mutual interest,
  prompt substitution) only spot-checked.

## Consequences

- A higher bar for AI-written code: invariants + mutation-proven tests, not just
  green examples.
- fast-check and the small sandbox regression fixture run in `check`;
  full-package Stryker runs in one PR job (`mutation.yml`) over the packages
  whose score the diff can move, and on demand. PR failures belong to that PR's
  implementer; no daily collector owns them.
  Activate required contexts through infra only after observing successful real
  PR checks, preserving existing merge and review rules.
- Property tests pair naturally with the product's rule invariants: a job a
  private condition excludes never surfaces, disclosure opens stepwise and a
  refusal stays refused, a mutual interest consumes at most one
  credit per candidate–company pair.
