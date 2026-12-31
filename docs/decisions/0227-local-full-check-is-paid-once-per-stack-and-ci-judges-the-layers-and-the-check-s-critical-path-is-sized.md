# 0227 — Local full check runs once per stack and CI judges the layers, and the check's critical path is sized

Status: Accepted (2026-09-07)

## Context

`pnpm check` is the CI-parity gate (ADR-0062, ADR-0220): CI runs the same
script on every PR, and every layer of a native stack (ADR-0150) is its own PR,
so CI judges a six-layer stack in one parallel wave of about seven minutes.
The local rules had grown a different shape. `unit` step 6 asked for one full
`pnpm check` per layer immediately before its PR opened, step 7 re-ran the
whole gate after every fix and sent every fix back through the
judge, and the judge and the gate were kept off the machine together. A
six-layer unit whose judge went three rounds therefore ran up to eighteen
serial full checks before a single PR existed, and the ledger shows judge
rounds of six, ten and eighteen.

Measured on the reference machine (10 cores), a fresh worktree — turbo shares
its cache across worktrees, so `typecheck` and `build` were already warm:

| stage                                 | fresh worktree | nothing changed |
| ------------------------------------- | -------------- | --------------- |
| lint + the small guards               | ~25s           | ~25s            |
| `format:check` (prettier is the bulk) | 38s            | 38s             |
| `typecheck` / `build`                 | 2s / 26s       | 2s / 26s        |
| `test`: `turbo run test`              | 207s           | 1s              |
| `test`: scripts PR lane               | 71s            | 70s             |
| total                                 | 367s           | ~170s           |

Inside `turbo run test`, `@matchwire/web` alone took 203s of the 207s: every
other lane is done within a minute, and web runs on with the two forks
ADR-0178's uniform cap allows while eight cores idle. The same lane standalone
at full width took 92s. `prettier --check --cache` took 34s cold and 2s warm.

The six-layer chat change (#3668 through #3673) prompted the measurement.
It went from its build claim to its PRs in ten and three-quarter hours and
merged an hour later.
Its PR body records that the per-layer local loop never converged: `main` took
twenty-four release commits during the day, each rebase voided the layer
passes, and the builder ended by running the push gates on the top layer only
and letting CI judge the rest. Another six-layer stack, which retired the
application flow (#3644 through #3649), took eight hours to its PRs by the
same route.

What the lower layers of a stack can break that the top layer's tree cannot
show is small and already covered: the `specs/`-walking gates read a different
`specs/` root per layer, and each layer's own PR runs those too, on that
layer's tree — `ci.yml` has no branch filter on `pull_request`, so a layer
whose base is not `main` gets the same `check` as any other PR; a layer that
uses a definition only a later layer introduces fails `typecheck`, which every
layer runs as a push gate.

## Decision

- **The full local `pnpm check` runs once per series, on the top layer.**
  Its tree holds every layer below. The lower layers run the push gates
  (the checks `review` runs) plus the lanes their diff touched; their own
  PRs' CI is their full check, the `specs/`-walking gates included.
- **Judge rounds run before the full gate, not around it.** A round needs only
  the checks that `review` runs itself to be green. The full gate runs once
  after the judge's last round; a fix that the gate forces goes back
  through the judge as its own small diff, and the gate re-runs whole because
  it is fail-fast. The rule that the judge and the gate do not share the
  machine stays: the judge plants probes in the working tree the gate reads.
- **A stack may open before judgement finishes, held with `do-not-merge`.**
  CI then carries every layer's gates alongside the judge rounds and re-runs
  them on each rebase, so a moving `main` never voids a local pass; the hold
  comes off when the last round is reflected. Automerge already fires only from
  the last green check on an unheld PR (ADR-0007).
- **The check's critical path is sized.** `pnpm test` runs the vitest fan-out
  without `@matchwire/web` and then web alone at full width (ADR-0178
  addendum; widening web inside the fan-out was measured and does not help),
  and `prettier` runs with `--cache` in `format` and `format:check`, which
  only makes a second local run fast: CI's `check-rest` starts from no record
  on every run (ADR-0062). Both are invisible to CI's verdict: the same lanes
  and files are checked.
- **CI's `check` is two lanes side by side, each budgeted from its own
  cold run, and it waits for `vrt` and `harness` beside them.** The required
  context `check` is a fan-in job over
  `check-backend` (the backend unit lane, whole), `check-rest`
  (everything else, serially: lint, the format gate, the guards,
  `typecheck`, `build`, the payload check, the scripts PR lane, the browser
  install, the vitest fan-out without web and backend, then web alone on the
  built tree), the visual regression job `vrt` and the harness lane `harness`
  (ADR-0220). The backend unit lane is
  the one stage of the two lanes long enough to bound their wall clock, so it
  alone has a runner of its own; the lanes wait for nothing, so the two end
  with the longer lane — the backend lane on an ordinary run — rather than
  after the sum that one serial job takes. `check`'s wall clock is the
  longest of the four jobs, which is usually `vrt`'s where `vrt` runs. A merge
  waited for the rows of `vrt` and the harness lane before `check` waited for
  them, because the merge gate reads every row on the head (ADR-0007), so no
  merge is later for it. The fan-in runs unless the run was cancelled and is
  red unless every lane succeeded and `vrt` and `harness` each succeeded or were skipped: a failed
  lane, a lane cut by its timeout and a skipped one are each a red `check`, so
  is a `vrt` or a `harness` that failed, was cancelled or was cut by its
  timeout, and a superseded run's rows stay cancelled or skipped for the merge
  gate to forgive (ADR-0007).
  Both are under `check` because the ruleset does not require them by name
  and their red must not reach `main` (ADR-0007, the item on green rows).
  Only a job's own `if` can skip it, and `check` accepts that: `vrt` on the
  daily run and on the release pull request's head (ADR-0041), `harness` on
  every run that no pull request started. The fan-in
  lives in `ci.yml`, so the required name has the producers it had. `check-backend`'s
  `timeout-minutes` is 20 and `check-rest`'s 30, each above its floor. A
  lane cut by its timeout needs no step of its own to be read: GitHub
  annotates the job with the maximum execution time it exceeded, and
  `check` is red. A lane's floor is its longest cold run rounded up to the
  minute. The lanes are read on the 4-vCPU runner by each job's start and
  completion; a cold run is one whose backend lane took over five minutes,
  which leaves the cache replays out. `check-backend`'s row is read from the
  399 successful runs of `ci.yml` created from 2026-12-05 to 2026-12-13.
  `check-rest`'s row is read from its own runs: the 9 successful runs of
  `ci.yml` on `main` and on PRs created from the merge of #7324
  (2026-12-13T05:47Z) to 07:12Z, 2 of them cold. Before them the row was an
  estimate, the times of the two jobs it replaced (`check-static` and
  `check-tests`) added together, and its longest was 24:46 on a test tooling
  update that moved every task hash (run 48383098706). No run of the window
  moved every hash, so `check-rest`'s `timeout-minutes` stays at 30, above
  both:

  | lane            | cold runs | shortest | median | 90th  | longest | floor | what bounds it                                                                                                                                          |
  | --------------- | --------- | -------- | ------ | ----- | ------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `check-rest`    | 2         | 8:18     | 9:02   | 9:46  | 9:46    | 10    | the unit tests; on the longest (run 49078314442, PR #7330) the web tests 3:34, the other unit tests 2:48, the scripts PR lane 1:48 and `typecheck` 0:38 |
  | `check-backend` | 86        | 6:47     | 10:59  | 13:56 | 17:43   | 18    | vitest's `Duration` — half the lane's total file time plus 49 to 108 s — and 25 to 91 s of job around it; no file reaches the half                      |

  What bounds the
  backend lane is its total file time: vitest runs one file on one fork, so
  on two forks the lane's wall clock is the longer of its longest file and
  half the total. Eleven cold runs of 2026-11-16 to 18 were read file by
  file from the
  vitest log, and in each the lane's `Duration` was that half plus 49 to
  108 s while the longest file, `quality-diagnosis-producer.test.ts`, was 41
  to 61% of the half: on the fastest (43886280470) 403.30 s for 707.67 s of
  file time with the producer file at 168.7 s, on the slowest (43923554162)
  810.18 s for 1,407.44 s with the producer file at 400.5 s. Between those
  runs the same work on the same runner class moved by a factor of two,
  the heaviest files by about the same ratio and not the table that waits on real
  time (130 to 136 s in all eleven). Splitting a backend file therefore
  shortens the lane only once that file is longer than half the lane's total
  file time; until then only less total file time does (ADR-0178).
  From 2026-11-16 to 2026-12-13 the rest ran as two more lanes,
  `check-static` and `check-tests`, on runners of their own. On
  the same 399 runs that split shortened nothing that waits on it: had the
  two run as one job, `check` would have finished later on none of the 176
  ordinary pull request commits, on 3 of the 178 pushes to `main` (by at
  most 3:36), and on each of the 45 release pull requests by about half a
  minute, where `check` is the run's last job. Merging them pays one
  checkout and setup less per run and builds web once. Merging
  the backend lane in as well would have made `check` later on 35 of the 176
  ordinary pull requests, by a median of 4.7 and up to 10.2 minutes, so it
  keeps its runner. No lane changes a parallelism
  setting. `check-backend` is one turbo task on two vitest forks: each fork
  starts `tsx` children, so two forks and their children fill the four
  vCPUs, and a third fork moves the clocks of the tables that wait on real
  time (below, and ADR-0178). `check-rest` fans eighteen lanes out at two
  forks each, more than the cores — under a minute when most of them replay,
  about five minutes when all are cold — then runs web at full width, and
  leaves `turbo run typecheck`, `build` and `node --test` at their defaults.
  The backend lane runs whole:
  the unit lanes dispatch their files by kind and refuse a shard.
  Why the backend lane is the bound was measured on the stages as one serial
  job, on 2026-11-02 on the same runner class: checkout and setup 0:30,
  lint and the guards 2:30, cold `typecheck` 1:49, cold `build` 0:54,
  payload check and browser install 0:35, the vitest fan-out 11:28 (bounded
  by `@matchwire/backend#test`, whose wall clock was one file, 693 s
  on run 41609946347; since that file was split the bound is the half above), web alone 4:26
  and the scripts PR lane 2:00 — 24:12 in all, against a warm run of 6:05 and
  observed cold completions of 19:53 to 21:40.
  The lane that bounds the fan-out is read from each lane's vitest `Duration`
  line, not from the stream's order (turbo's `ui: "stream"` prints no package
  prefix in CI, so a `Test Files 71 passed` block names its package only by
  its file count — backend's, with 71 unit test files on `f1fe487a` and 75 on
  `054a41a5b`; mcp has 68). On the two cold runs 41526752117 (attempt 3,
  job 125585410080, 19:53 from job start to completion) and 41609946347
  (job 125829033173, 21:40 by its `check: elapsed` notice), the
  fan-out (`turbo run test --filter=!@matchwire/web`, two forks per lane)
  measured:

  | lane (unit test files)               | run 41526752117 | run 41609946347 |
  | ------------------------------------ | --------------- | --------------- |
  | `@matchwire/backend` (71 → 75)       | 603.05 s        | 701.13 s        |
  | `@matchwire/mcp` (68)                | 120.76 s        | 71.55 s         |
  | `@matchwire/evals` (54 → 55)         | 94.14 s         | 54.62 s         |
  | `@matchwire/schema` (124)            | 93.46 s         | 53.72 s         |
  | `@matchwire/db` (50)                 | 89.50 s         | 52.79 s         |
  | `@matchwire/jobs` (31)               | 76.73 s         | 45.76 s         |
  | `@matchwire/rag` (25)                | 64.10 s         | 35.50 s         |
  | `@matchwire/edition` (42)            | 38.95 s         | 21.76 s         |
  | the other nine lanes (1 to 19 files) | 2.08 to 31.52 s | 1.04 to 17.11 s |
  | fan-out wall clock (turbo `Time`)    | 10:08.7         | 11:45.3         |
  | `@matchwire/web` alone (474)         | 151.61 s        | 229.24 s        |

  Backend's lane was one file: on run 41609946347
  `src/quality-diagnosis-producer.test.ts` ran its 287 cases in 693.76 s
  (the next four files 54.16 s, 51.50 s, 38.00 s and 23.32 s). Vitest runs
  one file on one fork, so a lane's wall clock is the longer of its longest
  file and its total file time divided by its fork count; every other lane
  is finished within about two minutes of the fan-out starting (mcp, the
  second widest, in 120.76 s and 71.55 s), and for the remaining eight to
  ten minutes one fork ran one file while two of the four vCPUs idled.
  Neither the fork count (`fanOutWorkers()`) nor turbo's `concurrency`
  moves that: narrowing them serializes the first two minutes, and widening
  backend to web's full width changes nothing for a single file (the comparison
  measured 1,076 s on nine forks against 1,123 s on two). Nor was the
  file's time its start count: ADR-0178's producer test addendum measured 411
  tsx starts at a third of a second each, and 466 of the file's 690 s in
  four cases that wait on real time for the quality operation's 120 s
  network deadline. Splitting the file into three let those four
  cases run as one concurrent group, so the lane's wall clock is the longest of
  the three files or their total over two forks: on the reference machine
  the lane at two forks went from 689.15 s to 332.02 s
  (`quality-diagnosis-producer-network.test.ts` 212.83 s,
  `quality-diagnosis-producer.test.ts` 159.36 s and
  `quality-diagnosis-producer-writer.test.ts` 71.27 s, each alone).
  The later removal of prepare mode also removed the network and writer
  files and the native CLI cases in the original producer file. These
  figures stay as measured. On the runner the change's own `check` run (41699033544, job 126137152944,
  sibling lanes mostly cached) put the lane at 637.44 s — the three files
  260.46 s, 214.96 s and 152.19 s, the other 74 files 448 s together over
  both forks — because the runner's vitest had no results cache and
  dispatched the files by size, the smallest of them by size and
  second-heaviest by time (the network table, 215 s) last, after a 224 s
  head in which both forks drained the other
  files; the floor, 1,075 s of file time over two forks, is about 538 s.
  Duration order was tried on the runner (the `check` job carried
  vitest's results cache across runs for two commits of one PR) and
  rejected. The seed run, size order on the same runner class a day later,
  put the lane at 570.30 s (966 s of file time); with the cache restored
  vitest dispatched the network, producer and writer files first, and the
  two runs of that commit read 644.55 s (1,211 s of file time, the
  producer file 446 s against 220 s, one real-time deadline case red) and
  551.94 s (1,041 s, all green, three of the four network clocks 2.5 to
  4.5 s above their pins and the longest 0.65 s under its 120 s deadline). Longest
  first co-schedules every tsx-spawning table at the head of the lane, and
  on 4 vCPU that overlap stretches each of them and the real-time cases
  with them: the order bought 18 s at best and a flake at worst, so the
  runner kept size order until dispatch changed to file kind — the one
  real-time table first beside the plain files, the tsx-spawning tables
  last beside each other (the `LaneSequencer` in `vitest.base.ts`,
  ADR-0178's addendum on dispatch by kind). The two cold runs of that change
  (41742833556 attempt 2, every lane cold; 41747464551, the backend lane
  alone cold) put the lane at 498.00 s (921.04 s of file time, 37 s over
  its floor) and 429.84 s (776.84 s, 41 s over), the network clocks 0.0–1.5 s
  above the seed run's and inside their ±2 s pins, and the fan-out
  `Time:` at 8m21.7s and 7m10.8s against the seed run's 9m31.4s; the
  jobs took 16m53s (sixty turbo tasks cold for a change to
  `vitest.base.ts`) and 11m7s against the seed run's 14m41s. The first
  release PR after that change merged (#5865, release 30.199.2, head
  `b272d6161`; run 41752865592, job 126321915918, 2026-11-04 01:16Z to
  01:30Z, all green) measured the fan-out `Time:` at 7m13.2s with 32 of
  34 tasks cached (the backend and mcp lanes cold on that run), the backend
  lane at 432.48 s (794.76 s of file time; the
  network table 212.86 s over 4 tests, the producer file 182.35 s over
  171, the writer file 143.19 s over 112) against the 701.13 s in the
  table above, and `check: elapsed 14m14s of a 30m budget` for the serial
  job. The mcp lane's heaviest files on the before run (41699033544) were `server.test.ts` 14.34 s,
  `tool-surface.test.ts` 9.44 s, `edition-tools` 6.96 s and `server-edition`
  6.46 s, 62.16 s in all; lightening them moves the fan-out by nothing.
  A cold run is not a cache-key accident: `check-rest` is the only job that
  saves under the `turbo` prefix and `check-backend` the only one under its
  own (ADR-0062), and the runs that went cold had either every
  task hash moved by a change to a root workspace dependency or a lane's own
  inputs moved. A release commit is neither: it moves the three
  `test:release` tasks, each a few files that run behind their package's
  unit lane on the same line, and replays the unit lanes (ADR-0062). A
  lane's budget is remeasured when the lane is cut by its timeout or when
  what bounds it changes — less total file time in the backend lane, a
  different fan-out width or a runner size. Review keeps each lane's
  `timeout-minutes` above its floor in the table, and
  `scripts/workflow-check-lanes.test.mjs` keeps the lanes, the fan-in and the
  legs of the root `test` script together.

## Alternatives considered

- **Keep the per-layer full check** — rejected on the measurement above: it is
  the same evidence CI produces in parallel, obtained serially, and it is what
  stopped converging against a moving `main`.
- **Run the scripts PR lane inside the turbo fan-out as a root task** —
  rejected. Built and measured while `check` was one serial job, it hid the
  lane's 70s under the vitest wave. In `check-rest` the lane runs serially
  behind the build and before the wave again, but `check-rest` ends before
  `check-backend` on an ordinary run, so hiding the lane there moves `check`
  only on the runs where `check-rest` is the later lane. While the rest ran
  as `check-static` and `check-tests` (2026-11-16 to 2026-12-13) it was
  measured as follows; read from the job and step times of 45 successful pull request runs
  of `ci.yml` on the 4-vCPU runner (created 2026-11-21T02:31Z to
  2026-11-22T15:27Z, Renovate and release branches left out): the lane's step
  took 1:20 to 2:13, median 1:27; the last of the three jobs to finish was
  `check-backend` in 20 runs, `check-static` in 18 and `check-tests` in 7.
  In those 18 the backend lane replayed its vitest tasks from the cache and
  the three were done 2:12 to 3:13 after the run was created, while the
  run's last job finished no earlier than 11:43 after it. A lane that cost
  nothing would have moved
  the last of the three in those 18 runs only, by 7 to 92 seconds, and the
  run's last job in none of the 45. What moving the lane into `check-tests`
  would do is a subtraction over those times, not a measurement — about even
  when the wave replays, later in the runs where `check-tests` is already
  the last of the three; the wave and the lane were not run together in this
  shape, on the runner or on a maintainer's machine. Writing into the tree
  the vitest sweeps walk is not the reason: as measured once, with
  no standing guard, the PR lane wrote nothing under the real tree, by two
  instruments — a preload recording every `node:fs` write in every Node
  process of the lane showed none below the repository root outside
  `node_modules`, and the lane was green with every tracked directory and the
  root made read-only, which covers the non-Node children too. The serial
  order survives only in the local `pnpm test`, which runs the lane behind
  the wave and web; running them together there is unmeasured and not
  adopted.
- **Cache the scripts lane by declaring its inputs** — rejected: its suites read
  tracked content anywhere in the repository, and an input list that missed
  one tree would replay a stale green (the ADR-0062 hazard).
- **A remote turbo cache shared with CI** — not needed for the problem at hand:
  turbo already shares one filesystem cache across the worktrees of a checkout,
  which is why a fresh worktree's `typecheck` and `build` are warm.
- **Let the judge and the gate run concurrently** — the 5s-timeout flake that
  produced the rule is gone (ADR-0178 sized the budget), but the judge's
  probes and the gate read the same working tree; concurrency needs the gate on
  a materialized copy, which nothing yet does for the full check.
- **Run the `specs/`-walking gates on each layer's own tree locally, before the
  PRs open** — rejected. A tool that materialized every layer and walked the
  three test lanes for such gates selected nine of 1,515 candidates, and each
  layer's PR runs all nine in `check-rest`: `pnpm specs:check`, two suites of
  the scripts PR lane, and six `packages/mcp` suites whose turbo `test` inputs
  name `specs/*.md`. The local pass bought the answer about seven minutes
  before CI gave it, for 2,823 lines of tool and suites and a `pnpm build`
  before its first run.

## Consequences

- A stack's local cost is one full check plus per-layer push gates,
  independent of the judge's round count; CI's cost is unchanged.
- A middle layer red in CI now costs one cascade-and-push round (ship-issue
  step 8) instead of being caught locally; that round is a seven-minute CI wave
  against the thirty-plus minutes the serial per-layer pass cost per round.
- `pnpm test` with everything to run drops from 207s to about 186s (88s for the fan-out without web, 98s for web alone) of vitest wall
  clock on the reference machine (ADR-0178 addendum); a warm run is unchanged.
- `prettier`'s cache lives under `node_modules/.cache`; a clean install starts
  cold on a maintainer's machine, which is the cold figure above, and in CI
  `check-rest` starts cold on every run (ADR-0062).
