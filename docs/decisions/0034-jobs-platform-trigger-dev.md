# 0034 — Durable jobs platform: Postgres-native (no external jobs SaaS)

Status: Accepted (2026-06-24)

## Context

ADR-0016 runs background jobs on Graphile Worker (Postgres-backed, zero new
infra). A from-scratch infrastructure survey rated dedicated jobs platforms
(Trigger.dev especially) highly for long multi-step work that waits,
possibly for days, on a party's answer. This ADR records the platform-class decision
that follows: where durable execution lives.

## Decision

**Keep the whole jobs/durable-execution substrate Postgres-native; do not adopt
an external jobs SaaS.** Two tools, both on the existing Postgres:

- **Graphile Worker** (ADR-0016) for simple "enqueue a task" work.
- **DBOS Transact** (ADR-0049) for long, multi-step **durable** workflows
  (checkpoint/resume, waits on a party's answer), should such work arrive
  (ADR-0080).

Both are libraries on the database we already run, so the managed and self-host
deployments are built from the **same Dockerfiles** with no proprietary,
managed-only primitive in the critical path (the AGPL / self-host thesis).

## Alternatives considered

- **Trigger.dev (Apache-2.0, self-hostable)**: TypeScript-native with
  checkpoint/resume, Realtime Streams (SSE token streaming), Waitpoints
  (indefinite human-review waits), OTel tracing, and a built-in dashboard — the
  strongest external option. Not adopted: it is a separate platform to operate,
  and DBOS provides durable execution as a library on the existing Postgres,
  with Graphile Worker covering the queue. Revisit only if a run-observability /
  replay UI or Realtime token streaming becomes a hard requirement.
- **Inngest**: rejected — not self-hostable on equal terms (forks managed vs
  self-host).
- **Temporal**: powerful, but an externally-orchestrated server cluster — too
  heavy to self-host and operate solo (see ADR-0049).
- **BullMQ (Redis)**: a possible later add for heavy-throughput pipelines, not a
  durable-workflow engine.

## Consequences

- No new infrastructure; a defined Postgres-native split (queue vs durable
  workflows) that self-hosts unchanged.
- The job envelope / contract stays portable, so swapping in a different engine
  later is incremental if a concrete need ever overrides the self-host thesis.
