import { candidateOAuthScopes } from "@matchwire/schema";
import { CANDIDATE_AUTH_BASE_PATH } from "../auth/candidate.server";
import {
  MCP_OAUTH_AUTHORIZE_ENDPOINT,
  MCP_OAUTH_INTROSPECT_ENDPOINT,
  MCP_OAUTH_REGISTER_ENDPOINT,
  MCP_OAUTH_REVOKE_ENDPOINT,
  MCP_OAUTH_TOKEN_ENDPOINT,
  MCP_OAUTH_TOKEN_ENDPOINT_AUTH,
} from "../auth/mcp-oauth.server";
import { publicOriginFromRequest } from "../auth/request-origin.server";
import type { Route } from "./+types/well-known-oauth-authorization-server";

/**
 * RFC 8414 authorization-server metadata of the candidate realm: the
 * discovery document MCP clients resolve from the RS's RFC 9728 pointer.
 * The issuer is the web origin plus the realm's mount path, the value the
 * library puts in `iss` on every authorization response, so the document
 * sits at the path-insertion address of that issuer (ADR-0175).
 * Hand-built rather than delegated to better-auth's own metadata endpoint,
 * deliberately: the plugin's own document advertises DPoP and logout channels
 * this authorization server does not offer. This document owns the honest
 * contract: the candidate scope allowlist verbatim (ADR-0105) plus
 * `offline_access` for refresh, and only the endpoints that exist (authorize,
 * token, registration, revocation and introspection). The plugin's own document
 * is closed in both realms (`auth-endpoints.server.ts`), so this is the one
 * document the realm serves.
 *
 * Anonymous by design (discovery) and CORS-open — browser-based MCP clients
 * fetch it cross-origin.
 */
export function loader({ request }: Route.LoaderArgs) {
  const base = `${publicOriginFromRequest(request)}${CANDIDATE_AUTH_BASE_PATH}`;
  return Response.json(
    {
      issuer: base,
      authorization_endpoint: `${base}${MCP_OAUTH_AUTHORIZE_ENDPOINT}`,
      token_endpoint: `${base}${MCP_OAUTH_TOKEN_ENDPOINT}`,
      registration_endpoint: `${base}${MCP_OAUTH_REGISTER_ENDPOINT}`,
      revocation_endpoint: `${base}${MCP_OAUTH_REVOKE_ENDPOINT}`,
      introspection_endpoint: `${base}${MCP_OAUTH_INTROSPECT_ENDPOINT}`,
      scopes_supported: [...candidateOAuthScopes(), "offline_access"],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      // RFC 9207: every authorization response of the realm carries `iss`.
      authorization_response_iss_parameter_supported: true,
      ...MCP_OAUTH_TOKEN_ENDPOINT_AUTH,
      // Client ID Metadata Documents: a client may identify itself
      // by an HTTPS URL instead of registering. Hand-added like every other
      // key here.
      client_id_metadata_document_supported: true,
    },
    { headers: { "Access-Control-Allow-Origin": "*" } },
  );
}
