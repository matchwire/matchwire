/**
 * matchwire outbound connectors: the organization-scoped import pickers
 * (Google Drive / Notion — ADR-0148) and the person-scoped calendar
 * free/busy axis (Google Calendar — ADR-0169). Env-gated per provider on
 * `MW_CONNECTOR_<PROVIDER>_CLIENT_ID/SECRET` (separate registrations from
 * the candidate realm's `MW_OAUTH_*`). Every request stays on the pinned
 * provider hosts with manual redirects, a timeout, and a byte cap — plain
 * `fetch` + an injected seam, no SDKs.
 */
import type { ImportConnectorProvider } from "@matchwire/schema";
import {
  exchangeGoogleDriveCode,
  fetchGoogleDriveAccountLabel,
  googleDriveAuthorizeUrl,
  refreshGoogleDriveAccessToken,
  revokeGoogleDriveToken,
  searchGoogleDriveFiles,
} from "./google-drive";
import { exchangeNotionCode, notionAuthorizeUrl, searchNotionPages } from "./notion";
import type { ImportConnectorModule } from "./types";

export {
  getConnectorCredentials,
  isConnectorConfigured,
} from "./env";
export {
  ConnectorApiError,
  ConnectorContentTooLargeError,
  type ConnectorDeps,
  type ConnectorFetchFn,
} from "./http";
export { fetchGoogleDriveFileContent } from "./google-drive";
export {
  exchangeGoogleCalendarCode,
  fetchGoogleCalendarFreeBusy,
  type GoogleCalendarBusyInterval,
  googleCalendarAuthorizeUrl,
  revokeGoogleCalendarToken,
} from "./google-calendar";
export { fetchNotionPageText } from "./notion";
export {
  type ConnectorGrant,
  connectorScopeSatisfied,
  connectorTokenStore,
  freshConnectorAccessToken,
  isConnectorAuthError,
} from "./token-freshness";

/**
 * The provider registry the web tier drives uniformly (authorize → exchange →
 * label → search). Worker-side content fetching is exported per provider
 * (`fetchGoogleDriveFileContent` / `fetchNotionPageText`) — its result shape
 * is provider-specific by design.
 */
export const importConnectors: Record<ImportConnectorProvider, ImportConnectorModule> = {
  google_drive: {
    authorizeUrl: googleDriveAuthorizeUrl,
    exchangeCode: exchangeGoogleDriveCode,
    resolveAccountLabel: (tokens, deps) =>
      fetchGoogleDriveAccountLabel({ accessToken: tokens.accessToken }, deps),
    refreshAccessToken: refreshGoogleDriveAccessToken,
    revokeToken: revokeGoogleDriveToken,
    search: searchGoogleDriveFiles,
  },
  notion: {
    authorizeUrl: notionAuthorizeUrl,
    exchangeCode: exchangeNotionCode,
    // The exchange already names the workspace; nothing to fetch.
    resolveAccountLabel: (tokens) => Promise.resolve(tokens.accountLabel ?? "Notion"),
    search: searchNotionPages,
  },
};
