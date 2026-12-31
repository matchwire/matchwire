# 0032 — Error tracking: Sentry (GlitchTip as the self-host fallback)

Status: Accepted (2026-06-24)

## Context

We need application monitoring and error tracking for the frontend and backend.
This is distinct from LLM observability, which is Langfuse (ADR-0020).

## Decision

Use **Sentry** for application error tracking. It has broad React / Node SDKs, its
open-source self-host build is functionally on par with the cloud, and it's
OpenTelemetry-based, so the data stays portable. For full self-host or to cap
cost, **GlitchTip** is a drop-in (Sentry-SDK-compatible — change only the DSN).

Metrics/dashboards stay minimal at first (platform built-ins + Sentry alerts +
Langfuse). If real APM is needed later, evaluate Grafana-stack / SigNoz
(OTel-native).

## Alternatives considered

- **GlitchTip from the start**: lighter and fully OSS, but Sentry's SDK breadth
  and ecosystem win for the managed default; GlitchTip stays the documented
  self-host swap.
- **A platform's built-in error view only**: insufficient for cross-service error
  grouping and alerting.

## Consequences

- App errors are grouped and alertable, separate from LLM traces (Langfuse).
- The DSN-only swap to GlitchTip keeps the self-host / cost-control path open.
