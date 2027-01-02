# 0016 — Background jobs: Graphile Worker

Status: Accepted (2026-06-23)

## Context

Background ingestion (re-indexing) and the AI coordinator's mechanical work
(notifications, the interview-slot auto-answer) need a queue; long multi-step
work, should it arrive, needs durable execution. The data layer is already Postgres (ADR-0010).

## Decision

Run background jobs on **Graphile Worker** (`@matchwire/jobs`) — a Postgres-backed
queue, so it adds no new infrastructure on top of the data layer (ADR-0010). A
typed task list (tasks: `rag:reindex_person` / `rag:reindex_job`) and a
`runWorker()` runner read `DATABASE_URL`. Graphile Worker owns simple "enqueue a task" work;
long, multi-step **durable workflows**, should such work arrive (ADR-0080),
run on DBOS (ADR-0049), not the queue.

**Concurrency**: the worker runs jobs with an explicit concurrency of
**5** by default — Graphile Worker's own default of 1 serializes the whole task
list behind one lane, so one slow job head-of-line-blocks everything.
`MW_WORKER_CONCURRENCY` overrides it within **1–10**; the ceiling is bound by
the two connection pools the worker rides (Graphile Worker `maxPoolSize`
default 10 and the `@matchwire/db` pg Pool default `max` 10 — beyond either,
connection waits become a new serialization point), and the default of 5 is
half that ceiling, leaving pool headroom for the backend HTTP processes
sharing the database. An invalid value (non-integer, out of range, empty)
**fails startup hard** — never a silent fallback to the default (the
explicit-over-implicit convention). Raising the ceiling means
raising the pools first, in this ADR. A job that waits on the `@matchwire/db`
pool waits at most its acquire bound (ADR-0265): past it the attempt fails and
the queue retries it. Graphile Worker's own pool is not that pool and carries
no such bound.

## Alternatives considered

- **DBOS**: also Postgres-native, but step-checkpointed durable execution rather
  than a queue — adopted for the AI coordinator's multi-step workflows (ADR-0049),
  while Graphile Worker stays the simple enqueue queue.
- **Trigger.dev**: best-in-class observability / replay, self-hostable — but more
  infrastructure than an enqueue queue needs, and durable multi-step execution is
  covered by DBOS on the existing Postgres. Not adopted.
- **BullMQ (Redis)**: would add Redis; no high-throughput need yet.
- **Inngest**: not self-hostable — rejected per the AGPLv3 / self-host thesis.

## Consequences

- Zero new infrastructure; jobs live next to the data.
- Clear split: simple enqueue work is Graphile Worker here; multi-step durable
  AI coordinator workflows are DBOS (ADR-0049). Both ride the same Postgres.
