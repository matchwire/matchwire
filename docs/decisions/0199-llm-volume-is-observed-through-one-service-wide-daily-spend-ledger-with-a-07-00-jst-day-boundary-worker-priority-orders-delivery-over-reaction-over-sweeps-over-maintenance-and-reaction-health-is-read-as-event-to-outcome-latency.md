# 0199 — LLM volume is observed through one service-wide daily spend ledger with a 07:00 JST day boundary, worker priority orders delivery over reaction over sweeps over maintenance, and reaction health is read as event-to-outcome latency

Status: Accepted (2026-08-28)

## Context

The worker's LLM volume is shaped by each lane's own walk: the fit judgement
reads every pair inside a per-organization window, the revision proposal stops
at a small per-run count, and the reaction class (ADR-0198) makes the rest
event-shaped rather than cohort-shaped — a busy day of imports, summaries and
drafts fans out event-driven LLM work. Nothing in those walks says how much
the service spent today, and ADR-0198's consequence names this decision: the
daily spend ledger observes each lane through its composed per-run result.

What matchwire promises is that a candidate's pairs are read the night they
appear and that an employer's pairs are judged the night they appear. A stop
placed on the SERVICE-WIDE count of pairs — so many per run, so many per day
— breaks that promise in proportion to growth: every candidate added pushes
somebody's pairs to tomorrow, the deferral compounds, and the matching
experience degrades exactly where the product is succeeding. So the ledger
observes and never stops. Cost is held where it can be held without touching
delivery: at the provider's console limit and by the runbook's spend monitors
(`docs/llm-ops-runbook.md`).

Three constraints frame every choice here. Billing state must never reach
ranking, matching order, or disclosure (ADR-0133), so the ledger is an
internal operating-cost counter — never a customer-facing quota, never
connected to the organization relationship gate (ADR-0132) or edition gates
(ADR-0131). Model and effort selection stay inside ADR-0144: the ledger
counts how often the service calls, never with what. And the data layer is
the only mandatory infrastructure (ADR-0016; Redis is opt-in per ADR-0072),
so the ledger cannot stand on anything else.

## Decision

### The ledger: one service-wide daily spend ledger in Postgres, day boundary 07:00 JST — observed, never a stop

LLM volume is observed through a single service-wide daily ledger table in
`@matchwire/db` (one row per day × lane, unique on that pair, written by
atomic increment). Postgres because every worker process — however many the
runner later splits into — already sees the same database, and the ledger
must not add infrastructure the self-hosted minimum lacks.

Nothing reads the ledger to decide whether to call: no run reads today's
total, no run narrows itself to a remainder, no configured number turns a
day's work off. What bounds a run is its own walk — the per-round count of the
drafts for a candidate, the per-organization pair windows of the fit judgement
— and those bounds grow with the people and organizations they serve: the
candidate × job pair walks carry no service-wide per-run count. The revision
proposal keeps a small per-run count of its own because it is a per-job
proposal, not a pair walk.

Every LLM attempt lands on the ledger, whichever side starts it: the
worker's floors and reactions, and the calls a person's or a staff member's
own action starts on a screen or over MCP — a rewrite, a draft request, a
search interpretation, the brief guide, a condition compile. One seam in
`@matchwire/db` (`spendLlmAttempt`) is the entry point for all of them; the
worker re-exports it, the screen seams and the MCP tools take it in their
injectable dependencies with the request's database bound, so a press is
counted beside the floors without the web bundle carrying the worker's
modules. A press's own bound is the caller's rate limit or the input's own
ceiling (a condition add is at most twenty rows of bounded sentences);
nothing on a screen reads the ledger, so the buttons, the copy and the
refusals are the same on a busy day as on a quiet one.

Rows are attributed per lane — the worker's walks (the drafts for a candidate,
fit judgement, criteria derivation, brief revision, the nightly occupation
tidy, every model call an import makes on either tray) and the kinds of press
(rewrite, draft request, search interpretation, brief guide, condition
compile) — as observation and tuning input. Lanes are attribution, not
counters an operator sizes: there is one total for the service and a breakdown
beneath it.

The day runs 07:00 JST to 07:00 JST (22:00 UTC). Reactions happen in JST
daytime; the maintenance floors run in the deep-night window (ADR-0198), which
this boundary places at the **end** of the day, so one day's row reads as
"the reactions of a working day plus the floors that closed it".

The unit is LLM attempts (count), not tokens or currency: with models and
effort fixed per role (ADR-0144), attempts are a sufficient first-order proxy
for cost. A token-denominated ledger is a later refinement, justified only by
measured spend.

Accounting is after the fact: each attempt increments its lane the moment the
call completes, success or failure alike, so a crash mid-run loses at most
the in-flight call. A failing ledger write propagates — a database the ledger
cannot reach is a run that should stop, not spend unobserved.

### Worker priority: delivery > reaction > sweeps > maintenance, constants at the enqueue side

Queue order uses graphile-worker's `priority` (lower runs first) on a fixed
scale: delivery (mail transport, notification fan-out) −20, reaction (the
event-driven matching recompute, the interview-slot auto-answer, a person's
own import structuring) −10, unclassified default 0, sweeps (the LLM
catch-up floors, the match-recompute floor) 10, maintenance (revocation
recheck, partitions, purges) 20. The constants live in `@matchwire/schema`'s
queue module — the home of task identifiers and job-key helpers — so every
enqueue site (cron rows via the crontab priority option, `addJob` calls via
their options) carries the same value.

Priority reorders the wait queue only; running jobs are never preempted.
Together with the deep-night floor window (ADR-0198) this is the steady-state
answer to "protect delivery from LLM batches". What priority cannot absorb is
the trigger for splitting the worker, below.

### Concurrency and the split criterion: keep one runner until measurement says otherwise

Worker concurrency stays as ADR-0016 set it; neither the ledger nor priority
is a reason to move it. Splitting the worker into lanes is deferred until a
measured criterion fires: (a) delivery-lane enqueue→start wait p95 exceeds
about 60 seconds in daytime and the cause is observed to be LLM occupancy of
the concurrency slots, or (b) the LLM lane needs its own concurrency limit
driven by provider rate limits. The mechanism, when triggered, is a second
runner process with a partitioned task list — graphile-worker only takes tasks
on its own list, so process split equals lane split with no new
infrastructure, and the LLM-side runner can then carry its own concurrency
setting.

### Observation: cron monitors only prove floors alive; reaction health is event-to-outcome latency

Cron check-ins can only say a floor ran. Reaction-class tasks have no cron row
at all (ADR-0198), so reaction health is invisible to cron monitoring **in
principle**. The primary reaction metric is elapsed time from event to
outcome, per lane — a posting published → matching recomputed, a slot
proposed → the auto-answer, an import uploaded → the structured profile. The
task writing the outcome already holds the
event row's timestamp, so it records the latency through an observability seam
onto the standing OTel sink (ADR-0020); no new observation infrastructure. The
record is one span per first outcome, under one name, and the seam puts two
attributes on it — the lane and the elapsed milliseconds; either trace backend
receives it, and `docs/llm-ops-runbook.md` says how to read it. The ledger
itself is the third face: per-lane daily LLM spend is one SQL query away.

Restoring Sentry cron monitoring in production is a launch task, executed from
the private matchwire-ee queue (ADR-0115 boundary — no Sentry IDs or raw errors
in this repo). The checklist is fixed here as the design artifact:

1. Confirm the production worker carries `SENTRY_DSN` (without it every
   check-in is a no-op).
2. Confirm the first job-completion upsert creates/updates the monitors with
   the **code's current schedule** — the code is the source of truth, never
   Sentry's stored values.
3. Inventory monitor slugs on the Sentry side: delete slugs absent from the
   current task-id set, unmute muted monitors.
4. Route missed-check-in alerts to the private matchwire-ee queue (ADR-0115,
   label `sentry-sweep`).
5. Watch one full night: all deep-night monitors (maintenance, LLM floors,
   morning anchor, rhythm) green — then done.

## Alternatives considered

- **A daily stop above the ledger (retired)** — a configured number of
  attempts per day that every floor narrowed itself to and every reaction
  skipped its LLM stage at, plus a service-wide per-run ceiling on the
  assessment walk and the fit judgement. Removed: a stop on the total of
  candidate × job pairs defers somebody's pairs to tomorrow in proportion to
  growth, and the deferral compounds — the matching experience breaks exactly
  where the product is succeeding. The cost guardrail lives at the provider
  console's limit and in the runbook's spend monitors, where it costs delivery
  nothing. The environment variable `MW_LLM_DAILY_BUDGET` was removed, and the
  run-wide constant `MAX_ASSESSMENTS_PER_RUN` was removed with it; the
  per-person and per-organization bounds stayed.
- **Redis counter** — faster, but Redis is opt-in (ADR-0072) and absent from
  the self-hosted minimum; an observation every deployment has cannot stand
  on optional infrastructure, so it stands on Postgres (ADR-0016).
- **Per-lane counters an operator sizes** — creates a "how much per lane"
  tuning problem for a number nobody stops on; per-lane attribution covers
  observation.
- **Token- or currency-denominated ledger** — more precise but model-coupled,
  entangling the ledger with ADR-0144's selection; attempts suffice while
  effort is fixed per role. Kept as a measured-spend refinement.
- **00:00 JST day boundary** — puts the deep-night floors at the **head** of
  a day's row, splitting one night's floors from the working day they close;
  07:00 JST keeps a day's row readable as one day of the service.
- **Split the worker immediately** — complexity before measurement; priority
  plus the deep-night window covers the steady state, and the split has a
  written trigger.

## Consequences

- Total daily LLM spend is one SQL query away, per lane — the floors and the
  presses in one place — and is never the reason a candidate's or an
  employer's pairs wait, nor the reason a button greys out: a busy day costs
  more and delivers on time. The cost guardrail is the provider console's limit and
  the runbook's spend monitors, so a runaway day surfaces as an alert, never
  as silent deferral.
- The idempotency triad (digest short-circuit, UNIQUE ledger, natural keys)
  is load-bearing for spend: weakening a digest short-circuit now costs real
  money on every night's walk, not just duplicate work.
- The priority scale gives every future task a placement question ("which of
  the four bands?") answerable at enqueue time, and reviews can refuse a task
  whose band and class (ADR-0198) disagree.
- The split criterion turns "should the worker be split?" from taste into a
  measurement, and the latency seam supplies exactly the measurements it
  needs.
- Implementation merges in slices behind this decision: the ledger, the
  priority constants, and the latency seam are separable, and the composed
  per-run result already carries the seam the ledger reads (ADR-0198).
