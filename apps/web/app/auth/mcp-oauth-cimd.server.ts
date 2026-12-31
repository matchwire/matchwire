import { cimd, type CimdOptions } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { assertFetchableUrl, UrlGuardError } from "@matchwire/vc";

/**
 * Both realms require the same consent, exact redirect URI, scopes and S256 PKCE as for
 * dynamic registration. Check the HTTPS client URL before fetching without resolving the
 * hostname here. A second lookup could yield a different address. The transport must
 * reject any private answer, pin one address to the socket, retain the hostname for TLS
 * and refuse redirects. Apply time, size and request limits. Require a JSON document
 * naming the same URL, a client name and redirect URIs. Reject a failed lookup as an
 * invalid client without redirecting or logging the URL (ADR-0247).
 */

/** The MCP revision whose profile pins `client_name` and `redirect_uris` as required. */
export const MCP_OAUTH_CIMD_METADATA_PROFILE = "mcp-2026-07-28" satisfies NonNullable<
  CimdOptions["metadataProfile"]
>;

/**
 * matchwire's hostname policy as the plugin's pre-fetch gate: `true` iff the
 * URL guard every other outbound fetch reads admits the client_id URL. Only
 * the guard's own refusal maps to `false`; anything else is a bug and
 * propagates.
 */
export function isMcpOAuthCimdMetadataUrlAllowed(clientIdUrl: string): boolean {
  try {
    assertFetchableUrl(clientIdUrl);
    return true;
  } catch (error) {
    if (error instanceof UrlGuardError) return false;
    throw error;
  }
}

/**
 * The plugin options both realms share: the package-shipped Node transport
 * by identity, the MCP profile, and the hostname policy above. Every other
 * option stays at the package default (60-minute revalidation, 1 000-entry
 * LRU, the fetch budgets, the default origin-bound fields).
 */
export function mcpOAuthCimdOptions(): CimdOptions {
  return {
    fetchClientMetadataResource,
    metadataProfile: MCP_OAUTH_CIMD_METADATA_PROFILE,
    isMetadataDocumentUrlAllowed: (clientIdUrl) => isMcpOAuthCimdMetadataUrlAllowed(clientIdUrl),
  };
}

/**
 * The plugin instance for one realm. Mount it directly AFTER that realm's
 * `mcp({...})`: its `init` extends the oauth-provider the mcp plugin
 * mounts, and the discovery throws at resolve time without one. Each call
 * is its own instance with its own document cache and fetch budgets, so the
 * two realms never share trust state.
 */
export function mcpOAuthCimd() {
  return cimd(mcpOAuthCimdOptions());
}
