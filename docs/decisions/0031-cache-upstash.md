# 0031 — Cache / Redis: Upstash (prod), SRH + Valkey (dev/PR)

Status: Accepted (2026-06-24)

## Context

The API, the web app and both authentication realms need to share rate
limits across processes. Redis holds their counters. Search and match
results must go through the impression check on every request (ADR-0072).

The app uses `@matchwire/cache` to reach Redis over Upstash's REST protocol
with `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. A plain Redis
or Valkey server on port 6379 needs an HTTP bridge.

## Decision

Two tracks behind the one unchanged app contract (`UPSTASH_REDIS_REST_*`):

- **prod — Upstash Redis** (serverless, per-request billing).
  `@upstash/ratelimit` and both auth realms use the same store for
  their counters.
- **dev/PR — SRH + Valkey as Railway services** (matchwire-infra).
  `hiett/serverless-redis-http` (SRH) bridges Upstash's REST protocol to the
  wire protocol, fronting a `valkey/valkey:8-alpine` service — private
  networking only, no volume. The counters can restart from zero.
  Railway resolves the REST settings (`${{SRH.…}}`) per environment.
  Each PR gets its own SRH/Valkey clone alongside its Postgres instance.
  Development needs no shared Upstash database.

Sessions and one-time verification values are **not** mirrored to this store:
they live in Postgres alone, in every configuration, because the login row is
the one thing a session read trusts — deleting or rewriting that row ends or
changes the session at once, with no second copy to chase. The auth realms use
Redis only for their limiter's counters (`rateLimit.customStorage`), so N web
instances consume one counter.

A queue Redis is not needed (jobs run on Graphile Worker over Postgres,
ADR-0016); if BullMQ is added later for heavy pipelines, Upstash can back it.

## Alternatives considered

- **Self-hosted Redis / Valkey for prod**: more ops and an always-on cost;
  serverless Upstash fits an intermittent, solo-run workload.
- **A platform-bundled KV** (managed Redis resold by a host): reasonable, but
  several are Upstash underneath anyway — use Upstash directly for portability.
- **Upstash for dev/PR too**: one shared database breaks per-PR isolation, and
  per-PR Upstash databases would need provisioning hooks outside Railway's
  environment-clone flow; SRH + Valkey clone with the environment for free.
- **Teaching `@matchwire/cache` the wire protocol** (second client behind the
  seam): app-code churn and two protocols to test, versus zero app changes
  when the environment supplies the REST contract.

- **Mirroring sessions to Redis as a read cache** (better-auth
  `secondaryStorage`): saves two primary-key reads per authenticated request,
  but every writer that deletes or rewrites a login row outside the library
  must then also reach the mirror, and the one that does not leaves a signed-in
  cookie alive until the mirror's TTL.

## Consequences

- The shared counters incur no idle cost in production.
- A session check costs two primary-key reads in Postgres on every
  authenticated request, with or without Redis; a Redis outage neither signs
  anyone out nor keeps anyone signed in.
- Dev and PR environments exercise shared counters. Without the REST pair,
  each process counts API requests, sign-in, sign-up, password resets and
  organization signups in memory. Restarting clears those counts. The web
  app skips its feature limits, including those on imports and photo uploads.
- SRH + Valkey is also the documented **self-host substitute recipe**: any
  stock Redis/Valkey plus SRH in front satisfies the app's REST contract with
  zero code changes (the compose stack's Langfuse-internal Valkey is separate
  and stays untouched).
