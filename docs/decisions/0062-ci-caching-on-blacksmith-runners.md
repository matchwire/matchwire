# 0062 — CI caching on Blacksmith runners

Status: Accepted (2026-07-02)

## Context

CI runs on Blacksmith runners (`blacksmith-2vcpu-ubuntu-2404`, ADR-0040)
and the `check` job re-does the same work on every run: `pnpm install
--frozen-lockfile` re-downloads the store, and turbo (`typecheck`, `build`,
`test`) starts from a cold local cache, so unchanged packages are rebuilt and
retested from scratch. Baseline before this ADR (job total ~44–50 s): install
~6–8 s, typecheck ~15–18 s, build ~9–12 s, test ~4 s. The repo is small today,
but every dependency and package added grows exactly these steps, and the same
install cost is duplicated in `eval.yml`. On Blacksmith's runners the upstream
cache actions (`actions/cache`, `actions/cache/restore`, `actions/cache/save`)
reach Blacksmith's colocated cache storage with no change to the workflow, and
on GitHub-hosted runners the same steps reach GitHub's cache service, so a
runner switch leaves the cache steps as they are. Blacksmith's fork of those
actions (`useblacksmith/cache`) is archived and unmaintained, and Blacksmith's
documentation recommends the upstream actions. `actions/*` passes the
repository's Actions allowlist as GitHub-owned, SHA-pinned per ADR-0040.

## Decision

Cache two rebuildable stores with the upstream cache actions. Both go
through the one setup action every lane calls (ADR-0220), with `actions/cache`
where a job saves and `actions/cache/restore` where it only restores;
prettier's cache is not carried between runs (the third item below says why):

- **pnpm store** — a step resolves the real path at runtime
  (`pnpm store path --silent`, since the location depends on the mise-managed
  pnpm on the runner) into `$GITHUB_ENV`, then caches it keyed on
  `pnpm-store-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}` with a
  `pnpm-store-${{ runner.os }}-` prefix fallback, so a lockfile change still
  restores the previous store and only downloads the delta.
- **turbo local cache** — `.turbo`, saved by the jobs that run tasks no other
  job runs and restored by every job that passes `turbo-cache-key`, so
  unchanged turbo tasks (`typecheck`, `build`, `test`, `test:int`) become cache
  hits. The setup action (ADR-0220) takes the prefix to restore
  from (`turbo-cache-key`) and whether the job also saves
  (`turbo-cache-save`, off unless a job asks). No job takes a result from
  turbo's remote cache, which `turbo.json` turns off (below). These are the
  turbo results that each job can read:

  | Jobs                                                       | What they read                                                                                                          |
  | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
  | `check-rest`, `check-backend`, `db-int`                    | `.turbo` entries of their own pull request, its base branch and `main`; these three also save, except on the release PR |
  | `vrt`, both jobs of `e2e.yml`, `mutation.yml`              | the same entries; they save nothing                                                                                     |
  | `db-int` on the daily run, `eval.yml`, `harness-tests.yml` | nothing stored                                                                                                          |
  | `publish.yml`, `deploy-prod.yml`                           | nothing stored, and each `turbo run` in these files also passes `--force`                                               |
  | the image builds of `docker.yml`                           | no `.turbo`; they reuse Docker layers, which this rule does not cover (below)                                           |

  The rules:
  - **A job saves only when it runs cacheable tasks no other job runs.** Today
    those are the two lanes `check` runs as (ADR-0227) and the one job
    `db-int` (ADR-0056), on `main` runs and on the runs of every pull request
    but the release PR (next rule): `check-rest` runs every `typecheck` and
    `build` task and every `test` task but the backend's, and saves
    `turbo-own-<OS>-<versions>-<sha>` when it ends (`own` and the versions
    each have a rule of their own below), and `check-backend` runs the backend's `test` tasks
    and saves under `turbo-check-backend`; `db-int` runs the `test:int`
    tasks of db, jobs, rag, mcp, web and backend and saves under `turbo-db-int`.
    A lane's test entries are what
    let a pull request that moves no test input replay its tests instead of
    running them. The condition that decides who saves is
    one `if` in the setup action.
  - **The release PR saves no turbo entry.** That `if` is false on the branch
    `release-please--branches--main--components--matchwire`, so the lanes
    there restore only, and what they find is `main`'s newest entry.
    release-please rebuilds the release PR's head on each new commit of `main`
    whose CI is green (ADR-0041), and that CI run has just saved an entry which
    holds every result the head can replay. A run looks in its own pull
    request's scope before `main`'s, so an entry that an earlier head of the
    release PR saved would win over it, although it lacks what `main` has
    merged since. Of the 47 CI runs of the release PR from 2026-12-27 to
    12-29 whose keys carry `own` (below), the 35 that restored `main`'s entry ran `check-rest` in 159 to 297 s.
    The 12 that restored an entry of the release PR include eight that took 563
    to 828 s, and four times the step that lands the release gave up after its
    ten minutes while `check-rest` still ran. A re-run of the same head
    gives up the results of its first attempt and starts from `main`'s entry
    again.
  - **Every other job that asks for the turbo cache restores only**, from the
    prefix of a job that runs all of its tasks, and saves
    nothing. `vrt`, the two `e2e.yml` jobs and `mutation.yml` ask turbo for `build` alone
    (Playwright tests run outside turbo, and `mutate` is `cache: false`), and
    every one of those task hashes is one `check-rest` computes on the same
    commit, so an entry of their own would hold a subset of that lane's. They restore the exact key first — a re-run
    finds the entry `check-rest` saved for the same commit, except on the
    release PR — and fall back to the newest plain `turbo-own-` entry of their
    OS and versions their run can read (below), which on a first run is one an earlier run saved, since
    these jobs start beside the lanes. A restore that finds
    nothing does not fail the job; turbo then runs every task.
  - **The jobs of `publish.yml` restore nothing.** A release is installed and
    built in the job that publishes it, from the tagged commit. The three
    jobs pass `cache: "false"` to the setup action, which then restores and
    saves neither the pnpm store nor `.turbo` nor mise's own tool cache. The
    two jobs that build also run turbo with `--force`, a second lock beside
    the remote cache's switch in `turbo.json` (below). The dry run
    does the same as the tag's job, so a pull request walks the path before a
    release depends on it. The cost is the download of the tools and the
    packages and about 35 to 40 s of build in each run. Any value of the input
    but `true`, in any letter case, turns the caches off, so a misspelled one
    costs time and restores nothing.
  - **Two jobs that save never share a prefix.** When more than one job saves,
    each job carries its own prefix: two jobs
    saving one key race, and the later one is refused with
    `Cache entry already exists`. A prefix other than `turbo` restores its
    own entries first and falls back to the plain `turbo-own-` ones, so
    `check-backend` with no entry of its own yet starts from `check-rest`'s
    builds.
  - **The integration suites run once a day whatever their hash says.**
    `ci.yml` has a daily schedule, and on it the `db-int` job sets
    `TURBO_FORCE`, so every task executes whatever a cache would answer, and
    asks for no turbo cache, so nothing is restored or saved. With the remote
    cache off (below), asking for no turbo cache already leaves nothing to
    replay; `TURBO_FORCE` is a second lock. On every
    other run the value is `false`, which turbo 2.10.12 reads as no force: a
    pull-request run with it printed 104 cache hits. A suite that
    reads a file its task does not hash replays a green that file could have
    ended; the guard below holds the reads a test file spells, and this run
    ends what the guard cannot see within a day. A red job of it is a line of
    `main-reds` like any other scheduled run's. `vrt` is skipped on it, and
    the `check` lanes, which carry no condition, replay `main`'s entry.
  - **A run reads its own branch's entries and the branches above it.**
    Blacksmith documents that it keeps each entry to the branch or tag that
    saved it (the dashboard's branch protection for the Actions cache is on)
    and reads by GitHub's rule: a pull request run reads its own scope
    (`refs/pull/<n>/merge`), its base branch and the default branch; a `main`
    run reads `main` only. A pull request run's entry is there for that pull
    request's next push, whose lanes and restore-only jobs then start from
    the pull request's own lineage. The release PR saves no entry (above). A
    pull request's first push has nothing of its own and reads `main`'s newest
    entry. Where that holds for `main`, a `main` run never reads a pull request's entry, so after a squash `main`
    re-runs the tasks the pull request touched rather than replaying them:
    up to about eight minutes more on `main`'s `check` per merge is expected,
    and after a release only the release lanes below. `main` runs are outside CI duration (ADR-0257), but the
    next pull request reads `main`'s entry that much later. An entry a pull
    request's run saved is kept to that pull request, so an upper layer of a
    stack does not read the layer below's results either: it starts from
    `main`'s entry and runs what the layers changed.
    Counted on the pull request that moved the cache steps to the upstream
    actions (#6116, 2026-11-16). Its first push found nothing in any job:
    the pnpm store, turbo and Playwright keys the fork had saved under the
    same names were not readable from the upstream action, and turbo
    missed in all 11 jobs that restore it. Its third push, the first after
    its own `check` had saved, restored turbo in all 11 jobs that restore
    it, from the pull request's own entry (`turbo-Linux-23598edb…`, the merge
    commit of the pull request's head `4b1c3d5b1` onto `main`'s
    `4df749442`), and `check` went from 14:35 cold to 3:51 at 103 of 106
    tasks cached (its own elapsed notice; 14:41 and 3:57 job start to
    completion). No other branch held an upstream entry then, so that
    count shows a pull request reading its own lineage, not yet a refusal
    of another's. The refusal was counted on 2026-12-04. The 44 jobs of
    `main`'s four push runs 47151154544, 47159599415, 47166000126 and
    47237007834 all restored a key saved on a `main` commit (respectively
    `b1c51347d`; `3f6a8546c`, and `c5021af15` in `check-tests` and
    `check-backend`; `5ef0822fb`; `4b40aba44`). In 47159599415,
    `check-static` started at 2026-12-03T17:12:06Z and read the
    `3f6a8546c` entry that `main`'s run 47151154544 had saved by 16:34:06Z,
    not the newer
    `turbo-Linux-node22.23.5-pnpm11.25.0-77ef83612…` that the second push
    of pull request #6888 (run 47154904939) had saved at 16:55:36Z, which a
    newest-first prefix match would otherwise have taken. The 33 jobs of the
    pull request runs 47234728233, 47154904939 and 47146079740 read only
    `main`'s key (`4b40aba44`) or the merge commit of the same pull
    request's previous push onto `main` (`98d3e2a6d`, `f13e731dd`). Only
    `ci.yml`, on `push` to `main` and on `pull_request`, writes a turbo
    entry. A `main` run seen restoring a pull request's key still sends this
    rule back to the maintainer (Alternatives considered).
  - **A key carries `own`.** `.turbo` holds whatever turbo wrote there,
    results it had fetched from a remote cache included, and a save carries
    them on to later runs. `own`, right after the prefix, marks an entry that
    was filled with the remote cache off, so it holds only results that its
    own lineage computed. The key and both fallbacks of the two turbo steps
    carry it, so an entry without it is never restored.
    `scripts/turbo-cache-toolchain-key.test.mjs` holds the shape. The keys
    quoted in the counts above are from before it.
  - **An entry never crosses a Node or pnpm version.** A step of the setup
    action asks the tools the job runs (`node --version`, `pnpm --version`)
    and writes the answer right after the OS into the key and both fallbacks
    of the two turbo steps: `turbo-own-Linux-node22.23.5-pnpm11.25.0-<sha>`, and
    `turbo-check-backend-own-Linux-node22.23.5-pnpm11.25.0-<sha>` for a lane with a
    prefix of its own. A `-` inside a version is written `_` and a `-` closes
    the value, so no version is a prefix of another. A job whose versions no
    saved entry carries restores nothing, and turbo runs every task. A tool
    that answers no version fails the step rather than writing a key without
    one, and the step runs only in a job that asks for the turbo cache, under
    the condition both turbo steps open with: a job that restores no `.turbo`
    does not depend on it. `scripts/turbo-cache-toolchain-key.test.mjs` holds both halves: it
    reads the action through the YAML parser, and it runs the step against a
    `node` and a `pnpm` that only answer a version and compares the keys by
    prefix, the way the cache does. It also walks every workflow and
    composite action: the setup action's two steps are the only ones that
    carry `.turbo`, so no other route restores an entry without the versions.

    The key carries the versions because the task hashes do not. Turbo's
    global hash holds `engines` from the root `package.json`, but neither the
    Node that runs turbo nor `mise.toml`. Counted with
    `turbo run build typecheck test test:release --dry=json` (turbo 2.10.12,
    2026-11-22) over the 63 tasks that have a script: turbo run under Node
    24.12.0 instead of 22.23.1 moves no hash; the `pnpm` line of `mise.toml`
    together with `packageManager`, which is what a pnpm bump changes, moves
    four (the three `test:release` tasks that hash the root `package.json`
    and the one `test` that declares `mise.toml`); `engines.node` moves all 63. Without the versions in the key, a pull request that raises a tool
    replays what the previous version ran and its `check` is green on
    results no job produced under the new one; only the integration suites are
    re-run on a schedule (above), so any other replayed result stands until
    that task's own inputs move.

    The versions are asked rather than read from `mise.toml` because the file
    pins Node to a major and the patch moves with no file changing: with the
    file's last commit on 2026-09-05, the jobs printed v22.23.2 on
    2026-09-08, v22.23.3 on 09-25, v22.23.4 on 10-25 and v22.23.5 on 11-16.

    What it costs: the first run under a new version is cold in all three
    lanes. A fully cold `check` takes about 10 to 12 minutes (lanes of 330 to
    722 s on #6167 and #6168, 18.4 and 24.2 minutes from push to the last
    job), against about 7 to 10 when the backend tests run and about 2 when
    everything replays. A pull request that raises a version is cold on its
    first push and reads its own entry from the second; after it merges,
    `main` is cold once, and every pull request pushed before that `main` run
    has saved is cold too. The `pnpm` line moved four times in five months and
    CI's Node three times in ten weeks — about twice a month, a few pull
    requests each time.

    The limit: a checkout's own `.turbo` has no such key. After Node or pnpm
    is switched on a machine, `pnpm check` there can replay results the
    previous version produced (`turbo run <task> --force` runs them again).
    The verdict that judges a merge is CI's.

  Measured on 2026-11-15 on the 4-vCPU runners, over 117 jobs before this
  shape (every turbo job saving under a prefix of its own): no job restored
  nothing; `check` hit 94 to 106 of 106 tasks on pull request runs (median 98)
  and took 188 to 248 s at 106 hits against 399 to 581 s at 96 to 98; the
  other jobs hit all of their 8 to 19 `build` tasks or missed one. One push
  saved nine entries, about 0.31 GB together (`check` 73 to 80 MB, the e2e
  jobs 71 to 89 MB each, the rest 1 to 40 MB); with one job saving it was one
  entry of about 0.08 GB. As three lanes (#6125, 2026-11-16, run 43842954294) one push saves three
  entries, 33.2, 33.6 and 32.8 MB (`check-static`, `check-tests`,
  `check-backend`), about 0.10 GB together on a lineage one day old (the
  `main` entry the run started from was 28.4 MB); each lane's entry carries the builds
  it restored beside what it ran, so the three grow with the lineage toward
  three times the single entry, about 0.24 GB. With two lanes,
  a push saves two entries, and `check-rest`'s plain one carries
  what `check-static`'s and `check-tests`' carried separately. The estimated
  growth from about 235 MB to about 440 MB had yet to be measured on
  the combined lane. A save took 1.4 to 2.0 s and a restore 0.4 to 1.0 s.
  On the upstream actions (#6116, 2026-11-16) a turbo restore that hit took
  0.33 to 0.41 s, a pnpm store restore 1.9 to 3.0 s (2.0 s on the fork the
  same day) and a Playwright restore 1.0 to 1.3 s; a restore that found
  nothing took 0.27 to 0.64 s; `check`'s turbo save took 1.1 s, and the first
  pnpm store and Playwright saves 2.8 and 2.1 s.
  `.turbo` is saved as restored plus what the run added, so an entry of one
  lineage only grows; nothing in the tree prunes it. Blacksmith documents
  25 GB a week free per repository and eviction of entries not read for seven
  days, oldest first; neither its documentation nor its price list says
  whether writes beyond 25 GB are evicted or billed.

- **prettier's cache is not carried between runs.** From #6226
  (2026-11-17) until the cache steps were removed in #7332, `check-rest` restored the record prettier keeps of
  the Markdown and YAML files it found formatted, in the step before
  `pnpm format:check`, and a `main` run that passed the gate saved it in the
  step after. Then, over twelve pull request runs on the 4-vCPU runner, `format:check` took 73 to 188 s (median 85 s) with no record, and on
  the reference machine under load 252 s with no record against 9 to 15 s with
  one. Once #7305 left `specs/archive/` out of what prettier reads, the
  same step took 11.2 s with no record and 3.3 s with one, so the two steps
  bought about 8 s a run, on the shorter of `check`'s two lanes
  (`check-backend` is the longer, ADR-0227). Removing both steps also removed the
  only step of a `check` lane that carried a condition: every lane step but
  the last report now carries none (`scripts/workflow-check-lanes.test.mjs`).
  Every run now formats every file it reads from no record, so no record
  written elsewhere is believed. The root scripts keep `--cache` for the local
  run alone, at prettier's default location and comparing by content, its
  default (ADR-0227).

A cache hit only verifies a gate if the gate's inputs are honest, so:

- **A task that reads files outside its package declares them in `inputs`.**
  Several `test` tasks carry repo-wide sweep gates that walk `apps/` +
  `packages/` (and `prd/` + `specs/`) from inside one package — the DB-external
  erasure registry (ADR-0092), the choke-write sweep (ADR-0101), the EE schema
  discipline (ADR-0037), telemetry wiring (ADR-0020), the retired-vocabulary
  sweeps — plus gates that read the brand masters or the canonical contracts,
  and, in a task of their own, the release-please root version. Turbo hashes a task from its own package by
  default, so those gates were blind to the very trees they police: a PR could
  add a violation in `apps/web`, get a cache hit on `@matchwire/db#test`, and
  merge unchecked (observed twice — an undeclared DB-external store writer
  merged this way and surfaced later on an unrelated branch, and three additive
  notification kinds merged without the catalog rows the ATS recipe's gate
  requires, because `@matchwire/docs#test` declares no workspace dependency at
  all and so could never be moved by anything outside itself). Each such package
  now declares the trees it reads in `test.inputs` with `$TURBO_ROOT$` globs
  (Package Configuration, as with the web build's `env`). These tasks become
  near-permanent cache misses — correct, since their result genuinely depends
  on the whole repo. The widest of them is the fan-out's wall clock itself:
  `@matchwire/backend#test` runs 10 to 14 minutes cold on the 4-vCPU runner
  (603 s and 701 s on the cold `check` runs 41526752117 and 41609946347,
  808 s on the release PR's run 41613174958), and the whole of it was one
  file, `src/quality-diagnosis-producer.test.ts` (287 cases in 693.76 s on
  one fork), which neither the fork count nor turbo's `concurrency` could
  shorten. Splitting that file into three let its four real-time cases
  overlap (ADR-0178). ADR-0227 budgets the job from that lane. The
  producer's native CLI cases were later deleted along with the prepare
  mode they tested. The figures above are what they cost then.
  An explicit glob does not read `.gitignore`. `$TURBO_DEFAULT$` hashes what
  git tracks or would track, but `$TURBO_ROOT$/apps/**/*.ts` hashes every file
  of that extension on disk — a package's `dist` type files, the web app's
  `.react-router/types`, a mutation sandbox, a real file inside
  `node_modules`. The three tasks that glob the whole of `apps/` and
  `packages/` (`@matchwire/observability#test`, `@matchwire/db#test`,
  `@matchwire/mcp#test`) therefore took their hash from whatever an earlier
  command had left in the tree: a `.ts` file planted in each of 17
  git-ignored places entered all three input lists and moved all three
  hashes, and a much-used checkout carried 207 ignored files in each (145
  under `apps/web/.react-router`, 48 `dist` type files, the rest Next's and
  fumadocs' output). So a repo-wide glob comes with negations,
  `!$TURBO_ROOT$/**/<name>/**`: the directory names build and report output
  lives under (`node_modules`, `build`, `dist`, `coverage`, `.next`, `.turbo`,
  `.react-router`), and what a tool of this repository writes as TypeScript —
  `.source` (fumadocs), `dist-types` (the web app's declaration build),
  `.stryker-tmp` (Stryker's sandbox) and the file `next-env.d.ts`. With them the same 17 files move no
  hash, the three input lists are file for file what they were (4006, 3856
  and 3467), and an edit to a tracked file under either layer still moves all
  three. A generated file a test reads on purpose is not globbed in: the task
  names the build that writes it in `dependsOn` (the next rule), and that
  build's hash folds into the task's. The hash is then a fact of the
  declaration, not of the order of a job's steps. `check-rest` runs the
  three after `typecheck`, `build` and the payload check, and that order
  moves no hash: on 2026-12-13 a dry run of the 57 `test` and `test:release`
  tasks other than the backend's, taken on a tree with no build output and
  again after `pnpm typecheck`, `pnpm build` and `pnpm payload:check` had
  written 44 git-ignored paths, gave every task the same hash.
  Before the negations it would not have. From 2026-11-16 to 2026-12-13 the
  tests ran in a job of their own, `check-tests`, which hashed the three
  before anything in it had built; that is why pull requests without
  TypeScript (#6232, #6239, #6250) replayed all three while the gap stood,
  and why nothing went red to say so. A sweep leaves the same names alone by reading them from the
  negations themselves: each of the three packages holds `src/testing/generated-names.ts`, which opens the package's
  own `turbo.json` when a test calls it and returns the directory names and
  the file names its `test` task negates from the root, refusing a root
  negation of any other shape. What such a walker reads and what its task
  hashes are then one list, and a name added to the three `turbo.json` files
  reaches it without an edit. A walker that carries a list of its own reads
  what the task does not hash as soon as the two differ: pruned by the first
  seven names alone, fifteen sweeps read a `.ts` file carrying a retired word
  planted under `apps/docs/.source`, `apps/web/dist-types`, a package's
  `.stryker-tmp` and as `apps/docs/next-env.d.ts`, and one went red while
  every hash stood still. The module is one
  text in three packages, held equal by the guard, because the three share
  no test-only dependency and a workspace package for it would add a build
  edge under every one of them. Only test files import it — a built package
  sits beside no `turbo.json` — so a walk a package exports takes the names
  as an argument. Every test of the three tasks that walks from the root
  calls the module and asks both sets, a directory's name before it descends
  and a file's before it reads, but four whose walk meets no generated file:
  two that list their own package's `src`, one that lists the locale
  catalogs, one that walks the docs content and `prd/` for prose. The guard
  holds the four as a closed table, each with that sentence, and reads the
  rest for a name bound to what the module returns with `.directories.has`
  and `.files.has` called on it — the shape of the program, not where the
  calls stand in the walk, nor that the function called is the module's. The names themselves are then written in the
  three `turbo.json` files and in the guard and nowhere else a walk reads:
  a module under the three packages' `src` that spells two of them, as whole
  strings or inside one regular expression, is a row of a second closed
  table saying what the names are there (a registry layout a test builds, a
  walk of the package's own `.sql`, the module's own test), so a list
  written back into a walker or into a scope filter is red — unless it is
  assembled from parts or held as an object's bare keys, which the reading
  does not see. One limit stands. A negation spelled
  from the root does not reach the package's own default set: an untracked
  file git does not ignore inside the package is hashed whatever directory
  it sits in (`packages/db/dist-types/`, ignored only under `apps/web`, moved
  `@matchwire/db#test`).
  `scripts/turbo-root-inputs.test.mjs` holds the rule by two readings. On the
  real tree, the tasks with a repo-wide input are exactly these three, their
  negations are exactly the recorded names, none of the three hashes a file
  `git check-ignore` reports, no tracked file sits under a negated name, and
  every tracked `.ts`/`.tsx` under the two layers is still hashed. An input
  counts as held to one place only when its literal leading segments from the
  root name one package or one entry outside the two layers; a layer or the
  root as a bare directory, a wildcard where a package would be named and a
  path that climbs above the root are all repo-wide. An input over one named
  package or a subtree of one is outside that
  reading. In a workspace of its own under a temp directory —
  the real root `turbo.json`, the packages by name, the three packages'
  `turbo.json` copied — every name is planted under an app and under a
  package: the three hashes stay, a source edit under each layer moves them,
  and with the negations taken out of the copies every planted file is
  hashed.
  A release commit moves the release lanes and nothing else. The tests whose
  result depends on a file the release commit writes are `*.release.test.ts`
  files, run by a `test:release` task in the three packages that have them,
  through a `vitest.release.config.ts` that spreads the unit lanes' floor;
  each package's unit lane excludes them by the same name. They are of two
  kinds. The ones whose result depends on the release version: the release
  each service names to Sentry and Langfuse, and the version the MCP
  handshake reports (ADR-0073). And the ones whose result depends on the
  prose of such a file beside its version line: `docker/.env.example` is an
  `extra-files` entry, rewritten in every release commit, and it is also
  operator copy the retired founding claims once regressed in, so the sweep
  of that one file for those claims is a release test of `@matchwire/mcp`,
  beside the unit lane's sweep of the carriers no release writes, with the
  claims and the matcher held once for both. `test:release` is the one cached task that hashes a file
  release-please writes — the root `package.json`, its own manifest and
  changelog, and the `extra-files` of `release-please-config.json` — and no
  task depends on it, so nothing takes its hash. It waits for its own
  package's `test`, so the two lanes never share the runner, and every line
  that runs `turbo run test` (the root `test` script, `check-rest`,
  `check-backend`) names `test:release` beside it: the pins run on every pull
  request, the release PR included. A unit test that reads the root manifest
  is red in `scripts/turbo-root-inputs.test.mjs`, because `test` no longer
  hashes it; the same file holds the three parts above from one dry run —
  no cached task but `test:release` hashes a file release-please writes,
  none of those files is a global input, and no task waits for a
  `test:release`.
  `turbo run build typecheck test test:release --dry=json` with and without
  the diff of release 30.218.8 (`e4df7366c`: `.release-please-manifest.json`,
  `CHANGELOG.md`, `docker/.env.example`, `docker/compose.yaml` and the root
  `package.json`, plus `packages/mcp/release-version.json` as release-please
  writes it) moves 3 of the 63 tasks that have a script:

  | task                              | why it runs                                                                                                                                                                               |
  | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `@matchwire/mcp#test:release`     | the root manifest and `release-version.json`: the file's value, the handshake and the built bundle in a registry layout; and `docker/.env.example`, swept for the retired founding claims |
  | `@matchwire/backend#test:release` | the root manifest (`instrument.release.test.ts` pins the release tag)                                                                                                                     |
  | `@matchwire/web#test:release`     | the root manifest (`instrument.server.release.test.ts` pins the release tag)                                                                                                              |

  Turbo folds the hash of every task named in `dependsOn` (`^build`) into
  the dependent task's hash, so a miss propagates down the package graph:
  the same `--dry=json` on a one-comment change to
  `packages/mcp/src/version.ts` moves 14 tasks — mcp's own four, backend's
  build, typecheck, test and release lane, `@matchwire/web-e2e`'s typecheck
  and test, web's test and release lane, and the `db` and `observability`
  test tasks that declare `packages/**`. That propagation is why
  `@matchwire/mcp`'s build carries no version: the package reads
  `release-version.json`, a file at its own root that release-please writes
  in the release commit, when it loads (ADR-0073), and its `build`,
  `typecheck` and `test` leave that file out of their inputs. A version
  embedded in dist would make mcp's build an input of every release, and the
  backend's build, type check and unit lane with it; left out of the build's
  inputs instead, a build replayed from a cache would name the previous
  release. `@matchwire/web#build` hits on a release commit
  without declaring the root manifest, honestly: `vite.config.ts` reads the
  Sentry release name only when `MW_SENTRY_SOURCEMAPS` adds the plugin, and
  `check` runs without that variable. The release PR's `check`, and `main`'s run
  on the release commit after it — which reads `main`'s entries only and so
  runs again whatever the release PR ran — therefore run the three release
  lanes and replay the rest: the two instrument files took 12 to 41 s (web)
  and 5 to 14 s (backend) inside their unit lanes on the 4-vCPU runner, and
  mcp's lane is two files beside its already-built dist.

- **A `build` hashes what its tool reads.** A task without `inputs` hashes
  every file of its package, and `^build` folds a build's hash into every
  dependent's build, type check and tests. So one line added to
  `packages/jobs/README.md` moved 17 of the 63 tasks that have a script, one
  to `packages/schema/README.md` 40, and one to a test file of
  `packages/observability` 26 — `@matchwire/backend#test` and
  `@matchwire/web#test` among them each time — for an edit that changes no
  `dist`: with a line added to the README and a type error written into a test
  file, `tsup` in `packages/cache` and `packages/edition` exits 0 and writes
  byte for byte the same files, while the package's `tsc --noEmit` exits 2.
  The root `build` therefore declares `$TURBO_DEFAULT$` with three negations,
  `!**/*.md`, `!**/*.test.*` and `!Dockerfile`: the package as git sees it,
  less its Markdown, its test files and the Dockerfile at its root. That is
  what the
  two entry tools read — `tsup` (the fifteen libraries and `apps/backend`) and
  `tsc -p tsconfig.build.json` (`packages/harness`) compile the source their
  entries reach and read their own configuration, and a published package's
  README is packed from the checkout at publish, not from `dist`. A build
  whose tool reads those files hashes its whole package instead, and says so
  in its own `turbo.json` with `["$TURBO_DEFAULT$"]`: `apps/docs`, where
  `next build` type-checks the test files under `scripts/` and reads Markdown
  as content. `apps/web` leaves the three kinds out by its stylesheet's word,
  not by its tool's. Tailwind walks the package for class names and reads a
  file of any name: a class written into a test file, into `README.md` or
  into a `Dockerfile` at the app's root came out in the built stylesheet each
  time, and the stylesheet built without the app's test files and README was
  15 rules shorter, none of them spelled by a product module. So
  `app/app.css` carries three `@source not` lines — `../**/*.test.*`,
  `../**/*.md` and `../Dockerfile` — and `apps/web/turbo.json` writes the
  three negations out itself, one beside each line, where it could have
  inherited the root's: a fourth negation added at the root must not reach a
  build whose walk still reads that kind, which would replay a stale
  stylesheet. With the lines in place the build of the whole tree is byte for
  byte the build of the tree with those files deleted, and a class planted in
  a file of each kind reaches nothing under `build/`. Neither app has a
  dependent, so neither starts a chain: what the web app's declaration saves
  is its own build, about 30 s on a pull request that edits only its test
  files or prose, and its tests and type check run again there, as they
  should. A package that declares
  `inputs` for its `build` replaces the root's, so `packages/mcp` repeats the
  three negations beside its own. A package without a build script
  (`packages/evals`, `apps/web-e2e`) has the task all the same, and the hash
  its dependents take from it leaves the same three kinds out. The declaration
  is by exclusion on purpose: a file it fails to name costs a run nobody
  needed, where a list of what to include would replay a stale `dist` for each
  file it forgot.

  `typecheck` and `test` keep every file. The type check is what reads a test
  file — no build ever did, so a test-file edit that moved the build guarded
  nothing — and a package's tests read its prose (two of the backend's read
  `src/testing/README.md`). One file leaves a `test`: the backend's unit lane
  negates its `Dockerfile`, which no module of the backend names in a string;
  the image guards under `scripts/` read it outside turbo. The backend's type
  check and release lane still hash it through the root tasks' default: two
  short lanes on the rare pull request that edits it alone, which is cheaper
  than restating both tasks' inputs in the package. The edge to a dependency
  does not carry that dependency's test files or prose, so a test that reads
  one by path declares it: `@matchwire/jobs#test` pins the digest of a db test
  file and names it in its own `turbo.json`. The guard that traces what a test
  reads outside its package counts a dependency's file as hashed through the
  edge only when the dependency's build hashes every tracked file at or under
  the path, and resolves a path the way a module specifier resolves — without
  its extension, or by `.js` for a TypeScript source — which is how
  `@matchwire/web#test` came to name `scripts/verify-crawler-policy.ts`, the
  module its robots test imports.

  The same dry runs with the declaration in place:

  | one line added to                                 | tasks moved before | after | what still moves                                                                                                                     |
  | ------------------------------------------------- | ------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------ |
  | `packages/jobs/README.md`                         | 17                 | 2     | the package's `test` and `typecheck`                                                                                                 |
  | `packages/schema/README.md`                       | 40                 | 2     | the package's `test` and `typecheck`                                                                                                 |
  | `packages/db/README.md`                           | 23                 | 2     | the package's `test` and `typecheck`                                                                                                 |
  | `packages/observability/src/lane-latency.test.ts` | 26                 | 5     | the package's `test` and `typecheck`, the other two lanes that glob every `.ts`, and `mcp#test:release`, which waits for one of them |
  | `apps/backend/README.md`                          | 6                  | 3     | the backend's `test`, `test:release` and `typecheck`                                                                                 |
  | `apps/backend/Dockerfile`                         | 6                  | 2     | the backend's `test:release` and `typecheck`                                                                                         |
  | `packages/jobs/src/index.ts`                      | 19                 | 19    | the build and everything after it, as before                                                                                         |
  | `packages/schema/src/index.ts`                    | 41                 | 41    | the build and everything after it, as before                                                                                         |
  | `packages/vc/src/testing/fixtures.ts`             | 27                 | 27    | the same: `src/testing/` holds build entries and no `*.test.*` name, so it stays an input                                            |

  What this saves is runner time, not the minutes from a push to the last job:
  `e2e` and `vrt` finish last and run on a README-only pull request too.

  `scripts/turbo-root-inputs.test.mjs` holds the rule by three readings, each
  of a result rather than of how a declaration is spelled. From the real
  tree's dry run: the one build whose hashed files include Markdown, a test
  file or its package's `Dockerfile` is `@matchwire/docs#build`; every other build hashes every other tracked file of
  its package (`release-version.json` in `packages/mcp` aside), and the
  package's `typecheck` and `test` still hash what the build left out. From
  the real tree's source: what `pnpm run build` runs in a package whose build
  is narrow — the `build` script and any `prebuild` or `postbuild` around it —
  is `tsup` or `tsc -p tsconfig.build.json` and nothing else, or, for
  `apps/web` alone, `react-router build && pnpm run build:types` with
  `build:types` being `tsc -p tsconfig.types.json` and no hook around it; a tsup config is the `tsup` import and one `defineConfig` call over an object literal, or over an arrow function returning one, with one `entry`, an array of literal paths to files the build hashes, and no
  option outside a recorded list of nine, so a glob, a computed list, a hook,
  a loader, a plugin, a directory to copy, or a config assembled by assignment
  or through a wrapper is refused rather than read; the files TypeScript
  itself resolves from `tsconfig.build.json` include none the build leaves
  out; for the web app the same holds of `tsconfig.types.json`, no module
  that is not a test file hands Vite a pattern, by which Vite would read
  every file the pattern matches — `import.meta.glob`, or a dynamic
  `import()` or a `new URL(…, import.meta.url)` whose path is a template
  with a hole (a sum or a `.concat()` in its place is refused with it, though
  Vite expands neither) — a specifier with a query or a fragment
  (`./NOTES.md?raw`) is read there as the file it names, and `public/`,
  which Vite copies whole, holds no Markdown and no test file; and no module of such a package, one without a build script included,
  spells a string whose last segments are the end of the path of a left-out
  file of the package, or a path that leaves the package for the Markdown or a
  test file of another one. Six modules that spell such a name without reading
  the file are a recorded table (three of `packages/harness` are handed a
  directory and name its `README.md`; the occupation merge script of
  `packages/db` writes the three reports it names). No module of the backend,
  test files included, spells `Dockerfile` in a string. In a workspace of its
  own under a temp directory, with the real dependency edges and committed as
  a repository: an edit to the prose of two packages that have dependents
  moves exactly their own `typecheck`, `test` and `test:release`; an edit to
  their test files moves those and the three lanes that glob every `.ts`; an
  edit to the backend's `Dockerfile` moves its `typecheck` and `test:release`;
  the same three edits made to `apps/web` move its own `typecheck`, `test`
  and `test:release` and not its build, and a source edit there moves its
  build;
  a source edit moves the builds and every task that waits for them. The
  workspace copies the real `turbo.json` files, so a declaration taken out of
  the tree turns the first three edits red there.

  The web app's half of the pair is read by Tailwind itself:
  `apps/web/app-css-sources.test.ts` hands `app/app.css` as it is on disk to
  a Tailwind build over a small app of its own, in which every file spells
  one class no other does. No class of a Markdown file, a test file of any
  lane or the root `Dockerfile` is written, the class of every other file is
  — `.mdx`, `Dockerfile.dev` and a `Dockerfile` below the root among them —
  and under a stylesheet without the lines all of them are.

  Five limits stand. The module reader reads strings: a file name, or a path
  out of the package, assembled from parts; a file met by walking a directory;
  a path spelled from the repository's root or from the working directory; and
  a specifier carrying a query (outside `apps/web`) are not strings it resolves; the pattern
  reader reads a path assembled where it is passed, not one assembled into a
  name first and handed on, which Vite does not expand either, and a
  specifier spelled through the web app's `@/` alias is not resolved to the
  file it names (no module spells one); and the tsup
  reader reads option names, not the expressions that are their values. A test
  that walks a dependency's directory is held to hashing some file under it,
  not every file the walk reads. The readings hold `build`, and `typecheck`
  and `test` of the packages whose build is narrow; a `test` of `apps/docs`, or a `test:release`, that negated its own test files or prose
  would not be seen, nor would a `typecheck` there that negated its prose; a
  test file the compiler reads and the `typecheck` negated is caught by the
  reading below. The web app's three lines name files under `apps/web`: a
  directory an EE module adds to the walk (`styleSources`) is read whole, its
  test files and prose included, and no task of this repository hashes that
  directory either way. And turbo reads a package's default inputs
  from git only inside a repository: in a plain directory it walks the files,
  and a task whose `inputs` pair `$TURBO_DEFAULT$` with a negation then hashes
  what `.gitignore` names (a one-package workspace on turbo 2.10.12: a planted
  `dist` file entered `build` and not `test`, and neither once the directory
  was committed). The fixtures are therefore repositories.

  A negation inside a tree a test walks is the same rule from the reader's
  side, and it is paired with the walk the way the web app's build is paired
  with its stylesheet. The web app's LLM seam guard
  (`apps/web/app/rewrite-seam-guard.test.ts`) walks `packages/mcp/src`, a
  package the app does not depend on, so `@matchwire/web#test` declares the
  tree. Declared whole, an edit to one of that tree's 121 test files moved 9
  of the 84 tasks, the web app's `test` and `test:release` among them, though
  every reading the guard makes of the tree is about production modules and
  dropped the test files after opening them. The walk now opens no file whose
  name carries `.test.`, and the task's inputs carry
  `!$TURBO_ROOT$/packages/mcp/src/**/*.test.*`: the same edit moves 7 tasks
  and neither of the web app's, and an edit to a module or to a helper under
  `testing/` still moves both. The guard that reads a test's path expressions
  cannot hold this pair — it takes a directory as wired in once any file
  under it is hashed, so it stays green if the walk goes back to opening test
  files — and so each side has a reading of its own. The guard's test file
  pins that the tree it read holds no `.test.` name, and runs in the task
  whose hash the file itself moves. `scripts/turbo-root-inputs.test.mjs`
  holds the declaration: on the real tree's dry run the task hashes every
  tracked file under the tree whose name does not carry `.test.` and none
  whose name does, the task negates nothing else outside its package, and the
  web app's test files that reach the tree — it, a path under it or a
  directory above it short of the repository's root — are a closed table of
  one; in
  a workspace of its own, an edit to test files under the tree moves no task
  of the web app, an edit to a module or a `testing/` helper moves its test;
  the workspace copies the web app's own `turbo.json`, so the negation taken
  out of it turns the test file edit red. One limit
  stands: the pair is held for this tree alone. Which files a walk visits is
  not something a reader of strings can say, so any other directory a test
  walks keeps the reading above — some file under it is hashed — and a
  negation added inside one would not be seen. The table names who reads
  this tree, not whether a second reader opens test files; that is asked when
  the table is edited. A test that binds the repository's root is outside
  the table; where such a test may sit is the next rule. Inside the guard's
  own file the walker leaves the
  tree's test files out wherever it is called from, so a second walk through
  it opens none either; a read written past the walker — a second
  `readdirSync`, or a test file opened by name through a path assembled from
  parts — is not seen by either reading. And the two sides agree on a file's
  name: a directory whose own name carried `.test.` would be left out of the
  hash whole and walked all the same, which the real tree's reading reports
  once a file under one is tracked.

  A test that walks from the repository's root sits in a task that hashes the
  repository's source. The guard above takes the root as wired in once the
  task hashes any one file outside its package, so a test that lists `apps/`
  and `packages/` from a task that declares a few of their trees stays green
  under it, and turbo replays the test over an edit to the rest. The three
  tasks that glob both layers hash every tracked `.ts` and `.tsx` there, so a
  sweep over every app's and package's source belongs to one of them, beside
  the gate it guards: the walk that pins who calls the outreach draft's
  writer lives in `packages/db/src`, with the writer and the two other caller
  sets of that package. `scripts/turbo-root-inputs.test.mjs` holds the place
  by a closed table: every test file that binds the root or a layer
  (`apps`, `packages`) and spells a listing call (`readdirSync`, `readdir`,
  `opendirSync`, `opendir`, `globSync`, `glob`) is a row, read from the real
  tree and pinned from both sides. A row in one of the three tasks carries a
  marker. A row anywhere else carries a sentence saying where its walk stays
  and what hashes that, so a new walk placed outside the three is red until
  someone has read it; seven rows carry one today, and none of the seven
  walks out of its task's hash. The table says who lists, and the sentence is
  the reading of what a listing opens: that is read when the row is written,
  not by the guard. Three limits stand. A walk made through a helper module
  the test imports is not a listing call in the test file, and a root bound
  by an idiom the resolver does not read is not a binding, so neither is a
  row; nor is a listing spelled any other way than the six calls — one
  imported under another name, or a `git ls-files` run in a child process.
  And a file a test opens by name is not this table's.

  A test that reads a file of the repository by name spells the name inside
  the call that opens it, or holds its list of names against its own task's
  declaration. The guard above resolves the strings inside a `join` or
  `resolve` call in a test file, so a name spelled there is held: the file
  must be among the task's hashed inputs. A name held in a list and joined
  onto the root where the list is walked resolves the root alone, and a read
  made inside a module the test imports is not read at all, since the guard
  reads test files; either way turbo replays the test over an edit to the
  file. A test that needs one of those two shapes therefore reads its own
  package's `turbo.json` and asserts that the inputs named from the root are
  exactly the files its list names — red when the list gains a file the
  declaration lacks, and red when the declaration names a file no list does.
  `@matchwire/evals#test` is held that way: its inputs are the paths the
  quality purpose catalog names as related, and
  `packages/evals/src/test-task-inputs.test.ts` holds the declaration equal
  to that list. The package's own `turbo.json` is hashed with
  the package, so an edit to either side re-runs the test. Widening the
  resolver was measured instead and left: reading every string of a
  root-binding test file that names a tracked file turned red on nine reads in
  the tree, of which three were real, and following a test's relative imports
  into its package turned red on fourteen, of which one was. The MCP sweep of the
  hand-authored product descriptions takes the first form: each of its four
  carriers is spelled inside its own call, so the guard holds all four in
  `@matchwire/mcp#test`. Two limits stand. The evals test holds the list it
  knows, so a read by name added to a helper outside that list is seen by
  neither it nor the guard. And nothing finds a test that takes one of the
  two shapes without holding its list: the rule is applied where a test is
  written or edited, and a list whose files a task happens to hash today
  stays green until one of them leaves the declaration.

  Inside the three tasks the repo-wide hash is of two kinds of file, `.ts`
  and `.tsx`. A walk there that reads `.json` reads it under trees it names,
  and the task's own inputs hash each of those trees whole — by a glob in its
  `turbo.json` or as part of its own package, not through a dependency's
  build, whose inputs follow another rule. The MCP sweep for the retired
  evaluation-request message reads `.json` under the locale catalogs
  (`apps/web/app/locales`, by key path as well as by text, since a catalog
  nests its keys) and the two contract directories (`packages/mcp/contracts`,
  `packages/schema/contracts`), and `@matchwire/mcp#test` names all three; it
  does not read the `.json` of the rest of the repository — manifests,
  fixtures, goldens, the docs app's generated copies — where that wording has
  no home, and widening the task to every `.json` would hash whatever git
  ignores under the same glob. The guard holds the pair by a second closed
  table: every row of the three tasks whose source spells `.json` is listed
  with the trees its `.json` reads stay under, or with none where the
  spelling is not a read (a file name held as a banned word, an extension a
  generator draws). It is read from the real tree and pinned from both sides,
  so a walker that starts spelling `.json` is red until its trees are
  written; and for each tree, some `.json` is tracked under it and the task's
  own inputs hash every one. Two limits stand. A row's trees are the reading
  of whoever wrote it: the guard holds that the trees are hashed, not that
  the test stays inside them — the sweep's own test pins its tree list and
  plants files outside it. And a walk that reads a kind of file other than
  `.ts`, `.tsx` and `.json` is not picked up by this table.

  A type check is held to the same rule by what its compiler reads.
  `tsc --noEmit` follows a relative import wherever it leads, and a file it
  reaches outside the package moves the `typecheck` hash only if that task,
  a task it waits for or the global inputs hash it. `@matchwire/web-e2e`
  waits for no task of the web app and reads three of its files — the
  production server's start contract (`helpers/quality-browser-owner.ts`)
  and the ja `decisions` and `availability` catalogs (two specs); with none
  of them an input, a type error made in each left `tsc --noEmit` at exit 2
  and `turbo run typecheck --filter=@matchwire/web-e2e` at exit 0, a cache
  hit on the hash of the tree before the edit. `@matchwire/docs` and
  `@matchwire/web` each read one file their `test` declared and their
  `typecheck` did not (`packages/schema/src/boundary/indexnow.ts`,
  `scripts/verify-crawler-policy.ts`). Each `typecheck.inputs` names its
  files one by one: a glob over the web app's source would re-run web-e2e's
  type check on most web pull requests, and a name that falls behind is
  reported by the reading below.
  `scripts/turbo-root-inputs.test.mjs` sets two results side by side for
  every package with a `typecheck` script, and reads no declaration's
  spelling: the files of the TypeScript program built from the package's
  `tsconfig.json` — built, never checked — and the files the dry run lists
  for the task, for every task it waits for directly or through another, and
  for the global inputs. A tracked file in the first and not in the second is
  red, by package and path — a file of the package its own `typecheck.inputs`
  left out as much as one outside it; a file reached only through another
  file outside the package is in the program like any other. The same test
  holds each `typecheck` script to end in `tsc --noEmit`, the project the
  reading builds. Over the 21 packages the reading found those
  five files and no other. Building the 21 programs is the cost: about 40 s
  of the test file on a loaded laptop, in `check-rest`, which is not the
  job a pull request waits for (ADR-0227). Five limits stand. On a tree
  without `dist` an import of a dependency does not resolve, and a file read
  only through its declarations is not in the program; `check-rest` builds
  first. An untracked file is not the reading's: a `dist` belongs to the
  next rule, `node_modules` to the lockfile. The program holds source files,
  so a `package.json` or a `tsconfig.json` the compiler consults to configure
  the program or to resolve an import is not counted; every package extends
  the root `tsconfig.base.json` alone, a global input. What a script runs
  before its `tsc --noEmit` (`react-router typegen`, `fumadocs-mdx`) is not
  read. And the reading names files, not the part of a file a result depends
  on.

- **A task names every build it reads in `dependsOn`.** `^build` orders the
  builds of a package's own workspace dependencies and nothing else. Two
  reads fall outside the package graph: another package's source run by
  relative path — the `@matchwire/web-e2e` helper tests import
  `apps/backend/src/testing/*`, that source imports `@matchwire/mcp` from
  its dist, and web-e2e depends on neither package — and a package's own
  `dist/` (`@matchwire/observability`'s built scrub hooks,
  `@matchwire/mcp`'s built bundle). A lane with such a read and `^build`
  alone is green wherever a `pnpm build` ran first — `pnpm check`, CI — and
  red on a tree without dist, where `pnpm test` straight after
  `pnpm install` fails for a reason no diff explains
  (`turbo run test --filter=@matchwire/web-e2e` there: two files,
  `ERR_MODULE_NOT_FOUND … @matchwire/mcp/dist/tool-error-envelope.js`). So
  the package's `turbo.json` names the build beside `^build`:
  `@matchwire/web-e2e`'s `test` and `typecheck` name
  `@matchwire/backend#build`, whose own `^build` orders mcp, and
  observability's `test` and mcp's `test:release` name their own `build`.
  Naming the
  task also folds its hash into the dependent's, and the backend's build
  hashes its source without its test files and prose (the rule above), so
  the web-e2e helper lane re-runs whenever a backend module moves: the
  helpers' import closure, static and dynamic, is 37 backend modules — none a
  test file, none reading a test file, the backend's Markdown or its
  `Dockerfile` — and `test.inputs` lists the 10 a test file spells directly,
  which is as far as the inputs guard below traces. The
  root `test` keeps `^build` alone — two packages read their own dist, and
  a root-level `build` would put `react-router build` and `next build` in
  front of every `turbo run test`. `scripts/turbo-root-inputs.test.mjs`
  pins the declarations from both sides, read back from the dry run's
  `dependencies` — these four, and each release lane's wait for its own
  package's `test`: a declaration that goes missing fails, and so does a
  `test`, `test:release` or `typecheck` task that names a task without a
  recorded read; a
  package-level `dependsOn` replaces the root's, so the same test holds
  every such task to still carry `^build`. It pins declarations and does
  not find a new reader. The instrument for that
  is a sweep: for each package, delete every `dist`, build only
  `turbo run build --filter=<P>^...`, and run that package's `test` script
  outside turbo. Over the 20 packages with a `test` script it found these
  three lanes and no other.

- **The root `package.json` depends on no workspace package.** Turbo folds
  every internal dependency of the root manifest into the global hash
  (`globalCacheInputs.hashOfInternalDependencies`) and offers no setting to
  leave one out. Measured on turbo 2.10.12 with the lockfile re-resolved for
  each form: a `workspace:` range in the root's `devDependencies` is the one
  that enters the hash; `link:packages/harness`, `file:packages/harness` and a
  `peerDependencies` `workspace:` range all leave it empty, because turbo
  then sees no root dependency at all — the package appears in neither the
  internal nor the external hash. That is not a way out, although it works (a `link:` range keeps the
  symlink and the 26 bin shims at the root under a real install): the root
  manifest would declare a dependency pnpm installs and turbo cannot see, and the one
  thing the dependency bought (a bin shim at the root) is not worth modelling
  the graph in two different ways. While
  `@matchwire/harness` was a root devDependency — there only so `pnpm exec
mw-<name>` resolved at the root, since the root has no turbo task — a
  commit touching one file under `packages/harness/src/` moved that hash and
  re-hashed all 63 tasks of `turbo run build typecheck test` (21 packages × 3;
  measured on PR #5840 against its parent), so every PR that touched the
  harness ran `check` cold, and so did the next round of every other PR after
  such a merge. With the dependency removed, `hashOfInternalDependencies` is
  empty on both sides, and what the same commit moves is decided by the
  package graph: while `@matchwire/backend` and `@matchwire/evals` still
  depended on the harness (one import each, backend's through evals as well)
  it moved 12 tasks — the package's own three and those of backend, evals and
  `@matchwire/web-e2e`, which depends on evals — and cutting backend's
  dependency alone left 12, evals' alone 7, both 3, the harness's own.
  So the root manifest declares no `workspace:` range and no product
  workspace package depends on `@matchwire/harness`
  (`scripts/turbo-root-inputs.test.mjs` pins both the root and the packages;
  a pure contract both sides need is copied, its wire format pinned by
  spelling on each side, ADR-0250); this repository's own
  root scripts, `justfile`, workflows, hooks and skills run a member by path
  (`node packages/harness/src/<name>.mjs` — pnpm links a package's bin shims
  only into its dependents' `node_modules/.bin`, and the tree has none), and
  `pnpm exec mw-<name>` stays the consumer's form (ADR-0250), where the
  package is a registry dependency whose pin moves the global hash only when
  the lockfile moves it.

Two related options are decided **against**:

- **`turbo run --affected` in the merge gate — rejected.** With a restored
  `.turbo` cache, unaffected tasks are cache hits anyway, so the speedup
  largely duplicates what the cache already gives. But `--affected` changes
  _what the merge gate verifies_: it skips tasks entirely based on the git
  diff against the base branch, which silently narrows `check` whenever an
  input is not modeled in the task graph (root configs, env, generated
  files). Correctness of the merge gate wins over speed; a cache hit still
  verifies the hash chain, a skipped task verifies nothing. The one row that
  does select by the diff is `mutation.yml` (ADR-0045), through its own
  change set (`scripts/mutation-affected.mjs`) handed to turbo as one
  `--filter` per package rather than `--affected`: it verifies a single
  package's measurement rather than the merge, its inputs are the package
  tree as its Stryker sandbox receives it, what the package's own lockfile
  importer resolves and two root files
  declared as `globalDependencies`, and its row stays green on a PR that
  reaches no package — a skip there reproduces a score `main` already
  carries instead of narrowing a gate.
- **Turbo remote cache — off.** A green has to come from results that the same
  pull request, its base branch or `main` computed. The entries of
  `actions/cache` are kept to that rule (above), so `.turbo` is the one store
  of turbo results that CI reuses. The image builds of `docker.yml` reuse
  Docker layers, which this rule does not cover (below). The runner supplies a remote cache of its own, so leaving it
  unconfigured does not turn it off. `turbo.json` does, with
  `"remoteCache": { "enabled": false }`: it covers every turbo command at the
  root, in every workflow, and where the runner supplies a remote cache turbo
  then prints `Remote caching disabled (in configuration)`. Tried with turbo 2.11.14
  against a local cache server: with the line, no request for a result reached
  the server under `TURBO_CACHE=local:rw`, under
  `TURBO_CACHE=local:rw,remote:rw` with `TURBO_FORCE`, under
  `--cache=local:rw,remote:rw` or under `--force`; without it, a plain build
  read and wrote the server and `--force` still wrote it. Another root file
  (`--root-turbo-json`) or turbo's own config file can turn the cache on
  again, and nothing here uses either.

  Where a replayed result would matter most, the command carries a second
  lock: `--force` on the builds of `publish.yml` and `deploy-prod.yml`, and
  `TURBO_FORCE` on the daily run. Turbo defines `--force` as reading neither
  the local nor the remote cache. The jobs of `publish.yml` and
  `deploy-prod.yml` run one turbo command each and restore no `.turbo`, so the
  flag costs them nothing, and the log shows it with the command. On the daily
  run each of `db-int`'s turbo commands also builds its dependencies again.

  The line moves no task hash: the 105 tasks of
  `turbo run build typecheck test test:release test:int --dry=json` keep theirs.

Also documented in `turbo.json` (JSONC comments are supported by both turbo
and Biome): root `lint` is deliberately **not** a turbo task — Biome lints the
whole repo in a single fast pass at the root, so per-package orchestration and
caching would only add overhead.

`docker.yml` is untouched: its layer caching is already handled by
`useblacksmith/build-push-action`. A layer can hold what turbo built inside the
image; none of those images is published or deployed from there.

## Alternatives considered

- **Staying on `useblacksmith/cache`** — Blacksmith's fork with the same
  inputs, the documented drop-in when the cache steps were first written. It
  is archived, so nothing in it will be fixed, and its entries crossed
  branches although the dashboard's branch protection was on: other pull
  requests' runs and `main` runs restored keys a pull request run had saved
  (of 72 pull request jobs and 24 `main` jobs read on 2026-11-15, 64 and 23).
- **Saving on `main` runs only** — needs no isolation from the cache, and
  `main`'s `check` costs the same per merge. A pull request's later pushes
  lose their own lineage and read `main`'s entry every time. It is the way
  back if a `main` run is seen restoring a pull request's key.
- **Other ways to give the release PR `main`'s entry** — a longer wait in the
  step that lands the release keeps the slow `check-rest`. The base commit's key as
  the first fallback can still lose to the pull request's own entry.
- **The branch in the key** — has the key's spelling do what the cache's
  branch protection already does; that protection is what this decision relies
  on, and it is what the counts above measure.
- **An inline toolchain block in `publish.yml`**, as `deploy-prod.yml` has —
  needs no input on the setup action, but writes the toolchain
  steps and the sanity check again in three jobs and the install in two. One input keeps one setup.
- **`mise.toml` in `globalDependencies`** — one line, and it reaches a
  checkout's own `.turbo` as well. It reads a file where the version is what
  moves: CI's Node changed three times with no commit to the file. And it
  reads the whole file: a comment or the `tbls` pin, which no cached task
  runs under, makes all 63 tasks cold (three of the seven commits the file
  has taken) and has `mutation.yml` measure every package, 16.7 to 21.0
  minutes (ADR-0045).
- **A hash of the `node` and `pnpm` lines of `mise.toml` in the key** — spares
  the `tbls` line and still misses the patch that moves with no file changing;
  it also needs a reader of those lines in the action, where asking the tools
  is two commands.
- **The versions as a `globalEnv` variable the setup action exports** — puts
  them into every task hash instead of the key. In CI the effect is the
  same, written in two places; on a machine nobody sets the variable, so the
  local cache gains nothing.
- **Node pinned to a patch in `mise.toml`** — turns each patch into a pull
  request, but on its own moves neither a task hash nor the key, and how
  tightly the toolchain is pinned is ADR-0044's decision.
- **Hardcoding the pnpm store path** (`~/.local/share/pnpm/store`) — brittle:
  the effective path depends on the pnpm version/config that mise installs.
  Resolving it with `pnpm store path` costs one trivial step and cannot drift.
- **Caching `node_modules` directly** — faster on exact hits but breaks
  pnpm's store/hardlink model on partial hits and is the pattern pnpm docs
  advise against; caching the store keeps `pnpm install --frozen-lockfile` as
  the single source of truth for layout.
- **`turbo run --affected`** and **remote cache** — see Decision (both decided
  against).
- **Other ways to keep the remote cache out** — `TURBO_CACHE=local:rw` in the
  setup action is overridden by a flag and does not reach `deploy-prod.yml`,
  which has no setup action. `--force` everywhere also gives up a job's own
  `.turbo`. Signed results need the signing key in every job that writes.
  Turning the feature off at the runner's provider is a setting outside the
  repository, so it can support the line in `turbo.json` and not replace it.
- **Carrying vitest's results cache** (`node_modules/.vite/vitest/*/results.json`,
  the per-file durations its scheduler dispatches longest-first) across `check`
  runs in the turbo cache's key shape — tried on the runner and rejected
  . The cache holds no verdict, so it would have sat outside the
  honesty rule above; what rejected it is the order itself: longest-first puts
  every tsx-spawning backend table at the head of the lane together, and on 4
  vCPU that overlap stretched the real-time network cases past their pins and
  bought 18 s of lane time at best. ADR-0178 lists the runs
  in the addendum on longest-first dispatch.

## Consequences

- Warm runs skip dependency downloads and unchanged turbo tasks; the win grows
  with the codebase. A lockfile change or an evicted entry falls back to the
  prefix restore-keys; a new Node or pnpm version finds no turbo entry at all
  and runs one cold `check`.
- `main` and an upper layer of a stack run again the tasks whose results only
  another pull request computed. Counted over 100 push runs of `main` (2026-12-25 to
  27), a long suite runs again in about 28 of them: about 2 minutes more in
  `check-backend`, 5.6 in `check-rest` and 10 in `db-int`, which run side by
  side. A job that restores no `.turbo` builds what it uses each time, which
  takes about 100 s for the largest set, the web app and the backend.
- The turbo cache gains three entries per commit SHA `ci.yml` runs on, one
  from each `check` lane and one from `db-int`, and none from any other job; Blacksmith applies its own eviction,
  and a poisoned-looking or stale cache can always be invalidated by bumping
  the key prefix, which every restoring job follows because it names the same
  prefix.
- `check` semantics are unchanged: every task still runs or hash-verifies —
  nothing is skipped based on diffs. A hash-verify is only as good as the
  declared inputs, which is what `scripts/turbo-root-inputs.test.mjs` guards:
  it resolves every package-escaping path expression in every test file, drops
  the ones a workspace dependency edge already hashes in, and checks each
  surviving target against the files turbo actually hashes (read back from
  `--dry=json`, not compared as glob strings) — so a declaration covering one
  tree a package reads but missing another still fails, naming the file and the
  unhashed target. It also fails a declaration nothing needs. Four limits stand:
  a directory target is satisfied by any hashed file under it; a read the
  resolver cannot trace to a path that exists on disk is ignored rather than
  guessed, so it under-reports rather than inventing requirements; a read made
  inside a module a test imports is not read, since only test files are; and a
  name held in a list and joined onto the root where the list is walked
  resolves the root alone, which any one hashed file outside the package
  satisfies. The last two are held by the test that holds the list, against its
  own task's declaration (above).
- Compare warm runs that restore the pnpm store and turbo cache against
  the cold baseline in the context above. If caching is not measurably
  faster, revert it.
