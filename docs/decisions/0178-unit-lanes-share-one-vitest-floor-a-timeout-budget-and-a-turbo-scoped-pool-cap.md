# 0178 — Unit lanes share one vitest floor: a timeout budget and a turbo-scoped pool cap

Status: Accepted (2026-08-16); revised in place 2026-12-13 — each
addendum cut to its rule and the measurements that size it or that other files
cite; git history preserves the full runs

## Context

`pnpm test` is `turbo run test`: one `vitest run` per package, up to 20 at
once, and vitest sizes each pool from the whole machine, so eighteen lanes
claimed ~160 forks on a 10-core laptop (`@matchwire/db` spent 182s of `import`
inside a 29s run). `testTimeout` is a **wall-clock** budget, so under that
starvation it measures the queue, and vitest's 5s default, inherited and never
decided, failed correct tests. A fast-check property on the URL arm of
`linkOrTextMaterialSpec`:

| Condition                            | Load | Duration   |
| ------------------------------------ | ---- | ---------- |
| standalone, idle machine             | ~2   | **1103ms** |
| inside a single-session `pnpm check` | ~82  | **5571ms** |
| plus two sibling worktree sessions   | ~150 | **8290ms** |

An ordinary one-session `pnpm check` already puts a correct test past 5s; one
forced run caught five lanes (`db`, `web`, `ee`, `evals`, `mcp`, which had
patched itself to 20s), every one a fast-check property. **The contention
stretch is not a tidy factor**: the db property stretched 5×, and `mcp`'s
memoization test, 581ms standalone, passed 20s, over 34×, from memory pressure
rather than queueing, so it has no honest upper bound.

## Decision

One shared floor for every unit lane, in a root `vitest.base.ts` (sibling of
`tsconfig.base.json`), carrying two knobs:

- **`maxWorkers: 2`, but only when `process.env.TURBO_HASH` is set.** Turbo sets
  that variable in every task environment and nothing else does, so the cap
  binds exactly when a lane is one of many and leaves a standalone
  `pnpm --filter … test` (and watch mode) at full width. Measured with
  `turbo run test --force` on a 10-core laptop: **285.9s uncapped → 213.7s
  capped**, and the `mcp` timeout disappears. The cap is _faster_ because what
  it removes is contention, not work.
- **`testTimeout: 30_000`.** These lanes assert correctness, never latency.
  30s is the integration lanes' figure and survives the uncapped fallback. A
  genuine hang still fails, except one inside a synchronous child call, which
  carries its own timeout (see the addendum on synchronous children).
- Lanes keep only their own _scope_ (`include` / `exclude` / `setupFiles`)
  locally; `mcp`'s private override is folded in. The integration lanes are
  deliberately not wired in (their 30s is ADR-0056's).
- **The root `test` task hashes `$TURBO_ROOT$/vitest.base.ts`**, as
  `typecheck` hashes `tsconfig.base.json`: without it, changing the floor would
  replay every lane from cache and ship nothing (ADR-0062).
- **`scripts/vitest-lane-floor.test.mjs` holds the line**: every vitest lane
  spreads the floor, the root task hashes the base file, **no lane re-declares
  a shared knob** (check (iii)), and the cap stays keyed on `TURBO_HASH`.

## Alternatives considered

- **An unconditional pool cap** — taxes runs with no contention to remove
  (`@matchwire/db` standalone 22.9s → 51.0s at two forks).
- **Capping turbo's fan-out (`--concurrency=N`)** — bounds one checkout's
  lanes, not the sibling sessions, and the right `N` depends on how many agents
  are running.
- **A timeout floor alone** — the uncapped run was slower and still lost the
  `mcp` test at 20s; a floor alone is sized against a tail with no bound.
- **One vitest run (`test.projects`)** — destroys per-package `test` caching
  (ADR-0062).
- **Weaker generators or per-test / per-lane timeouts** — the first is the
  drift ADR-0045 prevents; the second is what `mcp` did, leaving four lanes
  exposed.

## Addendum: a per-test timeout may only RAISE the floor

A timeout stated on one `it`/`test` is the config divergence one level down:
fifteen trailing arguments predated this decision, and the 30s floor left
repo-wide sweeps holding themselves to half their lane's budget. The rule is
deliberately **asymmetric**. **Above the floor is a decision**:
`SWEEP_TIMEOUT_MS = 60_000` says "this sweep costs more than any ordinary
test". **At or below the floor is never a decision**: below narrows the lane's
budget for one test, and equal restates the floor's number where the next edit
to `vitest.base.ts` will not reach it. **The rule does not depend on how the
timeout is spelled**: sixty-one options objects at or below the floor
(`it(name, { timeout: 30_000 }, body)`) stood in the tree while the check read
the trailing argument alone, nine of them older than the check.

`scripts/vitest-lane-floor.test.mjs` check (v) reads the floor from
`vitest.base.ts`, sanitizes strings and comments, and balance-scans the
argument list of the `it(`/`test(` calls it finds. **It reads two spellings**:
the trailing argument, and the top-level `timeout` key of an options object. In
both, the value is a numeric literal or an identifier resolved through a
file-local `const NAME = <number>`; anything else is ignored, so the detector
under-reports rather than inventing violations.

**It does not read**: a `describe` block's options, a hook's timeout
(`beforeAll(fn, ms)`), the shorthand `{ timeout }`, a quoted key, an object
spread or an options object held in a variable, and any value that is not a
literal or a plain file-local `const` — a constant imported from another file,
one written as arithmetic (`A + 5_000`), one with a type annotation. Nor does
it find a call whose `.each(…)` table or `.skipIf(…)` condition itself contains
parentheses (fourteen calls at this writing, all above the floor). The rule
covers them all the same, and review holds it there. None has an instance at or
below the floor in the tree; the first one that appears is added to check (v)
as one more line of what it reads, in the unit that removes it.

## Addendum (ADR-0227): web leaves the fan-out and runs alone at full width

`@matchwire/web` (~350 files) took **203s** under the fan-out at 2 forks
against **207s** for the whole `turbo run test`, the critical path outright,
while the other lanes finished within a minute. Widening web _inside_ the
fan-out does not help (6 forks, **200s**); standalone it took **92s** at full
width and **191s** at 2 forks. So the root `test` script runs `turbo run test`
twice, the fan-out without web and then web on its own, and the floor leaves
web at vitest's full width: the cap function returns `undefined` for it, keyed
on `npm_package_name`, which `pnpm run` sets inside the task and `turbo.json`
passes through unhashed, like `TURBO_HASH`. With every lane forced: **88s** for
the fan-out without web, then **98s** for web alone, against **311s** with web
inside. The footgun: a direct `turbo run test` runs web uncapped inside the
fan-out. `pnpm test` is the contract, and `scripts/test-lanes.test.mjs` pins it.

## Addendum: a sweep reads its tree, and a test loads its module graph, at module scope — a timeout is not where a read's waiting is provisioned

On the maintainers' machines a resident security scanner inspects a file on
`open()` when it has not been opened for a few minutes: **14–29 ms per file**,
so a sweep of 1,389 files spent 32.7s reading (the 30s floor, red) and two of
3,071 files 78s each (their declared 60s, red), after the budget had been raised three
times. How long a first `open()` takes on a developer machine is not a
property of any one test, so no number derived from it is a decision.

**The rule: a test that sweeps the real tree does its walk and its reads once,
at module scope (top level of the test file), and holds the result in a
constant; the test bodies inspect what is already in memory.** `testTimeout`
bounds test bodies only, and the collect phase has no limit. Not `beforeAll`:
hooks carry vitest's 10s `hookTimeout`. No guard counts reads; the next sweep
copies an existing one.

The same wait reaches a test through `import`. A first body loaded 1,276
modules in 13.10s cold and 0.42s warm, once per process, since
`vi.resetModules()` drops only what vitest evaluated itself. **The rule: a
test file whose bodies would be the first to load a large `node_modules` graph
loads it once at the top level of the test file — a bare `await import(…)`
outside every `describe`, result discarded.** A target that acts when
evaluated (`instrument.server.mjs`, `instrument.mjs`, the `testing/quality-*`
CLIs) is not loaded itself; the file lists **the modules that target imports**,
leaving out any it replaces with `vi.doMock`. A stale list costs a false red on
a cold run, never a false green.

A child is another process: nothing the worker has loaded reaches it, and it
opens every file of its graph itself — 1,481 files in the child
that loads the browser init under jsdom, 1,189 under `instrument.server.mjs`,
638 under `instrument.mjs`; at 29 ms each that is 42.9s, 34.5s and 18.5s
against a 30s limit. **The rule: a vitest file whose child would be the first
to load a graph whose wait at 29 ms per file is half its test's limit or more —
518 files at the floor — starts that file's first such child once at the top
level of the test file and holds the outcome, the result or the failure, in a
constant; the body that would have started it inspects the constant and raises
a held failure itself, so a failed child reddens that body and never the
collection.** The other bodies start their own children, since the first child
is the one that waits; no child is added, one start moves. A child that never
answers holds the collection with no test named: in CI the job's own limit ends
it, and a local run waits for whoever started it. A test that runs a tsx CLI
carries the pair of budgets in the tsx CLI addendum instead. No guard counts a child's
files; the next such file copies an existing one.

## Addendum: a test server whose client is a test worker that reuses a connection across work of its own arms no keep-alive timer, and where the server is the shipped one the worker lets go first

Two tests failed under load when the server cut their connections.
After every response
Node arms `keepAliveTimeout + keepAliveTimeoutBuffer` (5 s + 1 s) on the socket
and destroys it on expiry; with `keepAliveTimeout = 0` it arms nothing and
sends no `Keep-Alive: timeout=5` hint, so the hint is sent exactly when the
timer is armed. The client reuses a pooled socket inside the hinted window and
drops idle ones from a timer of its own, which a test worker running
synchronously never runs; after a synchronous stretch past the window it
writes onto a closed socket. A probe stalled 6.5 s was red five of five on the
default and green at `keepAliveTimeout = 0`.

**The rule: a test server whose client is a test worker that reuses a
connection across work of its own is listened through `listenForTests`
(`apps/backend/src/testing/listen-for-tests.ts`), which sets
`keepAliveTimeout = 0`.** The work is a sibling request's handler (server in
the worker's process) or synchronous work between one response and the next
request (either process). Zero, because the stretch has no upper bound under
the fan-out (the 34× in the Context). Not a retry: a `tools/call` sent twice
acts twice. A server whose client sends one awaited request at a time with
nothing between two but the await and an assertion, or whose client is not a
worker, keeps the default.

In e2e the server is the shipped production build, which names
`Keep-Alive: timeout=5`, and the client is a Playwright worker's request
context with no `timeout` of its own (2 of 950 attempts failed as
`socket hang up`). **So the client lets go first:
`apps/web-e2e/helpers/idle-socket.ts` gives an agent without a `timeout` the
early release Node gives one with a `timeout`, and each Playwright
configuration whose walks use the request context calls it at module scope**
(red 10 of 10 without, green 10 of 10 with). Production keeps
Node's default: the Railway edge closes idle upstream connections at 4.0 s,
under Node's 6 s (2026-10-11).

## Addendum: a test that spawns the tsx CLI carries one pair of budgets, and the child dies first

A unit test that runs `node --import tsx src/testing/<cli>.ts` pays a start of
1.8–3.5 s idle, stretched by load, up to four times a case; such tests outgrew
the 30 s floor and their 10–60 s child kills, and a killed child failed on a
missing file rather than on the kill.

**The rule: a unit test that spawns the tsx CLI declares, in its own file,
`CLI_TEST_TIMEOUT_MS = 300_000` as the argument of every spawning test and
`CLI_CHILD_TIMEOUT_MS = 150_000` as every spawn site's `timeout`, and the child
budget is the smaller.** 300 s is four times the longest case observed (74.6 s
at nine forks), the decision above the floor the per-test timeout addendum allows. The
child dies first so a stalled CLI fails its assertion with `code` and `stderr`
attached, and the window exceeds a quality operation's real 120 s deadline so a
cost fixture observes the operation's own fail-closed result. The pair is
file-local because check (v) resolves only a same-file `const`.
`apps/backend/src/testing/quality-cli-budget.test.ts` walks
`apps/backend/src/*.test.ts` with `readdirSync`, takes each file containing
`resolve("tsx")`, and pins the pair: declared once, one value across files, the
child's under the test's, both above the floor read from `vitest.base.ts`.
Its stated residue: a spawn not spelled that way, and which test in a file
spawns.

## Addendum: a spawned CLI's static import graph carries only what every run uses

The start price was what the graph carried, not the loader
(`node --import tsx -e 0` is 68 ms): the root of `@matchwire/mcp`, imported for
one function, loaded `@matchwire/rag` and the product graph (653 ms), and `typescript` (9.1 MB,
237 ms) was imported for work most runs never reach. Without them a
`quality-write-cli` start went 861 → 310 ms and the producer file 450.3 s →
232.8 s.

**The rule: a spawned CLI's static import graph carries only what every run
uses; a heavy package a run rarely reaches is loaded at first use.**
`@matchwire/mcp/tool-error-envelope` (`packages/mcp/src/tool-error-envelope.ts`,
zod only) is the second entrance, re-exported by the root, and `typescript` is
reached through `apps/backend/src/testing/quality-typescript.ts`
(`createRequire`, memoised). The standing walk,
`apps/backend/src/quality-cli-start-graph.test.ts`, parses each spawned entry
with TypeScript's parser, follows every non-type import, re-export and
module-scope literal `import()`, and pins each entry's set of bare specifiers
by identity; an `import()` in a function body and `createRequire()` are not
edges. What a leaf loads behind itself is left to its package:
`packages/mcp/src/tool-error-envelope.test.ts` holds that leaf to `zod`.

## Addendum: a test that re-evaluates an acting entry per case evaluates the graph once and busts only the entry

The daily-start file's `--logHeapUsage` rising 91 → 440 MB was not a leak: with
a full GC before each read the retained heap moved 73 → 77 MB, and the rest was
each case's `vi.resetModules()` re-evaluating the whole graph. **The rule: the graph is
evaluated once, at module scope, and a case re-evaluates only the entry that
acts.** Mocks register once and delegate to handlers a case swaps, the entry's
imports are preloaded at module scope, and each case imports the entry with a
`?testcase=<n>` query; the peak fell to 166 MB with every assertion unchanged.
Siblings take the fix when next touched; no guard counts resets.

## Addendum: the producer file's time is four cases waiting on real time, so the file is split and those four wait together

The producer file took 690 s alone, as long as on the 4 vCPU runner. It made
411 tsx starts at a third of a second each, and 466 of its 690 s were four
cases waiting on real time: the fixture transport answers through a real
`setTimeout`, and each case pins the CLI's clock under the quality operation's
120 s network deadline, observed in real time. Together the four took
212.8 s idle and 215.5 s under load.

**The rule: a spawning test file is sized so that the lane's wall clock can
approach its total work over its fork count, and only cases that wait on a
timer run concurrently, in one adjacent group.** Vitest runs a file on one
fork, so the 690 s file set the two-fork lane's floor. The split produced three files.
`quality-diagnosis-producer.test.ts`,
`quality-diagnosis-producer-network.test.ts` (the four, one
`test.concurrent.each` table) and `quality-diagnosis-producer-writer.test.ts`.
The later removal of prepare mode also removed the network and writer
files and the native CLI cases in the first file. These measurements
cover the time when those cases still ran.
A table whose cases spawn and compute stays serial, because five tsx children
from one fork on four vCPUs stretch every case and eat the budget's margin.
Before the cleanup the case body lived in `apps/backend/src/testing/quality-diagnosis-producer-case.ts`
and received the spawn from each test file, so the marker, the pair and the
`timeout` stayed where the budget walk read them. The walk read the helper by path
for one real-clock read and no marker or `timeout`. The same cleanup deleted
the helper with its last caller and removed it from the walk. On the runner the lane went
701.13 s → 637.44 s (run 41699033544); ADR-0227 holds the runner figures.

## Addendum: longest-first dispatch co-schedules the spawning tables, so the runner keeps vitest's size order and a carried results cache is rejected

Vitest orders a lane's files by last duration when its results cache knows
them and by size otherwise; the runner has no cache, so size order dispatches
the network file last and the lane is `(total − network) ÷ 2 + network`, 645 s
predicted against 637 s. We tested whether carrying the results cache
between runs would help. On the first commit, the lane ran in size order
and took 570.30 s (run 41719881430). Both attempts on the next commit
restored that cache. The lane took
644.55 s with one network case red (run 41722773508 attempt 1) and 551.94 s
(attempt 2). Longest first put the network, producer and writer tables on both
forks at once, the producer file ran 1.3–2 times its size-order time, and the
network clocks moved by up to 52 s. It bought 18 s at best and a red at worst,
and the cache step was removed before merging.

**The rule: the backend lane's wall clock is set by how many tsx-spawning
tables run at once on 4 vCPU, not by which file is dispatched first, and the
real-time network cases must not share the head of the lane with the other
spawning tables.** What a file costs is the machine's; only a runner run is
evidence about the runner, so no committed `results.json` or declared weight.

## Addendum: a lane's files are dispatched by kind — the real-time table first beside the plain files, the tsx-spawning tables last beside each other

The network file last is size order already, and "alone on its fork" cannot be
written in vitest 4.1.11; the floor needs it early beside files that do not
compete with it. So
`LaneSequencer` in the root `vitest.base.ts`, spread through
`unitLaneDefaults.sequence`, ranks a real-time table (`test.concurrent` /
`it.concurrent` / `describe.concurrent`) first, a file with neither spelling
next and a tsx-spawning table (`resolve("tsx")`) last, keeping vitest's
comparison inside a rank. **The rule: the network file's neighbours are the
plain files for as long as they last, and the tsx-spawning tables overlap only
each other at the tail.** With this sequence the lane took 498.00 s
(run 41742833556 attempt 2) and 429.84 s (run 41747464551) on the runner,
down from 570.30 s. The network clocks stayed within 1.5 s of their
readings on the size-ordered run (ADR-0227). The class imports nothing
from vitest; `scripts/vitest-lane-sequencer.test.ts` pins the comparison it
copies against the installed `BaseSequencer`, and check (iii) refuses a lane
that states `sequence` locally.

## Addendum: a test that spawns the CLI owns the git its child calls in every mode, so the real-time window holds neither the checkout nor its remote

The producer fixture owned `git` only in modes listed as reaching it. Twelve
unlisted cases ran two fetches over SSH from the checkout inside their 30 s
real-time reuse timer, a `fetch` delayed 16 s turned them red with
`admission/timeout`, and one lane pass put 60 calls on the checkout and moved
its shared `refs/remotes/origin/main`.

**The rule.** A test that spawns a CLI gives the child a git the fixture owns
in every mode — the `git` it resolves is the fixture's and the CLI under test
runs in a fixture repository — never only in the modes known to call git. The
list was the defect, so there is none; the shim refuses a call whose working
directory is outside the case's own, records it, and the case fails on that
record; the twelve then stay green under the 16 s delay. Residue: another `PATH`, an absolute path to
git, or `-C`/`GIT_DIR` passes, and the product's reuse check still fetches from
the real origin on a real timer.

## Consequences

- `turbo run test` is both faster and stable: 285.9s → 213.7s on the reference
  machine, with `pnpm check` green end to end and zero timeouts.
- A correct-but-slow unit test no longer fails on a busy machine, and each knob
  is one value in one file — changing either is a one-line, cache-honest edit.
- The 5s → 30s change is a real loss of signal on genuine hangs: a deadlocked
  test costs 25s more before it reports. Accepted — a hang still fails.
- If turbo stops setting `TURBO_HASH`, the cap silently stops binding and
  degrades to uncapped-but-green. A new package adds a `vitest.config.ts` that
  spreads the floor, or `pnpm test` fails the PR.
- Applied later to the other side of the per-test timeout census: the repo-wide sweeps in
  `packages/mcp` declare `SWEEP_TIMEOUT_MS = 60_000`, duplicated per file
  because check (v) resolves an identifier only through a file-local `const`.

## Addendum: a test server listens on 127.0.0.1, never on the wildcard address

Twice under a local `pnpm check` a request of
`apps/backend/src/app-edition-routes.test.ts` was answered by another process.
Node sets `SO_REUSEADDR` on every listening socket; under BSD semantics (macOS)
a later bind of a SPECIFIC address takes a port a WILDCARD listener holds,
across processes. The test servers were `app.listen(0)`, the clients dialled
`127.0.0.1`, and probe-then-rebind helpers left a port number free between the
probe's close and a child's bind. A `127.0.0.1` listener on the test server's
port reproduced the red, the request never reaching the test's app.

**The rule: a test server listens on `127.0.0.1` (`listen(0, "127.0.0.1")`),
never on the wildcard address, so that the address the client dials is the
address the server holds and no later bind can stand between them.** The
mechanism pin is `apps/backend/src/testing/loopback-listen.test.ts`; no
instrument reads new `.listen(` calls, the stated residue.

**The second rule: a test that boots a server in a child process never
chooses the child's port. The child listens on `127.0.0.1:0`, prints the
origin it bound from its listen callback, and the parent reads that line
from the child's stdout and waits on that origin only.** The exception is a
port the test holds open itself to watch the bind be refused
(`apps/docs/scripts/listen-failure.test.mts`). The web server takes `PORT=0`;
the docs server takes `--port 0` and opens its listener before Next prepares
(answering `503`). The readers are `listeningOrigin` in
`apps/web/app/testing/production-server.ts` and `apps/docs/scripts/test-server.mts`.

## Addendum: on V8 13.6 the backend lane starts its forks without Sparkplug

`apps/backend/src/quality-writer-prefetch.test.ts`, retired when the daily quality jobs were combined, lost its fork to `SIGSEGV`
inside V8's collector about three runs in ten, with no failed assertion
(solo runs, 2026-11-15):

| Node    | V8                  | Added to the fork | Forks killed |
| ------- | ------------------- | ----------------- | ------------ |
| 24.12.0 | 13.6.233.17-node.37 | nothing           | 7 of 22      |
| 24.20.0 | 13.6.233.17-node.53 | nothing           | 9 of 15      |
| 22.23.1 | 12.4.254.21-node.56 | nothing           | 0 of 12      |
| 26.13.0 | 14.6.202.34-node.40 | nothing           | 0 of 15      |
| 24.12.0 | 13.6.233.17-node.37 | `--no-maglev`     | 18 of 20     |
| 24.12.0 | 13.6.233.17-node.37 | `--no-sparkplug`  | 0 of 15      |

**The rule: the backend lane starts its forks with whatever
`forkEngineArgs(process.versions.v8)` returns — `--no-sparkplug` when the
version begins `13.6.`, nothing otherwise.** It lives in `vitest.base.ts`
outside `unitLaneDefaults`, since no other lane has shown the signal; it reads
the engine's version, not Node's major, so it lifts itself with another V8
line, and CI's pinned V8 12.4 starts as before; the parent that evaluates the
lane's config is the same Node as its forks, so the parent's engine decides.
With it 30 of 30 solo runs were green and the control lost 9 of 15.
`scripts/vitest-fork-engine.test.ts` holds both arms, and
`apps/backend/src/testing/fork-engine-args.test.ts` holds, inside a fork, that
the flag is present exactly on 13.6.

## Addendum: a synchronous child that is handed stdin carries its own timeout, because no test time limit ends a body blocked in one

A body blocked in `spawnSync`, `execFileSync` or `execSync` holds the event
loop that would run the test's timer: under `--test-timeout=3000`,
`spawnSync("/bin/sleep", ["20"], { input: "" })` ran 20 s and went green, and
under vitest's floor one test stayed blocked 900.5 s on a child whose read of
stdin never woke. The longest such call measured took 2.95 s under load.

**The rule: a call that waits for a child synchronously and passes `input`
writes `timeout` in the same options object.** The figure is `150_000` for a
test run by `node --test` and for a call outside the tests, and `15_000` for a
test inside a vitest lane, stated once per file. 150 s is the child budget for a tsx
CLI; inside vitest the call must end under the 30 s floor so the test fails
naming `ETIMEDOUT`. A call that times out is not started again.
The `post-write.mjs` hook hands its step the stdin it inherited, so no step
waits on a pipe it made. `scripts/sync-child-timeouts.test.mjs` walks the
repository with `readdirSync`, the hook sources under `harness/` and their
deployed copies included, checks the walk against git's files, and goes
red at a call that passes `input` without `timeout`; options not written at the
call sit in a ledger with a count and a reason. Residue: a call under another
name, a child that reads stdin with no `input`, asynchronous calls, and the
timeout's value.
