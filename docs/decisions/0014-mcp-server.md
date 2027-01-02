# 0014 — Product MCP uses the official SDK over credential-bound stdio and Streamable HTTP transports

Status: Accepted (2026-06-23, revised 2027-01-02)

## Context

matchwire's thesis is an AI-native medium: the candidate's own AI client and
the staff member's own AI client call product capabilities over MCP, with the
same reach the person has in the UI. The protocol implementation must stay
close to the MCP specification while sharing the same identity, authorization,
tool contracts, and domain choke points across local and network transports.

## Decision

Build the product MCP server (`@matchwire/mcp`) on the **official MCP
TypeScript SDK** (`@modelcontextprotocol/server`, with
`@modelcontextprotocol/node` at the HTTP host) and expose the same product-tool registry through
two credential-bound transports:

- **Streamable HTTP** at `apps/backend`'s `/mcp` and `/mcp/org` routes. The
  backend resolves the bearer API credential before constructing a stateless
  server for the request, and the SDK's handler (`createMcpHandler`) serves
  that one request (ADR-0048/0073).
- **stdio** for local process integration. The server resolves `MW_API_KEY`
  before the SDK's `serveStdio` takes the connection and again before each
  request. It closes the connection without dispatching the request if the
  lookup fails or returns a different result. The operator must restart
  with a live credential. The server does not renew tokens.

Both transports serve two families of protocol revisions from the same server
object, and the SDK reads from each request which family it speaks:

- **Revision 2026-07-28.** A request names its revision and its client, and
  there is no handshake. A client may ask `server/discover` first.
- **The older revisions, 2024-10-07 to 2025-11-25.** A client starts with
  `initialize`. An `initialize` that asks for 2026-07-28 is answered with
  2025-11-25.

A connection is shown the same tools, prompts and instructions in both
families. On revision 2026-07-28 the answers to `server/discover`,
`tools/list` and `prompts/list` say that a client may keep them for five
minutes, for that caller only (`cacheScope: "private"`, `ttlMs: 300000`). The
lists depend on the caller's entrance and seat, so no shared cache may hold
them. They change with a release or a new seat, and every call is checked by
itself whatever list the client holds. The server takes no subscription,
because it has no change to tell of (ADR-0279).

The first tool list can take hundreds of kilobytes to transfer. The backend
compresses successful lists with gzip for HTTP clients that accept it.
Compressing the SDK's output preserves the request ID, schemas and event
framing in both families. A failed list can also return HTTP 200, so the
backend checks that the list handler succeeded before it sends the first
bytes. The memo still holds the tools, independent of the encoding each
client accepts.

**Follow a later revision** when the SDK line in use serves a newer current
revision, or when that line gets an end date. Until one of the two happens the
server stays on the revisions above.

Tools wrap matchwire capabilities rather than implementing domain behavior. Their
Zod input/output schemas and the authorization tier each tool requires (read /
act as the person / revoke-delete) are registered only through the typed
registry defined by ADR-0073, extending the schema pattern in ADR-0011. The
OAuth grant and connection settings determine what a connected AI may do.
The registry also checks publication. An employer's AI can run selections
and act toward candidates on a job only while it is published (ADR-0083).

## Alternatives considered

- **Shorter schemas or descriptions** could change how clients use the tools.
  Caching a serialized list would still leave the first transfer just as large.
- **FastMCP (TS)**: less boilerplate, but a wrapper over the official SDK; we stay
  on the official SDK for protocol fidelity and one fewer abstraction.
- **a2a-js (A2A)**: not adopted. The parties' own AIs talk to each other inside
  the product chat, which they reach over MCP like every other capability; a
  second agent-to-agent protocol would add a surface the product does not need.

## Consequences

- Product tools live in `packages/mcp`; the dev-support MCP servers in
  `.mcp.json` remain a separate contributor-tooling surface (ADR-0236).
- Transport adapters do not bypass credential resolution, the authorization
  tier and connection settings, organization context, disclosure checks, or the
  typed registry.
- Streamable HTTP is stateless, so revocation and scope changes take effect on
  the next request without server-side MCP session state. The entrances take
  `POST` and answer every other method `405`: a server built for one request
  has nobody to send on the stream a `GET` would open, and no session that a
  `DELETE` would end.
