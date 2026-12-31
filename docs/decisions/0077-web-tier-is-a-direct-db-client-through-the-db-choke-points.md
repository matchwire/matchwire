# 0077 — Web tier is a direct DB client through the db choke points

Status: Accepted (2026-07-03, revised 2026-07-20)

## Context

The profile editor gives `apps/web` (React Router 7, SSR) its first server-side data
access: a signed-in candidate creates/edits/imports their canonical profile.
The data rules are already locked elsewhere — every profile write parses the
canonical Zod contract (ADR-0065), appends to `profile_versions`, runs
organization-scoped (ADR-0067), and pairs with a `rag:reindex_person` enqueue. The open question was the transport: does the web tier call
`apps/backend` over HTTP, or the database directly?

The backend's product surface authenticates callers with DB-backed bearer
`api_credentials` (ADR-0073) — an agent/service-shaped identity. The web app
authenticates humans with a session cookie. Routing browser traffic through
`/v1/*` would force a second, parallel auth path into the backend just to
proxy calls the web server could make itself.

## Decision

React Router loaders/actions are a TRUSTED SERVER TIER and call `@matchwire/db`
directly — the web app is a DB client, exactly like `apps/backend`:

- All domain access goes through the shared choke points in `@matchwire/db`
  (`getCandidateProfile` / `saveCandidateProfile` / `createCandidateProfile`
  for the profile editor; `postMessage`, `publishNotification`, … for later units) — the
  web tier never re-implements domain writes with raw table access.
- Every loader/action derives its `DisclosureContext` from the session and
  reads/writes through the choke points' `withTransaction`; transport-layer
  obligations (reindex enqueue pairing) sit in the web tier's
  `.server` modules, just as the MCP tools handle them in their own transport layer.
- Server-only code lives in `*.server.ts` modules, which React Router
  replaces with empty modules in the client bundle — `pg` and friends can
  never leak into the browser.

## Alternatives considered

- **Web → backend REST (`/v1/*`)** — rejected: `/v1/*` auth is DB-backed
  bearer credentials (ADR-0073, agent-shaped); a human cookie session would
  need a parallel auth path in `apps/backend` anyway, and RR7 SSR already
  provides a trusted server tier. MCP tools can reuse these functions because
  they live in `@matchwire/db`, not in the web app.
- **BFF endpoints inside the web server (API routes proxying to db)** —
  rejected: an extra hop with no consumer; loaders/actions ARE the BFF.
- **Composed `saveAndReindex` helper in `@matchwire/jobs`** — rejected for
  now: it hides the transactional boundary, and the existing reindex and notification callers keep
  fan-out wiring with the consuming caller; the pairing is a stated
  requirement on every transport-layer caller instead.

## Consequences

- One auth model per audience: humans → web session cookie, agents/services →
  bearer `api_credentials` (ADR-0073); neither impersonates the other.
- `apps/web` deploys with `DATABASE_URL` and connects exactly like the
  backend — a plain Postgres session with no session-shape requirements
  (ADR-0070).
- The MCP tools and the web editor stay behavior-identical by
  construction — both are thin callers of the same `@matchwire/db` seams and
  the same pure `profileCompleteness`.
- The web tier's read queries (e.g. sign-in's find-by-email) must keep the
  explicit organization-filter discipline; no RLS sits behind them
  (ADR-0070), so the query predicates and the disclosure gate are the only
  walls.
