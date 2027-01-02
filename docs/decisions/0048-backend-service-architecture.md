# 0048 — Backend service: Express + MCP-over-HTTP + worker

Status: Accepted (2026-06-27, revised 2026-07-29 — the
A2A-over-MCP agent-topology leg is withdrawn: the negotiation engine was canceled and the
negotiation moat abandoned (ADR-0119), so no A2A surface is planned; the
Express + MCP-over-HTTP + worker skeleton stands unchanged)

## Context

The backend (per ADR-0047) is one portable container — the **agent-facing core**,
not the web's data API (that lives in the React Router 7 server, ADR-0001). It must
expose the product over MCP for the parties' own agents, serve the LLM feature
calls (summary, draft), and run the AI coordinator's multi-step work durably — all
as code that self-hosts unchanged.

## Decision

**One container image, two processes**: a long-lived HTTP agent-core and a separate
worker (plus an optional cron entry); the same image runs both via different entry
commands, so managed and self-host stay identical.

- **The image is also the operators' command environment, and carries its own
  package manager.** Besides the two processes, the same image runs the
  pre-deploy and the self-host `migrate` (`pnpm run …`) and every documented
  operator line (`pnpm --filter @matchwire/<package> <script>`, typed in a
  platform console, over `railway ssh`, or through `docker compose run`). So
  the image holds the pnpm that root `package.json`'s `packageManager` names —
  the one its own build ran — in corepack's default place for each user a
  shell can open as: the image's `node` and a console's `root`. A pnpm run
  from `/app`, the image's working directory, as either of them fetches
  nothing and asks nothing, with or without a terminal; the image workflow
  runs it with no network as both users to keep that true. The
  two start commands still invoke `node` directly.
- **HTTP framework = Express.** The ubiquitous, stable Node HTTP framework. The
  official `@modelcontextprotocol/server` exposes the product MCP server over
  **Streamable HTTP** through its `createMcpHandler`, which takes a web-standard
  request and returns a response. A plain request handler
  (`app.all("/mcp", …)`) converts the Express request with `toWebRequest` of
  `@modelcontextprotocol/node` and writes the response back, so there is no
  framework-specific adapter to depend on. The host builds the server itself and
  hands it to the handler, so a server that cannot be built is still answered
  and recorded by the host (ADR-0277). The handler serves revision 2026-07-28
  and the older revisions at the same address (ADR-0014).
- **Agent topology: the A2A leg is withdrawn** (2026-07-29). The original
  decision had company-side and candidate-side agents negotiating horizontally
  over A2A while each reached its own tools vertically over MCP. The negotiation engine was canceled and the moat abandoned (ADR-0119), leaving
  that surface with no caller: no `/a2a` route or Agent Card exists, and none
  is planned. Agents reach the product over MCP only. Reintroducing an A2A
  surface is a deliberate recorded decision — file a new issue and revise this
  ADR.
- The **AI SDK** feature calls (summary, draft — ADR-0011) run inside this
  service.
- The concrete HTTP surface (typed REST + OpenAPI-from-Zod + the MCP endpoint)
  is defined by ADR-0052.
- Long, multi-step work, should it arrive (ADR-0080), runs as **durable
  workflows (ADR-0049)**,
  not as long-lived HTTP requests — so platform request timeouts are
  irrelevant.

## Alternatives considered

- **Hono**: modern and runtime-portable with an MCP adapter (`@hono/mcp`), but
  Express is the Node lingua franca, and the MCP transport mounts on a plain
  request handler either way — the adapter buys nothing Express lacks. On the
  ecosystem default alone, Express wins.
- **Fastify / NestJS / Elysia**: no advantage for mounting the MCP transport, which
  rides a plain Node handler; NestJS also adds the most abstraction.
- **stdio MCP only (ADR-0014)**: fine for local/dev, but the publicly-exposed
  product surface needs HTTP; Streamable HTTP is the 2025+ standard (SSE deprecated).
- **One process for HTTP + worker**: couples web latency to background load; two
  processes off one image keeps parity without that coupling.
- **Document the script's body instead of the `pnpm` line** (`tsx … src/scripts/<name>.ts`
  from the package directory): the documents would copy each package script's
  definition and go false when it changes, and the pre-deploy would still
  fetch pnpm from npm on every deploy — a registry outage would stop a deploy.
- **Silence corepack's question (`COREPACK_ENABLE_DOWNLOAD_PROMPT=0`) or share
  one cache through `COREPACK_HOME`**: the first keeps the download and hides a
  missing pnpm behind it; both depend on a platform shell inheriting the
  image's environment.
- **Install pnpm globally with npm**: the version would live in two places,
  the manifest and the Dockerfile.

## Consequences

- Builds on ADR-0014 (MCP transport → Streamable HTTP for the exposed server; stdio
  stays for local) and ADR-0011 (the AI SDK feature calls run inside this
  service). The HTTP
  surface is ADR-0052; durable execution is ADR-0049.
- The frontend↔backend streaming protocol (SSE vs WebSocket) is still open.
