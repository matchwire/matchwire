# 0052 — HTTP surface: REST and OpenAPI are the EE edition's, served through the HTTP route bundle

Status: Accepted (2026-06-28), amended 2026-10-09 — the REST surface and its OpenAPI document moved to the EE module's HTTP route bundle; the community edition has no REST API

## Context

The agent-core service (ADR-0048) is an Express app that exposes the product
MCP server and a small REST mirror on one port; MCP is the surface the parties'
own agents connect through. The REST mirror exists for external systems that
hold a Bearer API key, and API keys are issued only by the EE edition
(ADR-0073, ADR-0105): the community edition has no key store, so a community
backend has no caller the mirror could serve. The edition boundary's
consolidation therefore placed the REST mirror and its
OpenAPI document on the EE side, and the EE module's HTTP route bundle
(`httpRouteBundleSlot`, ADR-0037) is the seat such a route takes: a route the
module registers, mounted by the core behind the core's own guards.

## Decision

**The REST surface and its OpenAPI document belong to the EE edition. The
core serves MCP, `/health` and the bundle's seat; the EE module serves the
REST routes and the document through the HTTP route bundle, and the community
edition has no REST API.**

- The core app (`apps/backend/src/app.ts`) mounts `GET /health`, the two MCP
  entrances and the OAuth discovery documents, and reads the EE module's HTTP
  route bundle. A community backend answers every REST path as a path that
  never existed (Express's own 404), the same as any path nobody mounted.
- The EE module (`packages/ee/src/rest/`) registers the REST surface on the
  bundle: `GET /openapi.json` as a `public` route, and the bearer routes
  behind the core's rate limit, credential resolution and scope check
  (`access: { kind: "bearer", scope, oauthStores }`), each handler written
  against the host's request and response structurally — the module does not
  depend on Express.
- Request/response shapes (`SearchQuery`, `MatchQuery`, …) are **Zod schemas**
  in the module's `openapi.ts`; `buildOpenApiDocument()` converts them with
  `z.toJSONSchema(…, { target: "openapi-3.0" })` into an **OpenAPI 3.0**
  document. Zod is the single source — the same schema validates a route's
  body at runtime (`safeParse`) and produces the document, so the contract and
  the validation cannot diverge. The document describes the EE edition's whole
  HTTP face, the host's `/health` included: it is the face a key holder sees.
- `packages/ee/openapi.json` is the **committed** document, written by
  `pnpm --filter @matchwire/ee generate:openapi`. The drift gate is the
  module's unit test, which holds the committed bytes against the serializer a
  regeneration would run and so rides `pnpm test` on every PR; `--check`
  gives the same answer from a shell and writes nothing. The core carries no
  separate lane and no separate workflow for it.
- The docs site of the community edition carries no API reference: it
  documents MCP, which both editions serve. The EE edition's document is an
  input for an EE-side documentation site, not for `apps/docs`.
- **MCP** (`/mcp`, Streamable HTTP, stateless) is a separate protocol and is
  not part of this REST document (ADR-0014, ADR-0048).

## Alternatives considered

- **The former shape — the core defines the REST surface in Zod, serves it
  and renders it on the community docs site.** This was the decision until the
  edition consolidation. It documented, on the community site, routes a
  community backend could never serve to anyone (no key store, no caller), and
  it placed Zod definitions whose only readers are EE routes in the AGPL core.
  Moved whole, with the wire unchanged, so an EE caller sees the same surface.
- **Hand-written OpenAPI file**: drifts from the code the moment a handler
  changes; a generated-and-gated document stays honest for free.
- **No committed document, only the served one**: lighter, but the EE
  documentation site's input would then exist only in a running process, and
  the generated-artifact discipline (never hand-edited, regenerated on input
  change) would have nothing to hold.
- **A spec-first framework (tRPC, ts-rest, fastify type-provider)**: heavier
  buy-in than a thin agent-core needs; the Zod-to-JSON-Schema path reuses the
  validation already run with no extra runtime.
- **OpenAPI 3.1**: Zod's emitter targets 3.0 cleanly; 3.0 is the pragmatic
  target until a 3.1-specific feature is needed.

## Consequences

- One Zod definition, in the EE module, backs validation, the served
  `/openapi.json` and the committed document; the module's tests guarantee
  the committed document matches the code.
- New REST endpoints are added on the EE side by writing a bundle route, its
  Zod schemas and a path entry in the document, then regenerating — the core
  learns nothing new, and its one-owner path rule (`CORE_ROUTE_PATHS`) keeps
  the bundle off the core's own paths.
- The MCP surface evolves under its own ADRs (ADR-0014, ADR-0048).
