# 0257 — The CI duration that is held to fifteen minutes is the time from a pull request's push to the last job finished on its head, and a day is read by its median over the ordinary pull requests when someone asks

Status: Accepted (2026-11-15)

## Context

A pull request's wait is held to a target of fifteen minutes, and "fifteen
minutes of CI" had four readings that differ by tens of minutes on the same
pull request: until the required checks finish, until every job started on the
head finishes, until the review has answered as well, and until the merge. The
only duration the repository printed was one job's own elapsed time (ADR-0227
sizes that job's critical path), so the target named no number anyone could
read the same way twice.

Everything the four readings need is on the head commit. A commit's check
suites carry their creation time, and the suites of the apps that react to a
push are created with it, seconds before any workflow starts. A suite's check
runs keep the earlier attempts of a re-run, each with its start, its end and
whether the pull request's rules require it. The review runs from the default
branch and so leaves no check run on the head; its answer is the time the
approval label was added, which is in the pull request's own timeline.

The target is consulted when someone is deciding about CI — a job that has
grown, a lane to split or fold, a runner to change — and not on any schedule.

## Decision

- **The duration held to fifteen minutes is the time from the push to the last
  job finished on the head** — every check run, required or not, re-runs
  included. The push is the creation time of the head commit's earliest check
  suite. A job that finishes after the merge is not waited for by anyone and is
  counted apart, not in the duration. A skipped job never ran and is not a job.
  Every run on the head counts, whatever started it: a workflow that runs
  again when the title is edited is a later attempt of its job, and an edit
  long after the push moves the duration the way a re-run does.
- **A day is read by the median over the ordinary pull requests merged on
  that calendar day in Japan time.** Ordinary means the head branch is not
  Renovate's or release-please's. The 90th percentile, the maximum and the
  number of pull requests over fifteen minutes may be read beside the median
  and judge nothing; a stack layer that waits overnight for the layer below
  moves them by design.
- **The other three readings carry no threshold**: required checks only,
  through the review, and to the merge.
- **The reading is done when someone asks, with `gh api`.** Whoever needs the
  number reads the head's check suites and check runs, and the label history
  when the review matters, for the pull requests in question. No schedule
  reads it, no instrument in the tree computes it, and nothing announces it.
  A reading that could not get every head it names is not a median.

## Alternatives considered

- **Judge the required checks only.** It is the reading the merge gate uses,
  and it hides the jobs that are not required but still occupy runners and
  still delay the last green mark a person waits to see.
- **Read every day on a schedule and announce a day above fifteen by a red
  run.** The red run reaches only whoever reads the Actions list. Measured
  from 2026-11-15 to 2026-12-03: the scheduled reading ran 18 times and ended
  red 18 times, and none of those reds was read.
- **Hold an instrument in the tree (`ci-duration`, with a `just` recipe) and
  run it only by hand.** It is code, tests and exports held for a question
  asked a few times a quarter, and the same timestamps are one `gh api` call
  per head away. The maintainer ruled it out on 2026-12-02.
- **Measure each pull request when its runs finish (`workflow_run`).** It
  starts a job per pull request per workflow and competes for the concurrency
  the measured jobs need.
- **Keep a history on a branch and plot the trend.** It needs a write
  permission and answers a question nobody has asked; a past day is readable
  on demand.
- **Take the mean, or judge the 90th percentile.** One stack layer that waits
  overnight for the layer below would move a day on which every other pull
  request took twelve minutes.

## Consequences

- A slow day is noticed by whoever is waiting on CI, or by the issue that
  measures a job; nothing reports it on its own.
- The target and its definition stay the shared number that other decisions
  compare a job against (ADR-0045, ADR-0062, ADR-0264).
- A re-run counts against the day it was merged on, however long ago the push
  was, so a long-lived stack shows as an outlier on the day it merges.
