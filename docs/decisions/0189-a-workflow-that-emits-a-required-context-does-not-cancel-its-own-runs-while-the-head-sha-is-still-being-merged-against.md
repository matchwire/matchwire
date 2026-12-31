# 0189 — A workflow that emits a required context does not cancel its own runs while the head SHA is still being merged against

Status: Accepted (2026-08-22); amended 2026-09-05 — the workflow-contract test suites retired (ADR-0220); amended 2026-12-01 — the two registered exceptions are held by a test that runs their starts through GitHub's queue rather than by pins of their text; amended 2026-12-06 — `pr-title.yml`, whose cancelled row held Renovate's merges, drops its group too; amended 2026-12-20 — `sast.yml` drops its group too

## Context

GitHub matches required status checks by NAME and reads a cancelled row as
not-green, while the merge gate (ADR-0007) forgives a cancelled row that has a
green sibling. The two disagree exactly when one head SHA carries both a
cancelled and a successful row for the same context name, and the server wins:
the merge is rejected with `N of M required status checks are cancelled.`

A stacked series manufactures that state on purpose. `gh stack sync` performs a
SINGLE atomic push carrying one refspec per layer; a layer nonetheless receives
two `pull_request` runs on one head SHA whenever its BASE branch moved in that
same push, which a cascade rebase does to every layer except the bottom one
(ADR-0150). Two runs on one SHA plus a `concurrency` group that cancels the
older one is a cancelled required row on a SHA the merge is still judged
against — a fossil, distinct from the harmless cancellation of a run that a
NEWER push superseded.

The two are distinguishable after the fact — a fossil has a sibling run on the
same head SHA — and telling them apart is what makes the cost legible. Measured
over a seven-hour window of `pull_request` runs: the four cheap drift gates of
that window (`agents-sync`, `db-docs`, `llms`, `openapi`) produced 19 fossil rows and not
one useful cancellation, on runs whose successful median was under two minutes.
`ci.yml`, at a successful median of 8.5 minutes, produced 7 fossils and 5
useful cancellations.

Every count above is of `pull_request` runs. A push to `main` is a different
population: one commit starts one run, so no head there carries two runs and no
merge is judged against it, and a run cut by the next merge is not superseded
in the sense a pull request's older head is — nothing later judges that commit.
Measured over 6.4 hours and 20 pushes to `main` on 2026-11-15, with all of them
in one group keyed by the ref: 5 of the 19 finished runs were cancelled by the
next merge, after 6.3 to 10.1 minutes of a run that takes 8.9 to 13.8. The
integration lanes had finished in all five; what was lost was the `vrt` verdict
on five commits and the `check` verdict on three, and with them the turbo cache
entries those jobs then saved in their post step (ADR-0062), which a cancelled
job does not reach. Running the five to the end would have added 17 to 22
job-minutes, about 65 to 80 a day at that merge rate.

`e2e.yml` emits two required contexts, `e2e` and `fixed-quality`, and with no
group a run on a head the next push had replaced ran to the end. Measured over
26.6 hours on 2026-11-15 and 16, on runners where a run takes a median of 13.6
minutes: of 209 finished runs, 167 were on a head that was later replaced, 70
of those were still running when the next head's run started, and together
they ran 431 minutes past that point — about 390 a day, 313 of the 431 on
three open Renovate pull requests that were rebased 44 times each. A run that
had already finished before the next push, the other 97, has nothing to cut.
Over 1,212 runs from 2026-11-01 to 2026-11-16, one head carried two runs 37
times: every pair started within two seconds, on a stack layer whose base is
another pull request's branch, and no pull request based on `main` had one.
Which run of such a pair a group cuts is not fixed. In `ci.yml`, whose pull
request group has the same shape, 39 heads carried two runs between 2026-10-25
and 2026-11-16; the next push cut both runs of 3, and of the other 36 the
newer suite's run was kept 32 times and cut 4 times.

`cancel-in-progress: false` does not buy an exemption. A run entering a
concurrency group cancels the PENDING runs already in it regardless of that
setting — documented behaviour, and the step this decision rests on that the
measured window cannot confirm, since every fossil counted there came from a
group set to `true`. The only shape with nothing to cancel is a workflow
carrying no `concurrency` block at all.

A required context is not the only row someone merges on. Renovate, with
`platformAutomerge: false`, merges its own pull request only when every check
run on the head is `success`, `skipped` or `neutral`, and reads a cancelled
row as pending, green sibling or not. `pr-title.yml` emits no required
context, but it ran under a group keyed by the pull request with
`cancel-in-progress: true`, and its `edited` trigger starts a run without
moving the head. Measured over 2026-12-04 and 05: of 337 `PR title`
runs, 102 were cancelled, every one of them by a run on the same head and
none by a newer head; the pairs came from a body edit landing seconds after a
push, or from bot body edits repeating on a head that stayed put (one head
carried 17 runs). On 2026-12-06 five of sixteen open Renovate pull requests
were held by nothing but such a cancelled `commitlint` row, and the first
whose cancelled run was re-run by hand was merged by Renovate.

Three more workflows that emit a required context cancel under a group:
`mutation.yml`, `dco.yml` and the secret scan's workflow. Read on 2026-12-14
over the latest 1,000 runs of each, a cancelled pull request run had another run
of the same workflow on the same head 10 times in `mutation.yml` (runs from
2026-11-30), 8 times in `dco.yml` (from 2026-12-01) and 3 times in the secret
scan's workflow (from 2026-12-06); the other run on that head ended green in 8,
8 and 3 of them. The secret scan's workflow also runs on a push to `main` under
a group keyed by the ref, and 14 of its 411 runs on `main` in those eight days
were cancelled. Whether any of these rows held a merge was not read.

`sast.yml` ran under a group with `cancel-in-progress: true`, keyed by the ref
for a pull request. Read on 2026-12-20 over its latest 200 runs, which start at
2026-12-19T22:30Z, 23 pull request runs were cancelled. On 18 heads a cancelled
run stood beside another run of the same workflow. A successful pull request run
takes a median of 80 seconds on a two-core runner.

## Decision

**A workflow that emits a required context may cancel a run of its own only
when that run is a pull request's run on a head that a later run of the same
pull request replaced.** The default, and the no-cancel rule the workflows'
comments name, is no `concurrency` block at all, neither at workflow level
nor on the job that emits the context: that is the only shape that cancels
nothing. A workflow that declares a group is an exception to that default,
and a cancelled required row that its group leaves on a head being merged
against is repaired downstream by the stack merge path's repaint (ADR-0007).

Read on 2026-12-21, the ruleset requires twelve contexts. One is the status
`claude-approved`, and nine workflows emit the other eleven. `cla.yml`,
`pr-title.yml`, `merge-hold.yml` and `sast.yml` carry no `concurrency` block.
The other five declare a group with `cancel-in-progress: true`: `ci.yml`,
`e2e.yml`, `mutation.yml`, `dco.yml` and `secret-scan.yml`.

`ci.yml` and `e2e.yml` are the two registered exceptions to that default:
each is registered with its reason, runs expensive enough that superseded
ones must be cut, and a test holds each to cutting only a replaced head's
run. Each exception
covers the workflow's pull request runs only. `ci.yml`'s group is keyed by the
ref for a pull request and by the commit for a push to `main`, so a run on
`main` shares its group with no other run: the next merge does not cancel it,
no pending run is displaced, and every commit on `main` gets every job's
verdict, with `check` not cut before it saves the turbo cache. `e2e.yml`'s
group is keyed by the ref for a pull request and by the run's own id for a
manual dispatch, so a run someone started by hand shares its group with no
other run: it cuts nothing and nothing cuts it. No push comes after the
latest head, so a run on it always finishes.

`scripts/workflow-concurrency.test.mjs` holds both exceptions to this by
running them: every start a workflow declares becomes a run, two and three
runs arrive in every order, the workflow's group and each job's group are
evaluated the way GitHub evaluates them, and a run may be cancelled only when
it is a pull request's run on a head a later run of the same pull request
replaced. A new trigger is judged by where its runs land, so one that would
let the next run cut a run on `main` is red, and a pull request activity that
starts a run without moving the head, such as `edited` or `labeled`, is red
because that run cuts the one in flight on the same head. A job that calls
another workflow brings a group the test cannot read, so it is refused. The
drift gates that had a workflow each carried no `concurrency` block, so no
path cancelled them. When they became steps of `ci.yml`'s lanes, they
inherited its registered cancellation, which adds no row of theirs, because they
no longer emit one.

`mutation.yml`, `dco.yml` and `secret-scan.yml` are not registered, and the
test does not read them, so nothing holds their starts to cutting only a
replaced head's run.
`mutation.yml`'s group is keyed by the ref. `dco.yml`'s group is keyed by
the pull request, and its `ready_for_review` trigger starts a run on a head
already there, which cuts the run in flight on that head. `secret-scan.yml`'s
group is keyed by the ref for a push to `main` as well, so there the next
merge's run cuts the run before it.

`pr-title.yml` emitted no required context when #6977 applied this rule,
and it carries no `concurrency` block: Renovate merges only when every
row is green, and the `edited` trigger starts a second run on a head already
there. What its group bought, a stale title's red not
outliving a fix, it keeps by reading the title at run time and by the gate forgiving a red with a
later `success` of the same workflow on the same head (ADR-0007).
The same test runs its pull request activities in every order and holds that
no run is cut.

`sast.yml` emits a required context (ADR-0039) and follows the default: it
carries no `concurrency` block, so its row on a head that is still being merged
against always carries a verdict. Its runs are too short to earn an exception.
The same test runs its pull request and push starts in every order and holds
that no run is cut.

Each of those workflows carried a comment naming this rule where a
`concurrency` block would go; the required-context names live in matchwire-infra's ruleset
(ADR-0078). The sweep that derived and pinned both from the tree was retired
2026-09-05 (ADR-0220).

## Alternatives considered

- **Set `cancel-in-progress: false` on the drift gates.** Rejected: it
  leaves the group in place, and a pending run in a group is cancelled whatever
  that flag says. It would look like the repair while leaving a cancellation
  path open.
- **Key a pull request's concurrency group on the head SHA.** Rejected, and it
  is backwards on both sides: two runs on ONE SHA land in the SAME group and
  still cancel each other, while two different SHAs land in different groups
  and lose the cancellation that was worth having. Actions offers no "cancel
  only when the SHA differs" predicate. Neither side applies to a push to
  `main`, where one commit never has two runs and no cancellation was worth
  having, which is why the commit is the key there.
- **Keep one group on `main` and set `cancel-in-progress: false` for it.**
  Rejected: a third run entering the group cancels the pending second one, so
  three merges in a row leave the middle commit without a verdict, and each
  run waits for the one before it.
- **Leave `main` in the ref-keyed group.** Rejected: a quarter of the commits
  on `main` went without a `vrt` or `check` verdict and without their cache
  entries, to save about 65 to 80 job-minutes a day.
- **Rename the jobs so the four `check` contexts stop colliding.** Rejected in
  ADR-0078, on four grounds — the first being that it removes no rejection,
  since one cancelled `ci.yml` run turns three required contexts cancelled with
  no collision involved.
- **Drop `ci.yml`'s cancellation on pull requests too.** Together with dropping the groups of
  `e2e.yml`, `mutation.yml`, `dco.yml` and `secret-scan.yml`, this is the only change that makes the fossil count
  structurally zero and would retire the repaint. Rejected as the default
  because it is a spend decision, not a correctness one: over the measured
  window it would have added roughly 100 minutes of runner time every seven
  hours for `ci.yml` alone. Recorded as the open lever rather than closed off.
- **Retire the repaint now that the source is repaired.** Rejected: five
  workflows keep their cancellation on pull requests, so fossils keep
  arriving, and the repaint is the only mechanism that clears one without a
  human.
- **Have the newer head's `e2e.yml` run cancel the older head's run itself
  (`gh run cancel`), with no group.** It would leave a cancelled row only on
  the replaced head, so a same-head pair would both run and nothing would need
  a repaint. Rejected: it needs `actions: write` on the workflow token, which
  ADR-0007 refuses because that permission also deletes runs and their logs,
  and a `pull_request` workflow runs the YAML the pull request's head supplies.
- **Have a job on a replaced head step aside by itself, with no group** — read
  the pull request's current head before the suite and end when it differs.
  Rejected: a push that arrives once the suite has started, which is nine
  tenths of the job, finds nothing left to stop it, so most of the measured
  431 minutes would stay.
- **Skip `PR title`'s job on an `edited` event that left the title alone,
  and give those runs a group of their own**. A skipped row is
  green to Renovate and to the gate, and body edits would stop costing runner
  time. Rejected: a Renovate update that changes the title and the head
  together still puts a `synchronize` run and a title `edited` run in one
  group, and any group with two runs in it cancels the pending one. Only no
  group leaves no cancelled row; the skip can be measured on its own later as
  a spend change.
- **Wrap `gh stack sync` so it pre-empts the second run.** Rejected: the sync
  pushes once already, so there is nothing to fold, and a wrapper would run the
  repaint on every sync instead of only on the syncs that were rejected.

## Consequences

- The drift gates ran to completion on every push, including superseded
  ones, until they joined the CI lanes. At a sub-two-minute median that was the cheap side of
  the trade, and it removed the majority of fossil required rows at the source
  rather than repainting them afterwards. As steps of `ci.yml`'s lanes they
  emit no row of their own, so a cancelled `ci.yml` run leaves the same rows
  it always did.
- An `E2E` run on a head the next push replaced is cut when the next head's
  run starts; the latest head's run and a manual run always finish, so what a
  merge is judged against does not change. A stack layer that gets two runs on
  one head used to run both to the end and now keeps one: where the cut run is
  the newer suite's, about one pair in nine by `ci.yml`'s count, the cancelled
  `e2e` and `fixed-quality` rows are what GitHub reads, the stack merge is
  refused once, and the repaint re-runs that `E2E` run. Outside a stack the
  latest head carries only a cancelled `E2E` row when someone re-runs an older
  head's run by hand, which enters the same group; that stays blocked until
  the latest head's run is re-run, as it already does for `ci.yml`.
- Every commit on `main` carries its own `CI` verdict, so the commit that
  turned `main` red is readable from the run list, and a job on `main` that
  ends green always reaches its cache save. The price is `CI` runs on `main`
  overlapping when merges arrive faster than a run finishes: two at the
  measured rate, three in a burst.
- A new workflow whose check-run name matches a required context answers the
  cancel question in review: no gate in this repository holds a workflow's
  text against the required-context names, which live in matchwire-infra's
  ruleset (ADR-0078), and GitHub matches on a job's `name:` before its id.
- `mutation.yml`, `dco.yml` and `secret-scan.yml` can leave a cancelled required
  row on a head that is still the latest, and no test turns red when a new
  trigger of theirs adds another way to.
- `PR title` runs every time it starts, cancelled runs included: about 102
  more runs over the two measured days at a 33-second successful median,
  roughly half an hour of a two-core runner a day. A head created before
  #6977 keeps the cancelled rows it already carries, because a new run adds
  a row and removes none; those are cleared by re-running the cancelled run
  once. A repository that calls the workflow gets the change when its pin
  moves, and the pull request that moves the pin already runs the new file.
- `SAST` runs to the end on every push, superseded ones included. At the
  measured rate that finishes 23 more runs in about 16 hours, at most half an
  hour of a two-core runner.
- The rejection this decision reduces is not eliminated: the five workflows
  that keep a group still produce fossils, and one of them being the latest
  row for a required context is still enough for the server to refuse a stack
  merge.
