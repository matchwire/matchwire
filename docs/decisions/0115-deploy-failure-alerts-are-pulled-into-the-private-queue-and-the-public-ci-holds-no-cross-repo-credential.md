# 0115 — Deploy failure alerts are pulled into the private queue, and the public CI holds no cross-repo credential

Status: Accepted (2026-07-19), revised in place 2026-10-04;
revised in place 2026-12-14 — the rule for Sentry-caused work is
stated here; amended 2026-12-31 — the daily reader of red runs files no
public issue for a red deploy, and the
quality writer no longer holds a stored token; amended 2027-01-01 — that
reader runs in CI and only counts a red deploy

## Context

Operational incidents must stay private when this repository opens to
the public. A failed post-promote smoke test and a blocked rc-verify
gate each used to file a public GitHub issue here. Both paths moved to
the private matchwire-ee issue queue. The requirement stayed the same.
Every failed release must reach the team without a public report.

The internal Sentry sweep instructions also used to live in a temporary
directory here. The team removed that document. The private matchwire-ee
repository now runs the `sentry-sweep` workflow and tracks Sentry incidents
in its issue queue with the `sentry-sweep` label and `sentry:<SENTRY-ID>`
body marker.

The first version of this decision (2026-07-19) had the public side PUSH:
each failing job `workflow_dispatch`ed the private queue's `deploy-alert.yml`
with a dedicated token that a person had to place by hand. Such a push is
silent when that step is missed: the alert step fails beside the deploy that
it should report, and the queue receives nothing. The push also covered only
rc-verify and smoke — a failed `migrate` or `promote` had no alert step at
all. A design whose safety depends on a manual credential step that nobody
is reminded of fails in exactly that way.

## Decision

- **Direction: the private side pulls.** matchwire-ee's `deploy-alert.yml`
  polls on a schedule (it asks for every 15 minutes; see Consequences for what
  GitHub delivers), reads the last 72 hours of runs of this repo's
  `deploy-prod.yml`, and files every failed run into that repository's
  `deploy-alert` queue — one thread per failure kind, the kind being the first
  failed job (`rc-verify`, `migrate`, `promote`, `smoke`, else `other`). A run
  marker keeps a run attempt to one write however many polls see it. The
  script and its tests live in matchwire-ee (`scripts/deploy-alert-poll.mjs`),
  which homes the routing rules; the scheduled job is dropped at its `if:`
  unless the repository variable `DEPLOY_ALERT_ENABLED` is `true`, the same
  gate shape as the Sentry sweep below, so unsetting it is the kill switch.
- **The queue records a red deploy, and the daily reader of red runs files no
  issue for it.** The issues of this
  repository are public, and a public history of failed production deploys is
  operational incident content. So `main-reds.yml`, which files the other
  failures, says in its log only how many jobs of `deploy-prod.yml` it left
  out (ADR-0262). `mw-main-reds` prints the red job by its key
  (`deploy-prod.yml#smoke`, for example), and the daily run `repair-main-reds`
  tells the maintainer how many there were and when the newest one started.
  Without that, a red deploy could go unread: nothing reads the
  private queue on a schedule, and its thread per failure kind stays open, so a
  repeated failure is one more comment on a thread that is already there. The rule for the run is in
  [the harness guide](../rules/agent-harness.md). The workflow holds no
  credential but its own token, so the boundary below is unchanged.
- **Credential boundary: this repo's CI holds no credential that reaches
  another repository**, and `deploy-prod.yml` carries no alert step and no
  `issues: write`. The reader is matchwire-ee's `DEPLOY_ALERT_SOURCE_TOKEN`, a
  fine-grained token whose only permission is Actions: read on this one
  repository, placed there by matchwire-infra's IaC rather than by hand; queue
  writes use matchwire-ee's own workflow token. Nothing a run carries reaches
  the queue except validated values — kind, tag, SHA, run URL; never the run's
  title, logs or error text.
- **Fail-loud**: a failed action is never a silent skip. A poll that cannot
  read this repo's runs (reader missing, expired, or refused) files one
  watcher issue in the same queue and ends red; a poll whose write fails ends
  red and the next poll retries it. Because every poll exercises the reader,
  a lost credential surfaces on the next poll GitHub delivers — not on the
  next failed deploy, as it did under the push.
- **Ordered rollout**: the watcher merges first and is measured (a real past
  smoke failure replayed through it files exactly one issue; a second poll
  files none), and only then does `deploy-prod.yml` lose its dispatch steps
  — so there is never a window with no alert path.
- **Relocation**: when the production deploy moves to a private repository
  , nothing in this repo's deploy wiring needs to travel for
  alerting; the watcher's source row (repository and workflow) is the one
  line that changes.
- **Sentry sweep schedule gate**: the sweep's scheduled runs in matchwire-ee
  (`.github/workflows/sentry-sweep.yml`) are dropped at a job's `if:` unless
  the repository variable `SENTRY_SWEEP_ENABLED` is `true`; the variable is set
  only after one live `workflow_dispatch` run of that repository's
  `sentry-sweep` workflow succeeds, so a schedule never runs an unproven sweep,
  and unsetting the variable is the kill switch.
- **Sentry-caused work stays off the public surfaces.** It is tracked only in
  the private matchwire-ee queue (label `sentry-sweep`, body marker
  `sentry:<SENTRY-ID>`, filed by that repository's `sentry-sweep` workflow),
  never in this public repository, its GitHub Issues included. A fixing PR
  states `Fixes <SENTRY-ID>` in its body, because the GitHub integration
  resolves the Sentry issue when the release deploys. Public surfaces (PR
  body, commit, branch, test names) carry the bare ID only — never a Sentry
  URL, an error message or a stack trace.

## Alternatives considered

- **Keep filing public issues** — leaves operational incident history on the
  public repo forever; violates the OSS posture. Also rejected for rc-verify
  alone: the requirement does not distinguish failure kinds.
- **Deposit the dedicated fine-grained PAT the first version named** — needs a
  person to issue and place the token, and a second watch for its expiry.
  A push also only fires from jobs that carry the step. The reader the pull
  uses is also a dedicated token, but it is placed by IaC and exercised by
  every poll (Fail-loud), so its absence is a red run within hours, not a
  silent step.
- **GitHub App** — cleaner rotation, but creating the App and placing its
  private key is the same kind of manual step, for one narrow read.
- **File a public issue carrying only the bare run number** (the default
  `GITHUB_TOKEN` suffices) — still leaves a public history of failed
  production releases, which this decision exists to remove. The same reason
  keeps a red deploy out of the public `main-red` label, where the daily
  reader files the other reds.
- **File the red in a private tracker for the loop to carry** — an earlier
  version did so in Linear. This repository now tracks its work only in its
  own GitHub Issues, and the private queue already records the failure.
- **Reuse a token the public repo already holds** (`RELEASE_PLEASE_TOKEN`) —
  a broad credential used outside its purpose.
  The daily reader needs no such token, because it holds no credential of this
  repository's CI and writes the red only in its report.
- **Leave the queue as the only home of a red deploy** — the first form of
  this decision. Nothing reads that queue on a schedule, so a red deploy could
  wait there unread.
- **Wait for the deploy to move to a private repository** — that
  issue has several blockers including manual work, and alerts stay at zero
  until it merges; the queue stays in matchwire-ee afterwards, so the pull
  survives the move unchanged.
- **Keep the push alongside the pull** — the push stays red without its
  token, and two paths leave it unclear which one is authoritative.
- **Poll every 5 minutes, or every 30–60** — 5 minutes triples the runner
  minutes for little earlier discovery; 30–60 minutes is slow against a
  release cadence of several releases a day. 15 minutes was taken — as the
  interval asked for; the delivered cadence is GitHub's (Consequences).

## Consequences

- The public repo carries zero operational incident content and zero
  cross-repo credentials for alerting; the record of each red deploy lives in
  the private matchwire-ee queue, and no issue here names it.
- The next morning's report names a red deploy to the maintainer, on one line
  per failed job however many releases repeat it. The queue still hears of
  it first, hours after the run. No loop picks up the repair by itself, so the
  maintainer has to read the report and start it.
- Alert latency is GitHub's scheduled-dispatch latency, which on a small
  private repository is hours, not the 15 minutes the cron asks for: GitHub
  throttles and drops scheduled runs (matchwire-infra's ADR-0016 recorded the
  same on its `*/15` automerge cron), and matchwire-ee's watcher got ten
  scheduled runs between 2026-10-31T16:10Z and 2026-11-02T13:53Z, 3–8 hours
  apart; the first scheduled run after the schedule gate opened came 3h43m
  after the flip (measured with `gh run list --event schedule`). The 72-hour
  read window is what keeps that gap from losing a failure: a failed deploy is
  filed by the first poll that runs — hours later in what was observed — and
  is lost only if no poll at all runs within 72 hours of the run's creation
  (GitHub promises no bound). Faster delivery would need a trigger from
  outside the schedule, an event the public side sends or an external
  scheduler, and either needs a credential reaching matchwire-ee — the one
  this decision removes from the public side.
- Alerting depends on matchwire-ee's watcher running. A broken watcher shows
  as its own red scheduled run (GitHub's workflow-failure notification), the
  same residue the Sentry sweep's schedule accepts; it is not covered by the
  queue. A run whose conclusion is `cancelled` is not filed: a deliberate
  cancel is a human act, but whether a job that reaches its `timeout-minutes`
  reports `failure` or `cancelled` has not been measured here — if the latter,
  a timed-out deploy is the same residue (the push never covered it either: a
  timeout cancels the `failure()` steps that would have sent it).
- The reader runs in a scheduled job that executes only a repo-local,
  builtin-only Node script, and it can read nothing but this repository's
  Actions. If this repo becomes public, matchwire-ee's own workflow
  token can read the runs and the reader secret is revoked.
- A negative pin (`scripts/sentry-migration-contract.test.mjs`) keeps
  `deploy-prod.yml` from regaining `issues: write` or a `gh issue` command.
