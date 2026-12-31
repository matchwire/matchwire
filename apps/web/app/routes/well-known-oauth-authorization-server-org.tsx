import { employerOAuthScopes } from "@matchwire/schema";
import {
  MCP_OAUTH_AUTHORIZE_ENDPOINT,
  MCP_OAUTH_INTROSPECT_ENDPOINT,
  MCP_OAUTH_REGISTER_ENDPOINT,
  MCP_OAUTH_REVOKE_ENDPOINT,
  MCP_OAUTH_TOKEN_ENDPOINT,
  MCP_OAUTH_TOKEN_ENDPOINT_AUTH,
} from "../auth/mcp-oauth.server";
import { publicOriginFromRequest } from "../auth/request-origin.server";
import { STAFF_AUTH_BASE_PATH } from "../auth/staff.server";
import type { Route } from "./+types/well-known-oauth-authorization-server-org";

/**
 * Both realms share an origin, so each issuer is the origin plus the realm's mount path
 * and each document sits at the RFC 8414 path-insertion address of its issuer
 * (ADR-0175). Browser clients need anonymous cross-origin access to discover the
 * supported endpoints and scopes.
 */
export function loader({ request }: Route.LoaderArgs) {
  const base = `${publicOriginFromRequest(request)}${STAFF_AUTH_BASE_PATH}`;
  return Response.json(
    {
      issuer: base,
      authorization_endpoint: `${base}${MCP_OAUTH_AUTHORIZE_ENDPOINT}`,
      token_endpoint: `${base}${MCP_OAUTH_TOKEN_ENDPOINT}`,
      registration_endpoint: `${base}${MCP_OAUTH_REGISTER_ENDPOINT}`,
      revocation_endpoint: `${base}${MCP_OAUTH_REVOKE_ENDPOINT}`,
      introspection_endpoint: `${base}${MCP_OAUTH_INTROSPECT_ENDPOINT}`,
      scopes_supported: [...employerOAuthScopes(), "offline_access"],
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
