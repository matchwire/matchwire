# 0184 — Parallel-unit collisions are caught by a file-keyed fence: the merged tree is materialized and the gates that check it are run, and a clean `git merge-tree` is never the verdict

Status: Accepted (2026-08-20)

## Context

ADR-0180 closed the hole where two ISSUE NUMBERS name one phenomenon. Every
other fence `LOOP.md` §Parallel drivers lists is keyed the same way — on a
number, a branch, or a title: the step-2 selection claim, the ADR-0075 build
claim, first-push-wins, and ADR-0180's own neighbour scan. **None of them is
keyed on a FILE**, and a collision between two units editing one file is
invisible to all of them.

That collision has a distinctive shape: it exists only as an artifact of
merge ORDER, and it leaves no trace in any instrument that reports
mergeability. Three measurements, all 2026-08:

| Date  | Pair          | What collided                                                                 |
| ----- | ------------- | ----------------------------------------------------------------------------- |
| 08-17 | #2497 / #2501 | `assert.equal(CARVE_OUT_SLICES.length, 13)` against a fourteenth registration |
| 08-17 | #2521 / #2522 | a window-pin count against nine newly registered pins                         |
| 08-20 | #2597 / #2598 | a ledger keyed on a LINE NUMBER against nine inserted lines above it          |

In every case both PRs were green on their own base and `git merge-tree`
reported no text conflict. Neither git nor `gh`'s `mergeStateStatus` reports
this shape at all — that field answers a question about the TEXT — so a `CLEAN`
sitting there is not evidence against a collision; that is a property of the
instrument rather than a reading recorded for each of the three pairs. The
first pair put `main` red for 16 minutes. On the second, the builder materialized the
merged tree by hand before merging and predicted five failures; that one cost
nothing, and the difference between the two runs was that one of them measured.

## Decision

**A file-keyed fence, split the way ADR-0180 split the number-keyed one.**

**Population — the orchestrator.** The driver knows which active builds
it owns. It supplies the branches of those units to each builder and
reports changes in membership. With one unit there is no pair to test.
The builder only needs the other branches in this invocation. It never
runs the gates on an unrelated PR such as a dependency update (ADR-0209).

**Intersection — the builder, at `unit` step 6, before the PR opens.**
`comm -12` over two `git diff --name-only origin/main...<ref>` lists, **both
piped through `sort`** — `comm` requires sorted input and answers unsorted
input with "almost nothing overlaps" rather than with an error.

**Measurement — `just merged-gates` (`packages/harness/src/merged-gates.mjs`).** Where the
intersection is non-empty, the merged tree is materialized and the gates that
check those files are run inside it. The four steps are scripted rather than typed
because the script carries three pieces of hygiene, each from a failure: the
temp path is canonicalized (`realpathSync` — on
macOS the temp root is reached through a symlink, and a script guarded by
`process.argv[1] === import.meta.url` then silently skips its own CLI branch and
exits 0), no repo-wide `git worktree prune` runs (the checkout is shared with
other agents — ADR-0179), and a signal-time teardown net covers the paths no
`finally` reaches.

**The merged tree's dependencies are its own.** Before the gate,
`pnpm install --frozen-lockfile --offline --ignore-scripts` runs inside the
merged tree from the merged tree's lockfile — 21.7 / 22.9 / 24.4 s on this
repository, measured three times on 2026-10-03. Every flag delegates a refusal
to pnpm rather than re-implementing it: `--frozen-lockfile` turns a lockfile
out of step with the manifests into pnpm's own exit, `--offline` does the same
for a package or metadata this machine does not hold and keeps the tool off the
network, `--ignore-scripts` keeps the root `prepare` (`lefthook install`) and
every dependency's build script out of the tree's surroundings. There is no second
lockfile to compare against, so a counterpart that moved the lockfile is judged
from its moved lockfile — the only one the question is about. Holding every
package is not always enough for `--offline`: pnpm checks a lockfile it has not
verified against its release-age policy, and that can need publish times that
an online install of either branch did not leave behind. When both branches
moved the lockfile, the merged one is such a lockfile. The exit-2 row then says
to install that merged tree once online and rerun, a step to repeat whenever
either branch changes the lockfile. The tree holds no
`dist`, and that is correct: only a dist built from the merged source can
answer for the merged tree, so a gate that needs built workspace packages is
named through turbo (`pnpm exec turbo run typecheck --filter=@matchwire/db`,
cold ≈ 40 s), which builds `^build` inside the tree; `pnpm --filter <pkg>
typecheck` (bare tsc) is green only on a tree that already has one.

**A text conflict is not a red gate, and the exit codes say so.** `0` green,
`1` a gate failed on a merged tree, `2` a precondition — an empty counterpart
list among them, dependencies pnpm could not prepare, a gate binary that never
started, a gate that a signal ended, because nothing measured is not a pass — and `3` a text conflict,
which reports that no tree was ever built. Every counterpart is measured before
the tool answers: a conflict or a gate that never ran is that counterpart's row
in the report, and the counterparts after it still run, so a green measured
first is never dropped and a red further down the list is never left unseen.
The exit code is the report's heaviest row — red `1`, then never-ran `2`, then
conflict `3`, then green `0` — because a red is a finding, a never-ran asks this
checkout to repair something before anything can be judged, and a conflict's
remedy is already known. The conflict's row names that remedy in one line: once
the counterpart lands, rebase onto `origin/main` and run the same gate in this
worktree.
An interrupted run is a `2` as well. When SIGINT, SIGTERM or SIGHUP arrives, the
counterpart being measured and the ones after it are rows that never ran,
whatever the install or the gate returned, because Ctrl-C ends those children
too. The rows measured before the signal stay, so an earlier red still answers
`1`. A signal to the tool alone takes effect when the running step ends.
A gate that did not run is never the counterpart's red: four builds
(2026-09-05 to 09-28) each met an `exit 1` that was
pnpm refusing to start the gate and read it as such by hand — two measured the
pair on a hand-built tree, two recorded the gate as not judged; the exit-2 arm
is what makes that reading mechanical.

**`git merge-tree` builds the tree; it never judges it.** The ABSENCE of a text
conflict says nothing about whether the merged tree's gates pass. This is the
one inference the fence exists to forbid, and it is forbidden in prose in both
`unit` step 6 and `AGENTS.md`. The prose carries no test: a document's
sentences get no pin (ADR-0212, ADR-0264).

**Evidence.** For each overlap, record the other unit, files, gates and
exit codes in the PR body even when the gates fail. A combined result
predicts what may break after one PR lands. It does not assign precedence.

**When main advances.** Compare the PR and the new `origin/main` from
their common ancestor. Rebase and repeat the checks for shared files,
even when GitHub reports `CLEAN`. The source of the merged changes is
irrelevant. This check works for a single unit as well as a parallel run.

## Alternatives considered

- **Prose only, no new recipe** — the runner-up, and it demonstrably works: the
  builder of #2522 ran the four steps by hand and caught five failures. Rejected
  because the hygiene above must then be re-learned each time, and because a
  rule with no instrument has no witness — a prose pin proves the sentence was written,
  never that the procedure runs.
- **Automate the population detection** — rejected. It needs the network, and
  `pnpm check` never reaches it (ADR-0112). The ADR-0180 three-way split already
  answers this shape.
- **Ban `git merge-tree`** — rejected. It is the right tool for BUILDING the
  tree (`--write-tree`); only reading its silence as a verdict is banned.
- **Lend the invoking worktree's `node_modules` to the merged tree by symlink**
  — rejected on two measurements. pnpm refuses to run a package script over a
  symlinked `node_modules` (`ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH`), so every
  `pnpm --filter … ` gate died before it started and was reported as the
  counterpart's red — and before refusing, pnpm walked its install step
  through the link: the lender's `.modules.yaml` was rewritten and the
  repository's `prepare` ran from inside the merged tree against the shared
  git common dir. And the root `node_modules` alone resolves nothing per
  package — pnpm's isolated layout hands each package its externals and its
  workspace siblings through `<pkg>/node_modules/*` links — so a borrowed root
  left 1018 imports unresolved in `@matchwire/db` and resolved the rest to the
  INVOKING checkout's source, never the counterpart's. Imitating that layout
  with per-entry symlinks is faster than an install and re-implements pnpm's
  layout knowledge; the write path through a link is the reason it stays out.
- **Measure in CI: a merge queue, or a required merge commit** — rejected. The
  moment worth measuring is BEFORE the PR opens (the same reason the
  independent judge is seated there). A merge queue serializes landings and
  would reduce these accidents, but it is a different decision and it does not
  produce the record this fence requires.
- **Record an empty intersection and an empty population too** — rejected after
  an audit of unit PRs. Of the 388 unit PRs that reached `main` from 2026-11-27 to
  12-11, 233 wrote that paragraph to say nothing overlapped; the merged tree
  found a red for one PR, and none of the 30 reviews read cited the record. The
  measurement stays, so dropping the empty line takes away no ability to find a
  collision.
- **Keep the rule in `PROGRESS.md`** — rejected, and the reason this ADR exists.
  The ledger is untracked (ADR-0110), copied per worktree, and rotated by
  compaction.

## Consequences

- Every build with a non-empty intersection carries a merged-tree result in its
  PR body, and a build with an empty one writes nothing. What that gives up: a
  PR body with no record cannot say whether the measurement ran. Within a
  record, "did not run" (exit 2) is a reportable state, distinct from green.
- A measurement costs the install (≈25 s per counterpart) before the gate, and a
  cold turbo build on top when the gate needs one; the `scripts` test lane
  carries a real pnpm workspace fixture — a dozen-odd offline installs of ≈1 s
  each, 20–30 s for the file.
- The fence is a NET, not a gate: it does not block a merge, and it cannot see a
  counterpart whose branch was never pushed. What it removes is the class of
  collision that no existing instrument reports at all.
- One asymmetry is promoted with it, because it decides whether the fence has
  anything to catch: a requirement written as an ABSENCE (`length === 13`,
  "there is no fourteenth") cannot detect a later lander, while the same
  requirement written as an IDENTITY against a DERIVED registry stops it red and
  prints the registration it is missing. Both spellings were measured, one week
  apart, on the same file.
