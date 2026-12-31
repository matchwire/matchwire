# 0086 — LLM ops alerting: a scheduled poll reads Langfuse and files into a private ops-repo issue queue

Status: Accepted (2026-07-03), revised in place 2026-12-25

## Context

ADR-0020 activated live LLM tracing (prod on Langfuse Cloud JP, dev
self-hosted) and deliberately left dashboards and degradation alerts as
"runtime setup". This decision covers the alerting layer: who evaluates the
data, where the thresholds live and where an alert goes.

What the choice has to respect:

- Langfuse can evaluate thresholds itself (its **Alerts**, on Cloud and on
  self-hosted version 4 and later). A person sets them in its UI. Langfuse's
  MCP server can read their definitions. Its public API cannot create or change
  them, and the UI keeps no history of a change.
- Langfuse sends an alert to Slack, PagerDuty, an HMAC-signed webhook or GitHub
  Actions. The GitHub target needs a GitHub token stored in Langfuse. Starting
  a workflow through `repository_dispatch` takes Contents: read and write, so
  that token can also push to the repository.
- A notification that is lost on its way leaves no trace in the queue, and
  Langfuse disables a target after 5 failed deliveries in a row.
- Langfuse's public API answers the same metrics and scores to a key pair that
  can only read.
- Industry practice (LangSmith, Datadog LLM Observability, Langfuse) converges
  on four monitor families — cost, latency, errors, and **evaluation-score
  quality** — and SRE practice separates urgent pages from queue-processed
  tickets; with a single maintainer and no on-call, tickets are the only
  sensible tier. Low traffic also breaks rate-based alerting (one failure in
  ten requests is a 10% "error rate"), so thresholds are count-based over
  long windows.

## Decision

**A scheduled workflow in the private matchwire-ee repo reads Langfuse and
files issues there.** The workflow `langfuse-poll` reads the metrics and scores
with a key pair that only reads, decides the severity in its own code and keeps
the issues of the label `llm-ops-alert`. Crossing an alert threshold files an
issue or comments on the open one, a recovery adds a comment, and a warning
stays in the run's log. The workflow writes the issues with the `GITHUB_TOKEN`
of its own run. No GitHub credential is stored in Langfuse, and no person
issues or renews one. This is the shape that ADR-0115 chose for deploy
failures.

**The monitors are code.** One list in the poll's script holds what each
monitor reads, its window, its filters and its thresholds. A change to it is a
reviewed commit, and Git keeps the history. The hosted service has no alerts in
Langfuse itself.

**Every run judges more than the last day again.** GitHub starts scheduled runs
late and drops some, so the gap between two runs varies. While the
gap is shorter than the hours that a run judges again, a rise in cost or errors
that began and ended between two runs is still found. The record that the poll
leaves in its issues keeps the rise from being filed twice.

**A failed read is reported and never counted as normal.** If the poll cannot
read a monitor, it still judges the others, files one watcher issue that names
the monitor and the reason, and ends the run red.

**Make quality monitorable by writing eval scores back.** The nightly eval
workflow reports aggregate scores (`promptfoo.pass_rate` and the other
eval-suite aggregates) to Langfuse via the ingestion API under
`environment: "ci"` — prod-traffic monitors exclude `ci`; the quality monitor
reads the score by name. The write-back is soft-gated on `LANGFUSE_*` secrets
and **non-fatal on failure**: the eval gate must not fail because the alerting
plane is down. The quality monitor reads an empty 48h window as 0 and alerts,
so it catches a sustained write gap.

The monitor inventory, the method for choosing thresholds, the review cadence
and the setup checklist live in `docs/llm-ops-runbook.md`. The steps that only
the hosted service can follow are kept in its private repository. The thresholds
chosen for the hosted service's cost, error-count and latency monitors are kept
in its private operations code and not in that guide. A published cost
threshold tells a reader how much spend raises no alert and how large the
operator expects spend to be.

## Alternatives considered

- **Let Langfuse push each alert to GitHub** — the first version of this
  decision. It alerts sooner, because Langfuse evaluates a short window every
  minute. It also stores a token that can push to a private repository in a
  third party's UI, needs a person to issue and renew that token, and keeps the
  thresholds where no review and no history reach them. With no on-call, the
  speed did not outweigh that.
- **Keep the push beside the poll** — the token stays, and two paths leave it
  unclear which one is authoritative.
- **Poll the state of Langfuse's own alerts** — the read-only key is enough, but
  the thresholds stay in the UI.
- **Start the poll from an external scheduler** — it would run on time, but the
  scheduler would hold a credential that reaches the private repository.
- **Issues in this repo** — matchwire is public/OSS-intended: operational
  alerts are tracker noise for users and leak cost/threshold details.
- **File alerts in an external tracker** — this would feed the work queue
  automatically. The proposed integration required the repository to hold
  a personal API key with access to the entire workspace. The maintainer
  declined that trade-off. A native GitHub Issues integration could connect
  the private queue later without storing a personal key in the repository.
- **Slack as the primary channel** — no GitHub token, but alerts die in
  chat: turning one into a work item is manual, the opposite of a ticket
  queue.
- **Self-hosted webhook receiver** — brings a public, HMAC-verified ops
  endpoint into the product app for something a scheduled workflow does
  without one.

## Consequences

- Degradation alerts become durable, deduplicated work items in a private
  queue, with recovery annotated on the same issue — no paging tier to
  maintain.
- An alert can come hours after the problem began, because GitHub delays
  scheduled runs (ADR-0115 records the same for the deploy watcher). The poll
  is not a stop on spending. The provider console's limit is (ADR-0199).
- Quality regressions on `main` surface as operational alerts within ~3 nightly
  runs, not on the next manual eval read.
- The alert path spans two repos: the poll and its thresholds live in
  matchwire-ee; this repo carries the score write-back, the runbook, and
  this ADR.
- A run that never starts leaves no red run and no issue, and a gap longer than
  the hours a run judges again can hide a rise. The hosted service's monthly
  review looks at the age of the newest run.
- The execution loop does not see the alert queue yet; wiring it (GitHub
  sync or loop extension) is deliberate future work, recorded with the hosted
  service's private guide.
