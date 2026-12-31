# 0260 — Renovate rebases a branch only when it conflicts, and an automerge update merges on the green of the base it was built on

Status: Accepted (2026-11-16); revised in place 2026-12-24 — a branch that is red only because `main` was red is rebuilt at the request of the step that carries update pull requests, made by a label; revised in place 2026-12-24 — the step makes that request the same way in a repository that has no reader of update pull requests, and marks a red head there that a rebuild cannot help

## Context

Renovate decides when to rebase a branch it owns through one setting. Left to
its default, it picks by the kind of update: a branch whose update is
configured to automerge is rebased whenever it is behind the base branch by
even one commit, and every other branch is rebased only when it conflicts.
Renovate writes the outcome into each pull request body.

"Behind the base branch" is true again after every merge to `main`. An
automerge branch that can merge soon goes through that a handful of times.
One that cannot merge goes through it without end: a digest update of a rolling container tag
whose release-age check never finishes, or an update that stays red for a
reason the branch itself cannot repair. Each rebase moves the head, and each
new head starts every workflow a pull request starts. Three such branches,
measured over the day ending 2026-11-16 with 38 pushes to `main`, changed head
36 or 37 times each and started 1,381 workflow runs between them, the same order of runner
time as the day's ordinary development. The update schedule does not bound
this: it limits when Renovate creates a branch, not when it refreshes one.

What the rebase buys is a test of the update against the newest `main` before
Renovate merges it. Ordinary pull requests in this repository do not get that
test: the ruleset that guards `main` (0078) is configured without the
requirement that a branch be up to date, so a pull request merges on the green of whatever base it was built
on, and `main` itself is where a bad combination shows, every commit judged
by the full pipeline.

A second cost rode on the same head changes. The review workflow starts from a
completed run of another workflow and cannot filter by who pushed, so each
Renovate head started a review run that checked out the repository, installed
the toolchain, and only then refused the actor as not a person (0004, 0209).

## Decision

**Renovate rebases a branch only when it conflicts with the base branch. The
rule is set once, at the top level of the configuration, for every class of
update.** A branch that is merely behind is left alone. New upstream releases,
a conflict, and a request still refresh a branch. The maintainer makes a
request through the Dependency Dashboard or the pull request's rebase
checkbox.

**The step that carries update pull requests (0209) requests a rebuild by a
label, and only for a head that `main` made red.** It writes Renovate's own
label for the request, `rebase`, which Renovate removes when it rebuilds the
branch. It writes it when the head is red and every check that fails on the
head also failed on the `main` commit the head was built on and passes on
`main`'s tip, which is then a later commit. It asks once for a head, and at most ten
times in a run. "Behind `main`" is not the condition, because it is true again
after every merge: a head that is red for its own reason would be rebuilt
every morning, which is the loop this decision ends. A head rebuilt on a green
tip has a base on which its failing checks passed, so it cannot qualify a
second time. The request needs no verdict, so the step makes it the same way,
under the same conditions and limits, in a repository that has no reader of
update pull requests (0209).

**An automerge update merges on the green of the base it was built on.**
Renovate merges it when its checks are green and its release age has passed,
however far `main` has moved since. The combination of that update with what
merged in between is judged where every other combination is judged: on
`main`, after the merge. This puts Renovate's automerge on the same footing as
every other pull request rather than a stricter one, and it is acceptable for
the same reasons the ordinary rule is: the automerge classes are narrow and
low-risk, every commit on `main` is judged by the
whole pipeline, and a release is verified again before it reaches production.

**A workflow that refuses a bot-started run says so before it takes a runner.**
The review job carries the actor condition at the job level; the gate step
keeps the same condition and stays the authority, so the set of reviewed pull
requests does not change. The job condition also names the head's repository,
because the gate refuses a head in a fork. A maintainer's push to a Renovate branch (0209) is a
person-started run: it reaches the gate step, which decides it as it always
has.

## Alternatives considered

- **Keep the default and close the branches that loop.** The loop is a
  property of the class, not of three pull requests: the next rolling-tag
  digest or unrepairable red automerge branch rebases just the same, at
  several hundred runs a day each, until someone notices.
- **Never rebase.** A conflicted branch would then wait for a hand on the
  Dashboard, and conflicts on the lockfile are routine.
- **Narrow the rule to digest updates.** A non-digest automerge branch that
  stays red loops the same way, and the rule would live in two places.
- **Require up-to-date branches on `main`, making the rebase a real gate.**
  Every ordinary pull request would then need a rebase and a second full run
  before merging, which multiplies the cost this decision removes.
- **Have the step tick the branch's rebase checkbox on the Dependency
  Dashboard or in the pull request body.** The step would fetch a text that
  Renovate wrote, change one character and write the whole text back, while
  Renovate rewrites that text on its own runs, so either write can undo the
  other. The label is one write whose name is a constant.
- **Request a rebuild when any failing check, not every one, failed on the
  base.** One rebuild would clear `main`'s part of a mixed failure, and a
  head whose own failure is something else would be rebuilt for nothing each
  time a flaky check on `main` went red.
- **Keep rebasing but run the heavy workflows on Renovate branches only just
  before merge.** It needs a second way to satisfy the required checks, and it
  still leaves a head change per merge on every waiting branch.

## Consequences

- A Renovate branch's runner cost is bounded by how often its content changes,
  not by how busy `main` is. A branch that cannot merge sits still until whoever
  carries update pull requests (0209) reads it. A branch whose red `main` has
  since repaired does not wait for that: the step without a model
  (`packages/harness/src/update-apply.mjs`) writes the label `rebase` on it
  the next morning, and Renovate rebuilds the branch on the repaired base. The
  rebuilt head is a new head, so the 14 days of 0209's rule 4 are counted
  again for it.
- The request depends on Renovate's default label name. `renovate.json` leaves
  `rebaseLabel` unset; a value there would make the step's label a plain label
  that requests nothing.
- A check that `main` did not run on its tip defers the request to a later
  morning, and so does a tip that is still running it or still fails it. The
  step does not mark such a head for the maintainer in the meantime when the
  reader passed it (0209): it is red as its base was, and the request follows
  when the tip passes. A head that the reader declined does not wait: it is
  marked whether its checks are green, pending or red, and whatever the tip
  does. Only a rebuild that can be requested that morning comes first, because
  the request is made before any verdict is looked up, and the rebuilt head is
  read again. The wait has no end of its own: a check that `main` renamed or
  no longer runs on its commits never passes on the tip, and a head that the
  reader passed then prints `checks-red` every morning until someone reads it.
- Where no reader exists, nothing but a rebuild can come of the step for a
  red head, so the step marks at once, with `needs-human`, an untouched red
  head for which it cannot request one: a check that fails on the head did not
  fail on the commit the head was built on, or a rebuild was already requested
  for this head. A head that is red as its base was, while the tip does not
  pass those checks yet, waits there without the label as it does here, and
  prints `checks-red` until the tip passes or someone reads it.
- A failing row counts as the merge gate counts it (0007). A cancelled or
  failed row that another run of the same workflow on the head superseded is
  not a failing check of the head, so a fossil of that kind does not turn a red
  that `main` caused into the head's own. The step reads one page of the
  head's workflow runs for this, and forgives nothing when they fill it.
- Two updates that are each green alone but break together are found on
  `main` rather than on the second branch. The repair is an ordinary pull
  request; the detection is the full pipeline on `main`.
- A pull request body whose rebasing line names anything but a conflict means
  the configuration no longer says this. A test over the configuration holds
  the top-level value and refuses the setting anywhere else, under its current
  key, its older keys, or a preset that names rebasing; a preset that changes
  rebasing under another name is outside it.
- A bot-started review run ends as skipped rather than failed, with no job.
  A wrong condition there would skip every review and nothing would be
  approved: it fails closed and is visible on the next pull request.
- How long a rolling tag's digest waits, and why its release-age check can
  now finish, is ruled in 0192 (class 1d's residue).
