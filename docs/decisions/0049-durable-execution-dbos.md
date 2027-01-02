# 0049 — Durable execution: DBOS Transact

Status: Accepted (2026-06-27)

## Context

Long multi-step work — an import that spans minutes, an AI coordinator flow that
waits on a party's answer for days, should such work arrive (ADR-0080) — must
survive deploys, restarts, and failures,
resuming from the last completed step, not restarting from scratch. This must
work identically self-hosted and managed (no orchestration SaaS), and the data
layer is already Postgres/Neon (ADR-0010, ADR-0029).

## Decision

Use **DBOS Transact** (TypeScript, MIT) for durable execution. It is an embedded
**library, not a server** — it checkpoints workflow/step state to the **existing
Neon Postgres** and auto-resumes incomplete workflows on restart. No separate
orchestration cluster, queue daemon, or new infrastructure: it rides the same
Postgres in both deployments, so the backend never forks managed vs self-host.

## Alternatives considered

- **Temporal**: powerful, but requires an externally-orchestrated server cluster —
  heavy to self-host and operate solo. This is the decisive architectural contrast
  ("Postgres-backed library vs externally orchestrated server").
- **Restate**: a separate runtime/broker to run — same self-host weight problem.
- **Self-hosted Inngest**: rejected earlier (ADR-0016) as more infra than needed.
- **Graphile Worker alone (ADR-0016)**: a great queue, but a queue is not
  step-checkpointed durable execution for long multi-step workflows.

## Consequences

- Durable workflows add zero infrastructure beyond Postgres; fully self-hostable.
- Relationship to ADR-0016: **Graphile Worker stays for simple "enqueue a job"
  work; multi-step durable workflows go to DBOS, should such work arrive (ADR-0080).** Whether DBOS
  eventually subsumes Graphile Worker is left to revisit at implementation.
- One caveat: DBOS's paid **Conductor** control plane is recommended for
  multi-executor distributed recovery, but it is **optional and off the critical
  path** (apps run normally without it). Single-executor self-host is fully
  open-source; revisit only if running multiple worker replicas at scale.
