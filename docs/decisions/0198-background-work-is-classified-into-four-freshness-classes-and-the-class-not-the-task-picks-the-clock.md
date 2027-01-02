# 0198 — Background work is classified into four freshness classes and the class, not the task, picks the clock

Status: Accepted (2026-08-27)

## Context

The worker's recurring schedule grew one task at a time, each picking its own
hour by looking at which hours were taken — a collision-avoidance heuristic,
not a design. The cost surfaced in the AI coordinator's lane: a nightly walk
answered an event (a posting went live, a person saved new conditions, a
proposal arrived) up to a day late, because a cadence chosen for
load-spreading was silently also deciding user-facing latency. Two different
questions — "how fresh must the OUTPUT be?" and "when is the machine idle?" —
were being answered by one number.

The first event-driven correction — the owner-keyed match recompute, enqueued
on the write itself and folding per owner under a replace-mode job key — makes
the question unavoidable: what remains of the daily walks, and how should the
next batch choose its clock?

## Decision

Every recurring or event-driven background task is classified into exactly one
of four freshness classes, and the class — never the individual task — decides
its scheduling shape:

- **Reaction (reaction)** — the output answers a specific event a person caused or
  is waiting on. Shape: event-driven enqueue at the moment of the event, never
  a cron row; per-subject job keys fold bursts. Instances: the owner-keyed
  match recompute (`match:recompute_owner`, enqueued on the writes that
  change what matches — a posting published, a person's conditions saved),
  the notification delivery for an event a person is waiting on (a proposal,
  a mutual, an interview slot), the AI coordinator's interview-slot auto-answer
  (enqueued on the slot's arrival, answered inside the person's registered
  availability), and `notifications:capacity_edge` (the per-(organization,
  job) capacity-edge check: the consumption is announced after its commit
  through the edition's after-commit hook bundle, and the EE module's hook
  enqueues the task in a transaction of its own. Its notifications
  are reaction-produced and fire one worker hop after the commit).
  A reaction task's daily-walk sibling is thereby demoted to a FLOOR: a
  catch-all for events the wiring missed, passing already-reacted work
  through idempotency (digest short-circuit, UNIQUE ledger, natural keys) —
  never the primary latency path.
- **Following (tracking)** — the output follows external state that moves on its
  own, and staleness is bounded by the polling interval. Shape: minute-family
  cron (the `*/N * * * *` rows: message digest, the interview scans and
  sweeps, conversion nudges, evaluation reminders, billing auto-replenish).
- **Rhythm (rhythm)** — the output is consumed by humans on a human rhythm
  (daily or weekly), so it anchors to a MORNING instant in the users'
  timezone (JST for this product), arriving before the workday rather than
  after the nightly idle. Instances: the daily credit-integrity scan
  (09:00 JST) and the weekly market benchmark (Monday 08:00 JST after the
  schedule change below).
- **Maintenance (maintenance)** — the output serves the system itself (integrity,
  recomputation, re-indexing, purges, partition upkeep) and no human
  waits for it at a particular instant. Shape: deep-night JST, spread across
  the idle window. Conforming instance: the nightly full match recompute —
  also the standing precedent for "event-driven primary, nightly walk as
  safety net": the owner-keyed recompute reacts, the nightly pass is the
  floor.

The daily catch-all walks are classified **Maintenance** — they are the reaction
class's floor, not a delivery mechanism — and their scheduled instants move to
the deep-night window accordingly; that migration is a
consequence of this classification, not a separate decision. Conforming
instances beside the match recompute: the person's nightly scan → assess →
execute chain (`agent:candidate_scan`, `agent:candidate_assess`,
`agent:candidate_execute`), whose reaction pair is `agent:person_cycle`, and
the employer's nightly `agent:job_fit_scan`, which chains the brief-revision
walk (`agent:brief_revision_scan`) behind it and whose reaction pair is
`agent:job_fit_rejudge`.

**The nonconforming ledger.** The crontab predates this classification and
fires in UTC, so at decision time several instants disagreed with their
class's shape: several maintenance-class dailies (re-indexing, revocation
recheck, partition maintenance, signup purge) landed in JST daytime, and the
weekly benchmark in a JST evening. The schedule has since changed. The
maintenance dailies now run in the deep-night JST window, the reaction paths
are event-enqueued with the cron rows demoted to safety nets, and the
benchmark anchors to Monday morning JST — leaving the ledger empty. The rule
stands: a nonconforming instant is named debt,
never precedent for choosing an hour by crontab-scanning. One adjacent
boundary stays deliberately unmigrated: the per-job monthly matching-cap
window folds over UTC months, a customer-visible billing contract rather
than a schedule, adjudicated separately from this ADR.

**Notification timing discipline.** A notification's send instant follows the
class of the work that produced it: reaction-class work notifies immediately
(the event is the moment), while a notification produced by a walk or any
maintenance-class pass is held to a morning floor — 07:30 JST — because a
03:00 push about a person's own career is the schedule leaking into the
product. The floor's implementation is the walks' own 07:30 JST
anchor: every walk-produced notification is born in a morning-anchored pass
or the benchmark fire, so the passes' instants ARE the floor and no
delivery-layer delay mechanism exists. This axis is ORTHOGONAL to ADR-0147's
notification WORK classification (what kind of attention a kind demands):
0147 decides which channels a kind may ride, this ADR decides WHEN a
background-produced send may fire.

**New-batch procedure.** A unit adding a recurring or event-driven task first
rules which class it belongs to — by asking who waits for the output and what
bounds its staleness — and only then picks the shape that class prescribes
(event enqueue / minute cron / morning anchor / deep night). Picking an hour
by scanning the crontab for a free slot is the anti-pattern this ADR retires.
A task that seems to need two classes is two tasks (the match-recompute
precedent: an owner-keyed reaction plus a nightly floor).

## Alternatives considered

- **Move the walks earlier / tune cron hours case by case** — keeps latency
  coupled to load-spreading and re-litigates every hour choice; rejected
  because the walk can never be the reaction path at any hour, only a fresher
  floor.
- **One global "event bus" refactor making everything event-driven** —
  maintenance and tracking work has no meaningful event to ride, and a bus is
  a new moving part; rejected in favor of classifying and keeping cron where
  cron is right.
- **Per-task notification send windows** — configuring quiet hours per kind
  duplicates the same judgement N times and drifts; rejected for one
  class-derived rule (reaction = immediate, walk-produced = morning floor).

## Consequences

- New batch work starts with a classification argument instead of a crontab
  scan, and reviews can refuse a task whose class and shape disagree.
- The reaction class makes the daily walks' role explicit (floor, not
  delivery), which licenses moving them into the deep-night window and
  anchoring person-facing sends to the morning floor without
  re-deciding anything.
- Event wiring for the reaction class arrives incrementally, one event at a
  time (a posting published, a proposal, a mutual, a slot); until a given
  event is wired, the floor's latency is the fallback — degraded, not broken.
- The LLM work a person's own event triggers for them (an import to
  structure, a summary or draft asked for) is reaction-class too, so its
  spend is event-shaped rather than cohort-shaped; the cohort-shaped LLM
  walks (the staff's fit judgement, the brief-revision proposal) are the
  Maintenance floor under their reaction pairs;
  the daily spend ledger that observes both (ADR-0199) reads each run's
  composed per-run result.
