# @matchwire/connectors

[Package map](../README.md) · [Development](../../docs/development/README.md)

Outbound OAuth integrations for importing source material and reading calendar
availability. These are matchwire's connections to external services, separate
from an AI client's inbound [MCP connection](../mcp/README.md).

| Provider        | Owner and purpose                                 | Environment prefix             |
| --------------- | ------------------------------------------------- | ------------------------------ |
| Google Drive    | Organization-owned import picker and file content | `MW_CONNECTOR_GOOGLE_DRIVE`    |
| Notion          | Organization-owned import picker and page text    | `MW_CONNECTOR_NOTION`          |
| Google Calendar | Person-owned free/busy availability               | `MW_CONNECTOR_GOOGLE_CALENDAR` |

## Configuration and boundaries

Each prefix needs both `_CLIENT_ID` and `_CLIENT_SECRET`. Unconfigured
providers are hidden by callers using `isConnectorConfigured(provider)`;
`getConnectorCredentials` throws if used without configuration. Use separate
OAuth registrations from the `MW_OAUTH_*` sign-in clients.

The [provider registry](src/index.ts) exposes authorization, token exchange,
account labels, and search. Provider-specific functions retrieve selected
content. The [token freshness helper](src/token-freshness.ts) takes an injected
token store; organization imports and personal calendars retain distinct
ownership and persistence in the application/database layers. A row whose
saved `scope` lacks the provider's required data scope
(`REQUIRED_CONNECTOR_SCOPES`) is marked invalid without a provider call, and the
OAuth callbacks refuse to save such a grant in the first place. Every store
write names the grant the row held when the call judged it
(`connectorTokenStore`): once a reconnect has replaced that grant, a refreshed
token or an invalid mark writes nothing and the call continues on the token the
row holds now.

Requests use pinned provider hosts, explicit redirect handling, timeouts, and
response-size limits through [the HTTP boundary](src/http.ts). A response over
the 2 MiB limit is not read to its end, and an import of such a file fails as
`content_too_large` without a retry. Calendar access uses free/busy scopes; it
does not read event titles or create calendar events. Import authorization does
not publish the imported material.

## Checks

From the repository root:

```bash
pnpm --filter @matchwire/connectors test
pnpm --filter @matchwire/connectors typecheck
```

Unit tests inject network dependencies. A real provider authorization still
needs configured OAuth clients and a browser callback to the web app.
