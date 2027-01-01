# 0074 — Worktree lifecycle uses shared safety predicates for targeted cleanup and idempotent sweeps

Status: Accepted (2026-07-03), amended 2026-08-16 — merge safety is not liveness, and the ORDER of a targeted clean is the dispatcher's duty, not a predicate this script can grow

## Context

The unit harness creates a worktree and branch per unit. Without lifecycle
cleanup, merged and abandoned units accumulate full dependency/build copies as
well as git refs. Cleanup is not equivalent to `git branch -d`: squash merges
do not place the unit branch tip in `main` history, even though the merged PR
proves the branch is safe to remove.

Several sessions and tools may share one repository. A cleanup mechanism must
therefore prove git safety, refuse dirty or active work, and avoid relying on a
model's judgment about `-D` or an inferred owner.

## Decision

Worktree creation and cleanup are deterministic scripts behind `just`, with one
shared safety definition in `packages/harness/src/worktree-safety.mjs`:

- A removable worktree must be clean and its branch tip must be merge-safe:
  either an ancestor of `origin/main` or the recorded head of a merged PR. The
  merged-PR check asks GitHub, and only one answer removes anything: a list
  that holds a merged PR whose head is this tip. A list without one, or the
  422 GitHub gives for a commit it does not know, is a refusal.
- Every other outcome of that read is "could not ask", never a refusal: an
  exhausted quota, a 5xx, no response, a body that is not the list, a status
  nobody expected, a missing `gh`. The cleaner then says which read failed and
  why — for a quota, the time it may be read again — deletes nothing, and
  `worktree-clean` exits 3 where a refusal exits 1. That run is repeated
  later; nothing is deleted by hand on its account. The sweep skips the tip
  under the same sentence, counts it in its last line, still exits 0, and
  after a quota answer asks GitHub nothing more in that run.
- A worktree that contains another worktree of the same repository stays, and
  the line names the inner one. `git worktree remove` would delete both, and the
  status of the outer one does not show the inner one when a `.gitignore` rule
  covers it. An inner entry whose directory is gone stops nothing. Neither tool
  looks at any other ignored file, a checkout of another repository included: it
  goes with its worktree, so whoever wants to keep a report or the screenshots
  under `artifacts/` copies them out first.
- A worktree that somebody locked stays, because neither tool takes off a lock
  that the sweep did not set. `worktree-clean` refuses it before it looks at the
  directory, and names the reason of the lock, if it has one.
- A worktree without its `.git` file stays. Git would answer for a checkout
  around it, so both tools look for the file before they ask git for the status.
  Its entry stays for `git worktree repair`. Whoever does not want the worktree
  back deletes the directory, and the sweep then drops the entry, unless the
  entry alone holds a commit.
- Current branches and the worktree from which cleanup runs are never removable.
  A refusal deletes nothing and returns a reason.
- Safety is derived from git state, not a branch prefix, path convention, or
  guessed agent owner, so it applies equally to `just worktree`, Claude Code,
  Codex, and Gemini worktrees.

The lifecycle has three commands:

- **Create:** `packages/harness/src/worktree-create.mjs` behind
  `just worktree <name> [branch]` starts from fresh `origin/main`, or, when
  `origin` itself (`git ls-remote`, not a remote-tracking ref that an unpruned
  fetch leaves behind) holds the branch, continues it from its tip with that
  upstream, so a build resumes a draft whose worktree was cleaned; a local
  branch of that name stops it. It carries the
  allowed local files, and runs `pnpm install --frozen-lockfile` before the
  first edit so local guards are active. In worktrees the agent apps create
  themselves, the `ensure-deps` hook installs unless the marker of a completed
  install matches the lockfile and names that worktree, and it reports install
  failures loudly. A marker that the desktop app copied from the original
  checkout names that checkout, so it does not count. The
  SessionStart, format and stop hooks call it on Claude Code and on Codex. On
  Claude Code, SessionStart and the format hook install into
  `CLAUDE_PROJECT_DIR`, which the desktop app points at the original checkout,
  so a desktop-app worktree gets its dependencies only from the stop gate. The
  gate installs into the session's worktree, and then checks it, at the first
  stop when that tree holds a tracked change or a commit that no remote
  reaches.
  The explicit `--owned` GitHub mode attaches the validated reserved canonical
  branch, or resumes only the requested same-path checkout with its descendants.
  It preserves local changes and carry-overs, rejects occupied/wrong branches and
  changed ownership/ref, and revalidates before install. Empty reservation trees
  do not establish merge safety: the commit must satisfy the same SHA predicate.
- **Targeted clean:** `packages/harness/src/worktree-clean.mjs` behind
  `just worktree-clean <name> [branch]` removes exactly the just-merged unit's
  worktree and branch. It looks for the worktree by the branch and, only when
  no worktree has that branch checked out, by the path that `just worktree`
  gives. A worktree found by its path can hold another branch, or a detached
  HEAD whose commit no branch holds. So the cleaner applies the merge-safe rule
  to the commit that the worktree has checked out as well as to the tip of the
  named branch, and removes nothing unless both pass. A branch that the command
  did not name stays. It is idempotent and never broadens into a sweep.
- **Backstop sweep:** `packages/harness/src/worktree-sweep.mjs` behind
  `just worktree-sweep [max_age_min]` examines every worktree and local branch,
  deletes only entries that pass the same shared safety predicate, prints a
  reason for every skip, and continues past individual failures. A worktree
  whose directory is gone, or whose status git cannot read, is such a skip. The
  sweep drops the entry of a directory that is gone, that entry alone, and the
  next sweep judges its branch. It never runs `git worktree prune`, which would
  also drop entries that the sweep did not judge. When the directory or the
  `.git` file is gone and HEAD was detached, the entry can be all that holds a
  commit. The sweep keeps such an entry while its commit is not merge-safe and
  no local branch contains it, and the line names the commit. It locks the entry
  with a reason of its own, because git prunes no locked entry, `git gc`
  included. Once the commit is merge-safe or on a branch, or somebody repaired
  the worktree, a later sweep takes that lock off, and it drops the entry if the
  directory is gone. `worktree-clean` takes the sweep's lock off for a worktree
  that passed every check. Worktrees younger
  than the idle-since threshold (default 60 minutes, based on checked-out tip
  time or root mtime) are skipped. Worktree-less branches need no activity
  window because merge-safe plus not checked out is the full proof. Concurrent
  sweeps in one repository are outside the contract.

`DELIVERY.md` §Verify and record completion runs targeted clean after it confirms merge and updates the
issue. What the loop knows at that point is WHICH UNIT MERGED, and that proves
the branch is safe to delete — never that the worktree is unused. Confusing the two cost a builder its checkout. The cleanup ran
while the child was still measuring in the tree, so the child's shell
lost its cwd, fell through to another checkout, and ran `pnpm install` there.
Ordering the clean after that child's completion notification is therefore a
duty of the dispatcher which receives it (`DELIVERY.md` §Verify and record completion), not a predicate
this script can grow — see Alternatives considered. The sweep is an idempotent
maintenance backstop for hand-cleaned or abandoned residue; it is not the
normal post-merge trigger.

Repository-level delete-branch-on-merge is on: GitHub deletes a merged head
branch and restacks a native stack's children (ADR-0076). Remote-branch
cleanup and local worktree cleanup are separate responsibilities.

## Alternatives considered

- **Prompt-only cleanup or a skill** — leaves the destructive checks and force-
  delete choice to model judgment on every run. The predicates are small,
  deterministic, and testable, so they belong in code.
- **Force-delete when a session ends** — can destroy unmerged or dirty work and
  cannot account for squash merges safely.
- **A blind "delete everything merged" sweep** — may race live sessions. The
  accepted sweep shares the exact targeted safety predicate and adds an idle
  guard; it never infers ownership.
- **Only targeted cleanup** — misses abandoned app-created worktrees,
  worktree-less merged branches, and units cleaned outside the loop. The sweep
  closes those residue classes without weakening the primary path.
- **GitHub delete-branch-on-merge plus manual local removal** — does not remove
  local worktrees. (The setting covers only remote branches, as ADR-0076 explains.)
- **A liveness guard inside targeted clean** — rejected on measurement
  , and the measurement is inventoried here so the next reader's
  intuition meets it instead of re-proposing. Three candidate signals were read
  against real worktrees whose true state was known independently, from
  the output of `git worktree list` and the issues marked as started. Every one of them
  fails toward a false clear, the same direction as the accident. Root mtime read 67
  minutes old on a worktree whose builder was mid-run, because writes into
  subdirectories never advance the parent's mtime and a `pnpm check` leaves no
  trace at the root. The `.git` index mtime is the signal that looks best and
  is the one to resist hardest: it caught that same running builder at 33
  seconds, but read 100 minutes old on a live unit with five open PRs, because
  a child between tool calls writes nothing at all — the quiet,
  waiting-on-a-measurement state the accident happened in. Processes holding
  the tree as their cwd numbered zero on that same live unit, for the same
  reason; and `lsof` reports holders for trees that no longer exist (a `node`
  process still pointed at a directory that had already been deleted), so it
  also fails the other way: one forgotten dev server inside a worktree would
  refuse every legitimate clean from then on, and `lsof +D` costs 3–4 seconds
  over a unit worktree's ~23,600 files. A detector that
  misses the exact state which caused the accident is not a guard but a false
  assurance, and worse than none — the next reader believes this path is
  watched.
- **Reusing `worktreeActivityAgeMs` (the sweep's idle guard) for targeted
  clean** — rejected. Targeted clean runs immediately after the merge, so the
  tip commit is always minutes old and the predicate would refuse every
  legitimate clean. It works in the sweep only because the sweep repeats; in a
  one-shot targeted clean its meaning inverts.
- **A lock file the child creates and removes on exit** — rejected. A child
  killed, or cut off by a session or spend limit, always leaves the lock
  behind, and from then on nothing can be cleaned. In an unattended loop a
  stale lock is worse than no guard.
- **`test -d <worktree> || exit 1` at the top of every child shell block** —
  rejected as a rule. It blunts the symptom (a missed `cd`) without preventing
  the deletion, and repeated instructions to write the same preamble had
  already proved unreliable. Its content survives as the stated reason in
  `DELIVERY.md` §Verify and record completion: a worktree that disappears does not stop the child.
- **Stop at every ignored file, or at a list of them** — rejected. A list of
  what may go stops at the output of every new tool. A list of what must stay
  would hold `artifacts/`, and then the clean of a unit with screenshots would
  stop each time. A list of deleted names after the fact saves nothing.
- **Keep `git worktree prune` and lock the entries to keep before it** —
  rejected. The prune drops everything that git calls prunable at that moment:
  also a worktree whose directory disappeared while the sweep asked GitHub, and
  one that lost only its `.git` file, which `git worktree repair` can still
  restore.

## Consequences

- Normal merged units leave no local worktree or branch residue, while the
  sweep safely converges residue from interrupted or manual flows.
- Dirty, unmerged, current, recently active, or unprovable work survives with a
  diagnostic; the failure mode is disk clutter rather than data loss.
- GitHub's answer is required to prove squash-merged branch tips that are not
  ancestors of `origin/main`; while it cannot be had those entries remain
  untouched, and the cleaner says that it could not ask rather than that the
  tip is unmerged.
- Claim markers cannot be untracked files in a worktree root because they make
  the worktree dirty. The claim-before-write convention therefore uses commits
  (ADR-0075).
- The division of labour is explicit. These scripts prove git safety and infer
  no owner, as above; WHEN a targeted clean may run — only after the child that
  used the worktree has reported completion — belongs to the dispatcher that
  receives that notification (`DELIVERY.md` §Verify and record completion). A clean fired on merge alone
  is a dispatcher bug and will not surface as a refusal here, so the fence has
  to live where the notification does.
- Worktrees of one repository share its stash list, and no predicate here
  can guard it. On 2026-12-28 a child of one run popped the stash entry of
  another unit's builder, and that builder's `git stash drop` then removed the
  child's entry. Neither edit was lost, only because each entry could still be
  read by its commit SHA. `agent-runtime` therefore forbids `git stash` in a
  worktree and names a patch file as the way to set an edit aside.
