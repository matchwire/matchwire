# 0179 — Loop instruments live in one checkout — the main worktree, fast-forwarded on every wake, never forced

Status: Accepted (2026-08-16), amended 2026-08-22 — P3 asks the fast-forward question with `merge-base`, so a graft boundary classifies as `shallow` (or `unrelated`) instead of as divergence and no degenerate commit count is printed; every refusal names the drifted instruments; and the script is kept free of non-`node:` imports so it runs straight from an `origin/main` blob — which corrects this ADR's own claim that a blob is not something `node` can execute; amended 2026-12-13 — the `main-sync` recipe dropped its presence check, which no checkout could reach; amended 2026-12-20 — "No install after a sync" is replaced: a sync installs when the lockfile is not the one installed last

## Context

The backlog loop reads its runbooks (`LOOP.md`, `AGENTS.md`,
`harness/.apm/skills/*/SKILL.md`) from the main worktree and RUNS its instruments —
`packages/harness/src/watch-pr.mjs`, `packages/harness/src/automerge-stack.mjs`,
`packages/harness/src/compact-progress.mjs` — from it too.
Nothing on the machine ever advances that checkout. Merges happen on GitHub, so
`git fetch` moves `origin/main` while the working tree stays exactly where it
was, and no other path writes it: `just worktree` cuts unit worktrees from a
fresh `origin/main` and never touches the main one.

The main checkout sat at a commit 22 behind
`origin/main` when the defect was filed and 30 behind when it was re-measured —
a strictly growing drift, an ancestor of `origin/main` the whole time, meaning a
plain fast-forward would have closed it at any moment.

The harm has two layers, and the second is the dangerous one.

- **A stale runbook reads fine.** The checked-out `agents/commands/unit.md`
  contained zero occurrences of the flake-baseline discipline added in
  two subsequent changes. Nothing reported the missing rule.
- **A stale instrument exits 0 and returns a plausible falsehood.** That
  checkout's `watch-pr.mjs` predated the cancelled-run supersede rule
  (`78abb09bf`, #2358), so it reported `check FAILED` for fossil runs a green
  sibling had already superseded. It woke Gate 2 on false reds all night, and
  the attempted fix went after the symptom (`--ack-standing`) because the cause
  was invisible — the instrument's VERSION. Fast-forwarding the checkout and
  re-running the same PR with the same arguments turned the output into
  `superseded … forgiven`, which is what identified it.

`watch-pr.mjs` can run stale precisely because it has no npm dependencies — it
imports `node:child_process` and its sibling `supersede-cancelled.mjs` and
nothing else. The checkout's SHA alone decides its behavior there, so
`node_modules` freshness is no protection. A repository that installs the
instruments as `@matchwire/harness` is the other case (§Decision).

Two things made this a decision rather than a bug fix. First, the canon itself
was lying: `LOOP.md` step 1 said "`git fetch` first so you are not reasoning off
a stale checkout" — but `git fetch` does not move a checkout by one byte, so
that sentence claimed a protection it could not provide. Second, adding more
prose cannot fix this class of defect: **the staler the runbook, the more surely
the rule for detecting staleness is the part that is missing from it.** A
sentence saying "if you are stale, re-read from `origin/main`" is absent exactly
when it is needed.

CI cannot see any of this. CI always runs from a fresh checkout, so "the `main`
on this machine is old" is unobservable there by construction.

## Decision

**The loop has ONE instrument shelf — the main worktree — and every wake starts
by fast-forwarding it.**

- **`packages/harness/src/sync-main-checkout.mjs`, behind `just main-sync`.** It resolves the
  main worktree from `git worktree list --porcelain` (so it runs correctly from
  any checkout), fetches `origin`, checks its preconditions, and then performs
  the only command it has that moves the checkout:
  `git merge --ff-only origin/main`. (The fetch runs first and writes refs —
  that is the half which was never the problem.)
  It prints the before/after SHAs and how many commits it advanced, is a no-op
  when the checkout and its installed dependencies are already current, and is therefore safe to run unconditionally — the same
  contract as `compact-progress.mjs`.
- **It refuses; it never forces.** Three preconditions, each of which aborts
  before the working tree is written: the main worktree is on `main` (P1), it has no
  modified TRACKED files (P2), and local `main` carries nothing `origin/main`
  lacks (P3). On a refusal the checkout's HEAD, working-tree status, HEAD
  reflog, and stash list are all unchanged — asserted case by case in
  `packages/harness/src/sync-main-checkout.test.mjs`, because a non-zero exit alone would
  also be produced by a script that reset the tree and then complained.
  `reset`, `checkout`, `stash`, `branch -f`, and `push` are never run.
- **P3 is asked as `git merge-base --is-ancestor HEAD origin/main`, never as a
  commit count** (amended 2026-08-22). Where the two tips share no
  ancestor, `git rev-list --count origin/main..HEAD` returns the entire length
  of local `main` and its mirror returns the entire length of the remote —
  measured on this machine as 1803 and 651 against a true `behind` of 813 — so
  the count reads as divergence on a checkout where nothing local was ever
  written. Not-an-ancestor therefore splits three ways: a merge-base exists →
  `diverged` (unchanged); none and `--is-shallow-repository` is `true` →
  **`shallow`**; none and not shallow → **`unrelated`**. The last two print no
  ahead/behind numbers at all, because there is no ancestor for a number to be
  measured from, and each names an executable fold — `fetch --unshallow` /
  `--deepen=<n>` for the first, and for `diverged` a park-push-verify sequence
  rather than "resolve that yourself". `main-sync` still never runs the
  unshallow itself: it is an unbounded fetch on the maintainer's checkout, the
  same objection this ADR used against a cron job.
- **Every refusal states how stale the shelf is** (amended 2026-08-22,
  #2749). It prints how many of the loop's own instruments differ between the
  shelf and `origin/main`, a capped sample of paths and the degraded-mode
  instruction below. [The sync script](../../packages/harness/src/sync-main-checkout.mjs)
  runs `git diff --name-only HEAD origin/main --` over the paths in
  `INSTRUMENTS`. They include both installed copies of the loop manual and
  the root path for checkouts that still keep a copy there.
  A two-tree diff contains no merge-base, so it answers
  correctly in exactly the states where the counts do not — measured here as
  106 drifted instruments, `packages/harness/src/watch-pr.mjs` among them, while every count
  around it lied. The success paths print nothing: a fresh shelf has nothing to
  report. Per-instrument telltales inside `watch-pr.mjs` and friends stay
  rejected — staleness is still detected in one place.
- **The instrument runs without the shelf** (amended 2026-08-22).
  `packages/harness/src/sync-main-checkout.mjs` is kept free of every non-`node:` import, so

  ```
  git fetch origin && git show origin/main:packages/harness/src/sync-main-checkout.mjs \
    | node --input-type=module -
  ```

  executes the CURRENT instrument inside a checkout that does not contain it.
  The stale checkout we inspected lacked both the script and the `main-sync`
  recipe that runs it. You can check a stale checkout with
  `git ls-files packages/harness/src/sync-main-checkout.mjs` and
  `git grep '^main-sync:' -- justfile`. When both return no matches, the command
  above reads the script directly from `origin/main`. A test checks that the
  script imports only Node built-ins because the stale checkout cannot supply
  its dependencies.

- **Untracked files never block a sync.** The untracked loop ledger
  (ADR-0110), `.env` (ADR-0125), and `graphify-out/` are exactly what must
  survive one. P2 is nonetheless stricter than git's own `--ff-only`, which
  only guards files the merge touches: the point is not to move a checkout out
  from under the maintainer's work in progress.
- **On every wake, not once per loop.** `LOOP.md` step 1 requires it at
  rehydrate, and §Liveness self-heal gains **(d) refresh the instrument shelf**.
  Rehydrate alone is insufficient — a Gate 2 wait lasts hours and starts
  `watch-pr.mjs` again many times inside it, which is precisely the window the
  measured harm occurred in. Self-heal is the loop's only
  unconditional-on-every-wake list, so it is the only place this cannot be
  forgotten.
- **Two legal shelves, and one banned one.** Runbooks are read from, and
  `scripts/*.mjs` are run from, the main worktree or the in-flight unit's own
  worktree — never an orchestration worktree under `.claude/worktrees/…`, which
  sits on a `claude/…` branch, cannot be fast-forwarded, and (measured with
  `git worktree list`) drifts exactly like the main checkout did. "Nobody
  updates this long-lived checkout" describes two kinds of directory, not one.
- **A refusal degrades the loop; it does not stop it.** Every refusal cause is
  maintainer-side state in a checkout the loop does not own, so stopping is out
  of proportion. Degraded means: read runbooks with
  `git show origin/main:<path>`, run instruments from the in-flight unit's
  worktree, and attach the refusal reason to the next maintainer-visible ask.
  A dispatch prompt may hand a subagent the main worktree's absolute path only
  when `main-sync` succeeded in the same turn.
- **A sync installs when, and only when, the lockfile is not the one installed
  last** (amended 2026-12-20). This bullet used to say "No install
  after a sync", because the instruments had no npm dependencies. That does not
  hold where the instruments ARE a dependency: a repository that runs them as
  `pnpm exec mw-*` (ADR-0250) got the new `harness.config.mjs` from the sync and
  kept the old reader of it. On 2026-12-20 matchwire-ee's main checkout
  synced to a commit that pins 30.309.3 with 30.304.1 installed, and
  `mw-scheduled-runs plan` refused the new configuration as an unknown key. The
  SessionStart hook cannot cover it, because it runs before the sync.
  - Once the checkout is at `origin/main`, the script runs that checkout's
    deployed `ensure-deps` hook with `--wait`. The hook owns the lock, the marker
    and the install command, so there is no second mechanism, and the script
    stays free of imports. The checkout's own copy is the one that fits what was
    just pulled.
  - The marker holds the digest of the lockfile installed last and the path of
    the checkout it was installed in. The same digest in the same checkout
    means no install, so the old objection, an install on every wake, still
    stands and is still met. A checkout that was already current is compared too:
    an earlier sync, or a `git pull` by hand, may have left it stale.
  - A missing marker does not prove a stale install, only that nothing is known.
    It is treated as the hook treats it: one `pnpm install --frozen-lockfile`,
    which changes nothing where everything is in place, and then a marker.
  - An install that is already running there is waited for, up to five minutes,
    and the marker is read again. The marker records the lockfile as it was
    before the install began, so an install that a sync overtakes does not pass
    for one of the new lockfile.
  - A refusal installs nothing. An install that fails, one that is stopped after
    ten minutes, or a wait that runs out, exits 1 with the reason and says that
    the checkout itself did advance. None of them writes the marker, so the next
    sync tries again. The call that starts the hook has a limit of 20 minutes, a
    backstop longer than the wait and the install together (ADR-0178).

## Alternatives considered

- **Have the dispatch prompt point subagents at a dedicated worktree instead**
  — rejected on three counts. It does not touch the second harm at all: the
  orchestrator has no unit worktree, and `watch-pr.mjs`, `automerge-stack.mjs`
  and `compact-progress.mjs` all run at times when no
  unit exists — redirecting where text is READ leaves the executable stale. It
  needs an order inversion, since runbooks are read before any worktree is
  created. And it is self-undermining: the rule "read from the dedicated
  worktree" would itself live in a document that goes stale.
- **Read canonical text with `git show origin/main:<path>`** — adopted as the
  degraded path for runbooks. This ADR originally added "and it cannot work for
  instruments: a blob is not something `node` can execute"; **that half is
  wrong and is withdrawn** (amended 2026-08-22). `node
--input-type=module -` executes a module from stdin, so a blob runs fine —
  the real constraint is that module resolution has no file to resolve
  RELATIVE to, which bites only a script with non-`node:` imports. Removing
  the one such import makes the blob run work, and it is now the mechanism the
  bootstrap depends on.
- **Fast-forward once at loop start** — rejected. The measured harm happened
  inside a multi-hour Gate 2 wait, after the loop had started.
- **A cron job, daemon, or git hook that fast-forwards on a schedule** —
  rejected. It would move the maintainer's checkout at times nobody is
  watching. Binding the sync to the loop's wake keeps the actor and the
  observer the same.
- **Prose only — tell `LOOP.md` to run `git merge --ff-only origin/main`** —
  rejected. P1/P2/P3 are not obeyed precisely when they live in prose, and this
  repo already writes every operation of this shape (worktree create/clean/sweep,
  ledger compaction) as a script plus a test.
- **Detect staleness in CI** — impossible by construction, as above. The guard
  can pin the script's fast-forward/refusal semantics and pin that the
  discipline is written in `LOOP.md` and the `unit` skill; it cannot
  observe a stale checkout. That is a limit of the failure mode, not a gap in
  the guard.

## Consequences

- The loop gains one unconditional command at each wake. It is idempotent and
  usually a no-op, it takes as long as an install when the lockfile moved, and it fires lefthook's `post-merge`
  (the `graphify-refresh` hook) when it does move — intended, and a silent
  no-op where graphify is not installed (ADR-0156).
- A maintainer with work in progress on `main`, or a checked-out feature
  branch, sees the loop announce a refusal and keep going in its degraded mode.
  That is the designed outcome, not a failure.
- Diagnosing a suspicious instrument observation starts with the checkout's
  SHA. "It exited 0" is not evidence that the version that ran was current.
- The rule that a stale runbook cannot self-diagnose generalizes: any future
  discipline of the form "notice that you are out of date" must be enforced by
  a mechanism, never by a sentence in the document that is out of date.
