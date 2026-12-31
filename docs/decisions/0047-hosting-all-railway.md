# 0047 — App hosting architecture: all-Railway, same Dockerfiles

Status: Accepted (2026-06-27)

## Context

Railway is the host (ADR-0028). This ADR records the architecture that choice
implies. Two properties drive it: (1) the backend must be a **portable container**
so the managed and self-host deployments are built from the SAME Dockerfiles (the
AGPL self-host thesis) — which rules out any proprietary durable primitives (workflow / queue
engines) that can't be self-hosted; and (2) the value of a single platform with
cohesive per-PR preview environments that cover the whole stack.

## Decision

**Run everything on Railway: the React Router 7 frontend, the backend HTTP service, and
the worker, all as containers in one Railway project.** Managed and self-host
build the **same Dockerfiles**, so the managed deployment mirrors the self-host
Docker/Compose topology exactly (one build definition, one mental model; the
managed image additionally carries the Enterprise Edition, ADR-0249). This
makes Railway's **PR Environments — which clone ALL services (frontend +
backend + worker)** into an isolated ephemeral env per PR — the dev/preview
story.

## Alternatives considered

- **Split the frontend and backend across platforms**: best frontend DX, but it
  fragments previews into two systems that must be stitched and keeps a second
  platform for one service.
- **A serverless-first platform**: ruled out — durable agent execution would
  lean on durable primitives that can't be self-hosted, forking managed vs
  self-host.
- **Render / Cloud Run**: viable container hosts — see Consequences (fallback).

## Consequences

- One platform; PR previews cover the whole stack; managed == self-host topology.
- The frontend runs as a container from the Vite build the self-host track
  already produces.
- **Reliability is the main risk**: Railway had a ~9–10h platform-wide outage
  (2026-05, a GCP account suspension cascading through a single control-plane
  SPOF) plus a recurring 2025–26 incident pattern. Because the backend is one
  portable container, the **fallback is Google Cloud Run** (Worker Pools host the
  long-poll worker) — same image, no rewrite.
- Companion decisions follow from running everything as portable containers on
  one platform: object storage is S3-compatible (ADR-0050); deploy CI/CD targets
  Railway (ADR-0035); the backend service shape is the Express agent-core + worker split
  (ADR-0048); durable execution runs on Postgres (ADR-0049).
