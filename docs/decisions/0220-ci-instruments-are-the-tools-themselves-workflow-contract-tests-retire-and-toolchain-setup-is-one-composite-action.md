# 0220 — CI instruments are the tools themselves — workflow-contract tests retire and toolchain setup is one composite action

Status: Accepted (2026-09-05), revised in place 2026-09-05; revised in place 2026-09-06; revised in place 2026-10-01; revised in place 2026-10-20; revised in place 2026-11-18; revised in place 2026-11-21; revised in place 2026-11-22; revised in place 2026-11-27; revised in place 2026-11-28; revised in place 2026-11-28; revised in place 2026-11-29; revised in place 2026-11-30; revised in place 2026-12-01; revised in place 2026-12-01; revised in place 2026-12-01; revised in place 2026-12-01; revised in place 2026-12-01; revised in place 2026-12-01; revised in place 2026-12-01; revised in place 2026-12-01; revised in place 2026-12-01; revised in place 2026-12-13; revised in place 2026-12-14; revised in place 2026-12-16; revised in place 2026-12-25; revised in place 2026-12-27; amended 2026-12-31 — the writer handoff pin reads the job's permission instead of a stored token

## Context

Between 2026-08-15 and 2026-09-04, `scripts/` and `.github/` grew by roughly
63,000 lines across 170 files, most of it a class of test that reads the CI
itself as its subject: `node --test` suites that parse `.github/workflows/*.yml`
and pin job key sets, step order, permission maps and shell blocks by identity;
suites that pin sentences in `AGENTS.md`, `LOOP.md` and ADR bodies; sweeps that
re-derive from git history a number a comment already states; and a registry of
runner binaries whose only requirers were those suites. The largest single file
was 7,894 lines and pinned that `run:` installs carry a version. Together they
cost about five minutes of every `pnpm test` on the PR critical path and turned
red on every legitimate rewording of the text they pinned, while catching nothing a
reviewer, zizmor, actionlint, commitlint or Renovate would not.

Separately, every lane carried the same 20-line toolchain block (mise-action,
the poisoned-cache sanity check, the pnpm store cache, the turbo cache, install)
copied eleven times.

## Decision

**A workflow is guarded by the tools built for workflows.** Action pins are
zizmor's (`unpinned-uses`, `ref-version-mismatch`) and Renovate's; syntax and
expressions are actionlint's; PR titles are commitlint's; dependency freshness
is Renovate's. A test reads product code and repo-native scripts, never the
text of a workflow, a configuration file, an operating or product document or
a prompt (a Dockerfile and the `justfile` are configuration files) — in
`scripts/` and `packages/harness`, and equally in `apps/web-e2e`'s helpers,
`apps/backend`'s quality exploration, `apps/docs` and `packages/prompts`, where
the same kind returned (ADR-0264 rule 4 states the line for the repository).
The exceptions appear in the [ledger of protected text pins](../development/protected-text-pins.md).
The retired suites
and modules (with their fixtures) are: `workflow-install-pins`,
`container-image-pins`, `required-context-workflows`, `workflow-jobs`,
`workflow-artifact-retention`, `vrt-artifact-contract`, `runner-prerequisites` +
`runner-prereqs.mjs`, `automerge-workflow`, `renovate-ai-merge`,
`claude-review-failclosed-contract`, `claude-review-takeover-gate`,
`gitleaks-install`, `pr-title-contract`, `e2e-failure-summary-contract`,
`e2e-nightly-alert-contract`, `openapi-gate-parity`, `agents-budget-history`,
`comment-path-claims`, `axe-baseline-seat`, `brand-canon`,
`site-canonical-copy`, `llms-corpus-documented`, and the prose pins of
`harness-pins` (its byte-budget test stays). `body-parser-limits` is reduced to
one assertion over the real seats. The rules those suites carried are
unchanged and stay in their ADRs (0003, 0044, 0078, 0189, 0192, 0206, 0212);
what changes is that a reviewer, not a test, holds a workflow to them.

**One ledger records the exceptions.** The file and test title identify
the test even when edits move it. Each entry explains which clauses we
protect and why. The initial audit on 2026-11-27 carried forward earlier
decisions on workflow tests, production migrations and artifact retention.

We kept negative pins for failures that would go unnoticed, shared anchors
for spellings that two parties must agree on and temporary pins until a
behaviour test covers the same claim. Tests of a checker's branches still
specify behaviour, as in the planted workflows in `workflow-check-lanes`,
`workflow-db-int-lanes`, `turbo-cache-toolchain-key` and `docs-indexnow-workflow`.
[Text pins that stay](../rules/test-retirement.md#text-pins-that-stay)
gives the criteria for each type and for tests outside the ledger.

**Toolchain setup is one composite action.** `.github/actions/setup` owns
mise-action, the sanity check, the pnpm store cache, the optional turbo cache
(`turbo-cache-key` names the entries a job restores, `turbo-cache-save: "true"`
marks the job that also saves, ADR-0062) and `pnpm install --frozen-lockfile`
(`install: "false"` for the dependency-free lanes). `cache: "false"` turns off
every cache the action restores, mise's own included; the three jobs of
`publish.yml` pass it (ADR-0062). `deploy-prod` restores no cache either and
keeps its own inline `mise-action` with `cache: false`. The sanity check lives
in two places only: this action, where a poisoned cache restore can leave broken shims, and
`deploy-prod.yml`'s `migrate`, the one inline job whose run on the wrong Node
could change production's schema. An inline job that restores nothing carries
no copy of it.

**The `scripts/` leg runs in two lanes.** The default is the PR lane: a test
whose subject script CI runs (a workflow, a root or workspace `package.json`
script), or that reads the repository's tracked content as its subject, is in
`pnpm test` by being written. Only the tests enumerated in the ledger
`scripts/test-lanes.mjs` — the loop instruments, git and agent hooks and
worktree recipes whose subject runs only on a maintainer's machine, and whose
real-tree reads stay on that harness surface — run in the harness lane
instead: the `harness` job of `.github/workflows/ci.yml` on PRs touching the
harness scripts or the surfaces those suites read,
`.github/workflows/harness-tests.yml` by hand, and locally `just test-harness`.
No schedule starts the lane: a red that no listed path reaches shows on the next
PR that runs the suites. The lane is not a required context by name. The
required `check` waits for the job, as it waits for `vrt` (ADR-0227), so a red
on a PR that ran it cannot merge. The job starts on every PR, because a required
check that waits for a job that never starts blocks the merge (ADR-0078). It
first reads the diff against the base's side of the merge commit, where its step
lists the paths, and it installs and runs nothing more when none of them
changed. A diff it cannot read runs the suites. The ledger is the rule's only
home; a name listed there with no file behind it fails the runner.

**Each lane run owns one temp directory.** The runner makes a parent under its
own temp root, hands it to `node --test` as `TMPDIR` and removes it when the
run ends, green or red. A green run that left anything in that parent fails,
naming what was left: a test file removes the temp directories it makes, and
running the lane is what checks it. Reading the files for a removal call is
not that check — on 2026-11-23, of 23 files that spelled no removal 7 left
nothing, and 3 files that spelled one left directories behind. The check
reads the run's own parent and nothing else, since the shared temp root holds
other checkouts' runs (ADR-0045), so it sees what a test left under its
`os.tmpdir()` and not what a test wrote to a path of its own choosing. A
parent whose runner was killed is removed by the next run, by its name, once
that runner's process is gone.

**The runner stops git's automatic maintenance under both lanes.** It hands
`node --test` `maintenance.auto=false` as a `GIT_CONFIG_COUNT` pair
(`gitFixtureEnv` of `@matchwire/harness/git-fixture-env`), appended after the
pairs already in the environment, so the setting reaches a suite's own git,
the script it spawns and that script's git. `commit`, `fetch`, `merge`,
`rebase` and `am` end by starting `git maintenance run --auto`, and from
git 2.54 that child repacks, detached, a repository holding two loose objects
under `objects/17/`: the fixture's next write then lands in a directory being
deleted, and the lane's own leftover check can meet the same process. Whether
a fixture crosses that threshold turns on the hash of one file, and the red
names none of this. A suite that drops the `GIT_` variables on purpose spells
the setting as a `-c` option; the vitest lanes are outside the runner and
carry no such setting. The pair does not cross a push into a local
repository: git drops it for the `git-receive-pack` it starts there, which
still ends by starting the same child in the repository pushed to.

**`check-rest` checks out at the default depth, not the full history.** No
step of that lane reads the repository's own history: the AGENTS.md byte gate
(`agents:check`) reads only the file's text, and the suites that run `git log`
or `git show` do so over fixture repositories of their own.

## Alternatives considered

- **Keep the suites and shorten them** — rejected: their premise (a test
  reading YAML by identity) is what makes every legitimate edit red; a shorter
  identity pin is the same tax at a smaller size.
- **Move the shell blocks out of the workflows into tested scripts** — the
  right shape for a loop worth testing (the automerge loop is already
  `automerge-gate.mjs` + `automerge-stack.mjs`, both kept with their tests);
  not done here for the remaining inline blocks, which have been stable.
- **A reusable workflow instead of a composite action** — rejected: the lanes
  differ after setup (services, build filters), and a composite step keeps
  each lane's own job shape and required-context name.

## Consequences

- `pnpm test`'s `scripts/` leg drops the suites that dominated it; the
  workflows lose ~350 duplicated lines; `AGENTS.md` §Boundaries shrinks to the
  rules.
- The PR lane's `scripts/` leg drops from a 437 s single-file sum
  (72 files) to 174 s over the 49 files measured at draft (the lane's own
  test, unmeasured, joins them), and its wall clock moves
  from the `watch-pr` bound (169 s) to the `control-byte-scan` bound (32 s
  alone; ≈58 s derived at 3-way file parallelism) — figures measured locally
  on 12 cores at draft time, before splitting the lanes. The two prose pins in
  `watch-pr.test.mjs` (the LOOP.md/ADR-0087 exit-is-the-signal sentence and
  the whole-tree ban sweep) retire as this ADR's class.
- The harness lane's 23 files were read one by one against this
  ADR's rule. Seven identity pins (the watcher's source read as a set of lines,
  a `process.exit(` count, its import closure, banned spellings, a fixture array
  restated as a literal) and five prose pins (the wording of LOOP.md, the
  skills, ADR-0150, ADR-0074 and a justfile recipe's guard) retired; every
  behaviour test stayed. `watch-pr.mjs` gained `--budget-polls N` — a budget by
  count beside the one by clock, same `budget-expired` line and exit 5 — so the
  three arms that hold a watch to its budget count polls instead of racing a
  wall clock (the team had widened the 0.05–0.1 minute budgets under load), and
  the tests' poll interval went 50 → 10 ms. The team measured the same
  12-core Mac before and after the poll budget and test changes. Running
  `watch-pr.test.mjs` alone took 116.2 s → 70.9 s (132 → 126 tests).
  The whole lane took 122.8 s → 82.4 s (398 → 387).
  The deletions themselves bought ≈2 s; the rest of the time is the behaviour
  tests' own process spawns, which this ADR's rule does not touch — the file
  split that would reach under 60 s is filed separately.
- That split merged: `watch-pr.test.mjs` (126 tests) became
  `watch-pr.test.mjs` (86, the watcher's own behaviour) and
  `watch-pr-stack.test.mjs` (40: the approval-label convention and the stack,
  self and CI holds), with the helpers both need in `watch-pr-fixtures.mjs`;
  `HARNESS_TESTS` grew to 24 names. For this comparison the same 12-core
  Mac had a load average of 4–7. The single file took 77.6 s. The two
  files took 45.4 s together (45.5 s and 34.9 s solo). The split kept
  every test.
- The PR lane's seven remaining workflow-reading files (31 tests,
  plus the four ADR prose pins sharing `renovate-liveness.test.mjs`) were read
  one by one. Thirteen identity pins (action SHAs, the runner label, checkout's
  `persist-credentials`, step shape and order, `on:` and `needs:` spellings, a
  CLI pin held equal across two workflows, an `ops/` directory's absence), six
  identity clauses inside otherwise-kept tests, and six prose pins (ADR-0006,
  ADR-0192, ADR-0193, AGENTS.md and `specs/_template.md`) retired; every
  behaviour test stayed, and the five files whose `.github/workflows` mentions
  are fixture strings or comments (`automerge-stack`, `repaint-cancelled`,
  `retitle-pr`, `stack-hold`, `update-model-ledger`) are untouched. **Thirteen
  tests stay as this ADR's exceptions**, in two classes (counted by clause as
  read then, with the current exceptions listed by title in the ledger).
  Shared anchors (4) — a
  spelling the wire format compels on BOTH sides, kept only where reading it
  from one place was measured and found dearer than the pin: the Renovate
  author anchor against `renovate-ai-merge.yml`'s jq (the `find` job has no
  checkout, so a script-read constant costs that unattended job two steps), the
  probe cron against `renovate.json`'s calibrated window (the only derivation
  that joins the two files), the query the probe's shell sends, bound once to
  the script's own `--query`, and the repair lanes' `CANDIDATE_DIR`
  (`renovate-ai-fix`, `renovate-lockfile-fix`). Negative pins on a safety
  property (9) — an ABSENCE whose loss turns the instrument silently green,
  with no zizmor or actionlint equivalent: the liveness probe's `-R "$REPO"`
  (a literal measures a foreign dashboard forever green), its
  `github.repository` derivation and no-literal sweep (a spelled owner answers
  `[]` after a rename, ADR-0193 §3), its no-pull-request/no-filter sweep over
  every `run:`, `uses:`, `with:` and `env:` (a word list; beside it, a
  credential may be spelled only in the shell step's own `env:`, and no job
  grants `pull-requests` — an action that takes `github.token` by its
  action.yml default leaves no spelling in the workflow, so that door is the
  permissions' and review's), and its empty top-level permissions with every
  job read-only, no job calling a reusable workflow or forwarding secrets; the repair
  lanes' PAT-for-the-push and read-only token (a `GITHUB_TOKEN` push starts no
  CI, ADR-0207/0208) and their same-repo condition (`.github/zizmor.yml`
  silences `dangerous-triggers` for these files, among others, so nothing else
  reads it); `deploy-prod.yml` filing no public issue (ADR-0115); and the product llms
  corpus carrying no internal Sentry vocabulary (ADR-0042). The rule these
  encoded then: a negative pin was allowed only for a property that fails silently
  green, and a shared anchor only when the one-place read was measured and
  rejected. The team then reviewed the PR lane's remaining ADR prose pins
  (`automerge-gate.test.mjs`'s ADR-0007 pins, `deploy-preview.test.mjs`'s ADR
  reads).
- Those thirteen tests (seven in `automerge-gate.test.mjs`, six in
  `deploy-preview.test.mjs`) were read one by one and every one is a prose
  pin on an ADR body — positive sentence pins, bold-heading pins, negative
  word lists, a mention count, and the scatter/reversal/append mutants that
  only prove those pins can go red — so all thirteen retired with their
  helpers (`adr()`, `PROSE_PINS`, `NEGATIVE_PINS`, `ROLLUP_QUERY`,
  `CLAIM_HEADINGS`) and no exception was added: `# tests` 49 → 42 and
  10 → 4, the 46 behaviour and wiring tests kept under their own names, and
  ADR-0007/0087/0150 unchanged (a reviewer reads them, ADR-0220's Decision).
  The rule of that time, restated for ADR text: a negative pin on an ADR's
  wording was not a negative pin on a safety property — what it guarded was
  what the document said, and no instrument turned silently green when the
  wording changed. The wider definition of a negative pin replaced that rule;
  the behaviour those sentences describe is measured by the gate's own
  behaviour tests (the ones that spawn `automerge-gate.mjs`).
- One exception joined the negative-pin class, taking the
  enumeration to fourteen: `db-migrate-journals.test.mjs` reads
  `deploy-prod.yml` through the YAML parser and asserts that no `run:` in any
  job migrates one journal package directly (`--filter @matchwire/db
db:migrate` or `--filter @matchwire/ee db:migrate`, the spelling the root
  script uses), that `rc-verify` and `migrate` each hold exactly one step
  running the root `pnpm run db:migrate`, and that the `migrate` step's own
  `run:` keeps the `PROD_DATABASE_URL` fail-loud guard ahead of the script,
  read as `run:` content. The property fails silently green:
  prod runs no pre-deploy container migrate (ADR-0035), so this workflow is the
  only path that applies prod's journals, and a per-package filter there
  succeeds while skipping every other journal — prod ran core's journal alone
  from the day EE got its own journal until this unit, with no red anywhere
  until the first query would have hit a missing table. zizmor and actionlint
  have no equivalent. The count is the negative pin's companion, not an
  identity pin: a sweep over a job with no migrate step at all passes over
  nothing, so the test also asserts that the deploy path exists, by `run:`
  content only — never by step name, order or line number, the shape this ADR
  retired. The same test already pinned `railway:predeploy` and
  `compose.yaml`'s `migrate` service (neither a workflow); `deploy-prod.yml`
  was the one deploy path it did not read.
- One exception joined the negative-pin class, taking the
  enumeration to fifteen, and it reverses one retirement above:
  `workflow-artifact-retention.test.mjs` returns as a single YAML-parser read.
  Every `actions/upload-artifact` step in `.github/workflows` and
  `.github/actions` must carry a literal `retention-days` of at most 14, and a
  file may exceed that only through a ledger row in the test naming its
  reader (today `harness-tests.yml` at 30 for ADR-0223's checkpoints and
  `claude-review.yml` at 90 so that later reviews can reuse the original
  PASS receipt). Each row must still cover an upload that exceeds the cap.
  The test fails if it finds no such upload. The workflow itself still
  passes when a missing `retention-days` inherits the repository's 90 days and nothing
  turns red until the month's included Actions storage is gone, when every PR's
  upload step and the review receipt fail together, which stopped every merge
  on 2026-10-18. Steps are selected by `uses:` alone, never by name,
  order or line.
- The lane's trigger list holds no ADR path, because no suite in the
  lane reads an ADR. Two instruments said so over the lane's 34 files (657
  tests) on 2026-11-18. A preload recording every path the lane's Node
  processes hand to `node:fs` — shown first to record a planted read of this
  directory, from an ESM import and from a child process — logged 179,063
  reads inside the checkout across 909 processes and none under
  `docs/decisions`; and the lane was green, all 657, with that directory moved
  out of the checkout, which also covers working-tree reads by child processes
  the preload does not see. The
  eleven lane suites that spell the directory's name do so in comments, failure
  messages and the expected output of the tool under test. A test that reads an
  ADR reads the repository's tracked content as its subject, so by the rule
  above it belongs to the PR lane, which runs on every PR. A PR
  that edits only ADRs therefore runs none of the lane's suites; such PRs were
  15 of the 45 PRs merged between 2026-11-16 and 2026-11-18 (Renovate and
  release PRs excluded), and their 17 successful runs of the job cost 59.4
  runner-minutes. The residue is a future lane
  suite that reads an ADR against the rule: an ADR-only PR would not run it,
  and its red would show on the next PR that runs the job.
- The lane's suites that judge the public tree moved to the PR lane,
  because no trigger path covered what they judged. The team repeated the file access trace
  from 2026-11-18 on 2026-11-21. Six suites read files outside the trigger list,
  and each read that could be changed in place was changed to see whether a
  test turns red. Six did:
  the boundary prose in thirteen READMEs and policy files,
  `.env.example` with the development README, `lefthook.yml`'s `ee-pin`
  hook and `.gitignore` (four tests of `ee-dev.test.mjs`), and the root
  `package.json` check chain and the real `apps/` and `packages/` trees
  (two suites that walked the real tree). A PR
  editing only those files started no `Harness tests` job, so its red waited
  for the nightly run; of the 74 ordinary PRs merged between 2026-11-17 and
  2026-11-20, 56 touched no trigger path and 10 of those touched one of these
  files. The two tree-walking suites left the ledger whole — their time was the
  real-tree walk either way — and the four tests became
  `ee-dev-public-surface.test.mjs`: 25 tests, about five seconds of test time
  on the 4-vCPU runner, now on every PR (the boundary-prose one was later
  retired as a watch on a name that had left the tree). The ledger holds 32 names (on a
  maintainer's Mac 632 tests against the PR lane's 1,793; 657 and 1,768
  before, the same names in all — CI counts five fewer in the lane, where the
  APM consumer test skips without `uvx`), and its own test refused those
  three back. On the tree after the move the preload logged 28,092 distinct
  reads (one line per process, function and path) across 896 processes. What
  the lane read off the list it borrows without judging: the root
  `packageManager` value copied into fixtures, and whether a root
  `harness.config.mjs` exists (both sorted by reading the code, not by
  changing the file). The one exception was `.agents/`, which `apm-package.test.mjs`
  judged but `ci.yml`'s `agents:check` held equal to its source on every PR.
  The team retired that test when it moved the source to `harness/`.
  The eighth trigger path is `mise.toml`. A PR that changes the pnpm
  version or the Node major changes what runs every suite in the lane.
  At the time of the review, four PRs had updated the pnpm pin from
  10.34.4 through 11.5.3, 11.8.0 and 11.9.0 to 11.25.0. Each updated
  `mise.toml` and the root `packageManager` together, so the one path
  stands for both. The root `package.json` and `pnpm-lock.yaml` stay off the list, by
  count. The 14 days from 2026-11-08 to 2026-11-22 were read over the 388
  squash commits on `main` (303 ordinary, 82 release, 3 Renovate) and every
  Renovate PR, open or closed, with a `CI` run in the period. A PR counts when
  its diff touches the file and none of the seven paths the list held; a job
  counts once per distinct head SHA of that PR's `CI` runs, cancelled runs
  included, so the figures are a ceiling; a job is 2.8 minutes, the mean of
  the 40 latest successful `pull_request` runs of the job between 2026-11-15
  and 2026-11-22 (median 2.6, range 2.0 to 4.7). The runners were down on
  11-08 and 11-09, so the weekly figures read low. Adding `mise.toml` starts
  the job for 1 PR and 2 pushes, about 6 minutes, about 3 a week;
  `pnpm-lock.yaml` for 18 PRs and 44 pushes, about 122 minutes, about 61 a
  week; the root `package.json` for 85 PRs and 182 pushes, about 506 minutes,
  about 253 a week; all three for 101 PRs and 220 pushes, about 612 minutes,
  about 306 a week. Of the root manifest's 182 pushes, 174 went to release
  PRs, which change the one `version` line, and no ordinary PR touched it
  without also touching a listed path; of the lockfile's 44, 29 went to
  Renovate PRs not yet merged. In the 28 days from 2026-10-25 to 2026-11-21
  the 03:17 UTC schedule started the job 28 times: 25 succeeded, 3 were
  cancelled between 11-07 and 11-09 while the runners were down, none failed
  and none was re-run, while 15 PRs touching `pnpm-lock.yaml` and no listed
  path merged. Neither the pnpm version nor the Node major moved in those
  days, so a red
  caused by a tool's version has not been observed, and none was provoked:
  whether the lane turns red on a pnpm bump is untested. The residue is accepted:
  a Node patch starts no lane job, because it moves with no file changing
  while `mise.toml` pins the major; a red from it shows on the next PR that
  runs the job, and the lockfile joins the list the first time a red is traced
  to it.
- The line reaches the whole repository and the exceptions became
  one ledger. Between 2026-09-07 and 2026-11-25 the tests under `scripts/`
  and `packages/harness` grew from 32.0 to 74.7 thousand lines while the
  procedure that asks for pins still asked for them on any text. An audit
  counted about 4,751 lines in 47 files whose subject is a workflow, a
  document or git history, about 3,196 of them written after 2026-09-07, so
  the returned kind is under a tenth of the growth; the rest is behaviour
  tests of the harness scripts. The maintainer extended the line to the five
  places the Decision names on 2026-11-27 (question 5 of the test reduction review): a negative
  pin and a shared anchor stay and join this record, every other text pin
  retires, and a pin with no replacement stayed by the rule of that time. The
  ledger was built by reading, not by breaking: about 240 candidate pairs in the findings of the
  thirteen retirement issues covering scripts, the harness, evaluations,
  prompts, documentation, backend tests and browser tests were
  read against the two types, one reader per area, with about one row in ten
  read again, and the tests an ADR names as a workflow's guard were added to
  the same reading. Reading leans toward keeping, so a wrong type costs a
  retirement, never a guard. The fifteen exceptions above, counted by clause,
  are 21 titles; 45 titles joined, 66 in all — a negative pin in 58 rows, a
  shared anchor in 10 (two rows carry both); an Only guard row joined only
  from a retirement. The first Only guard covered `agent-views.test.mjs`.
  In `docs/domain-conventions.md` it checked the Domain conventions
  heading and the reference to ADR-0003. In `docs/product-canon.md` it
  checked the Product canon heading and the reference to `AGENTS.md`.
  The team retired that test on 2026-12-01. No current row has this type.
  Eight pairs the readers could not type by reading — two readers disagreed on
  prettier's cache scope, and the rest turn on behaviour reading cannot
  settle, such as whether zizmor flags a `secrets.*` in a `run:` — stay off
  the ledger, as do the pairs read as neither type, including
  the automerge group test that ADR-0007 names (a broken
  group shows as a cancelled run); the retirement procedure covers pins outside the ledger.
- Whether anyone would notice the break decides between a row and a
  retirement. A reading of the script tests and the harness tests on 2026-12-25
  found more than eighty text pins outside the table, most of them with no
  other guard. The rule then asked for an Only guard row for each, and such a
  row names the behaviour test that will replace the pin. Nobody planned those
  tests, so the rule changed. No check compares the table with the titles of
  the tests, because that check would be one more pin on text.
- A workflow edit is reviewed against the ADRs it cites rather than repaired
  against a pin; `.github/zizmor.yml` and `.github/actionlint.yaml` remain the
  machine gates for workflow files.
- ADR-0220 superseded the proposal to pin the link between `--json`
  and `--jq` during candidate selection in the retired
  `automerge-workflow.test.mjs`.
  A separate change moved the auto-merge loop out of the workflow and
  into a tested script. The broader proposal covered the remaining inline
  shell commands as well.
- The Renovate advisory on majors and the two Renovate repair lanes
  retired with their workflows, and the seven ledger rows that read those
  workflows left the table with them: the author anchor's identity with the
  advisory's jq, and each repair lane's same-repo condition, push token and
  candidate directory. The original review counted thirteen exceptions by clause
  before these workflows retired.
- No schedule starts the lane. The `17 3 * * *` schedule had
  started the job since the PR and harness lanes split. Its purpose was to
  catch failures even when no change touched a trigger path. From
  2026-10-16 to 2026-12-15 it started the job 60 times. Of those runs,
  57 succeeded, 3 were cancelled between 11-07 and 11-09 while the
  runners were down, and none failed. In the 14 days from 2026-12-02 to
  2026-12-15, PRs started the same job 242 times, at least twice every day:
  231 succeeded, 6 were cancelled and 5 failed, each on a branch not yet
  merged, so the PR row stopped the merge. The residue is the three cases
  above: a Node patch, a PR that changes only `pnpm-lock.yaml`, and an
  ADR-only PR once a lane suite reads an ADR. A red from any of them shows on
  the next PR that runs the job, which is less than a day later at that rate;
  none of the 60 scheduled runs turned red on one. The maintainer accepted
  fixing such a red when it shows (2026-12-12). To bring the schedule back,
  restore the `17 3 * * *` line in `on.schedule` and the
  `github.event.schedule == '17 3 * * *'` clause in the job's `if`.
