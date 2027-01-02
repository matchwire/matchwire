# 0028 — App hosting: Railway

Status: Accepted (2026-06-27)

## Context

The React Router 7 frontend and the TypeScript backend workloads have different
runtime shapes: preview-per-PR for the UI; long-lived MCP connections from the
parties' agents, the AI coordinator's durable jobs, and token streaming for the
summary/draft features on the backend. We want one host that serves
both well, gives cohesive per-PR preview environments, and keeps the managed
deployment close to the self-host topology (the AGPL self-host thesis).

## Decision

**Run the web, backend, and worker on Railway.** Railway hosts all three as
containers in one project: the React Router 7 frontend, the backend HTTP service
(the MCP endpoint the parties' agents connect to), and the AI coordinator worker
(notifications, re-indexing). Long-lived MCP
connections, token streaming, and a polling worker fit a long-lived container
rather than serverless functions, and a single platform
gives one mental model plus per-PR environments that clone the whole stack.

Deploys ride Railway's git integration; OpenTofu (ADR-0025) provisions only.

## Alternatives considered

- **Split the frontend and backend across two platforms**: best-in-class
  frontend DX for the UI, but it fragments previews into two systems that must be
  stitched and doubles the ops surface for a solo, pre-launch product.
- **A serverless-first platform**: long-lived MCP connections, durable
  execution, and a polling worker want long-running containers, and the
  durable primitives that would back the AI coordinator's multi-step work are
  proprietary and can't be self-hosted — forking managed vs self-host.
- **Other container PaaS (Render / Fly / Cloud Run)**: all viable container
  hosts; Railway is chosen for its DX and first-class per-PR environments that
  clone every service. Cloud Run stays the documented fallback (ADR-0047).
- **Self-managed Kubernetes**: far too much ops for a solo, pre-launch product.

## Consequences

- One platform to operate; each service is git-deploy + usage-billed and matches
  its workload.
- The frontend/backend boundary (streaming protocol) must be defined explicitly.
- The container topology mirrors the self-host Docker/Compose stack, so managed
  and self-host are built from the same Dockerfiles; the all-Railway,
  shared-Dockerfile architecture (PR environments, Cloud Run fallback) is
  ADR-0047.
