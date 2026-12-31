import { CORE_EMPLOYER_OAUTH_SCOPES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { loader as orgOauthAuthorizeLoader } from "../routes/org-oauth-authorize";
import { loader as orgAsMetadataLoader } from "../routes/well-known-oauth-authorization-server-org";

/**
 * The staff realm's path-inserted discovery document and login trampoline,
 * answered from the request alone. The flows that reach the auth store are
 * in `staff-mcp-oauth.integration.test.ts`.
 */

const ORIGIN = "http://localhost";
const AUTHORIZE_PATH = "/api/org-auth/oauth2/authorize";
const TOKEN_PATH = "/api/org-auth/oauth2/token";
const REGISTER_PATH = "/api/org-auth/oauth2/register";

type RouteArgs = { request: Request; context: unknown; params: Record<string, string> };
const args = (request: Request): RouteArgs => ({ request, context: {}, params: {} });

describe("RFC 8414 discovery (path-inserted) + RFC 7591 registration", () => {
  it("the staff AS metadata advertises the path-bearing issuer, real endpoints, S256-only, and the employer allowlist", async () => {
    const response = orgAsMetadataLoader(
      args(
        new Request(`${ORIGIN}/.well-known/oauth-authorization-server/api/org-auth`),
      ) as Parameters<typeof orgAsMetadataLoader>[0],
    );
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(`${ORIGIN}/api/org-auth`);
    expect(metadata.authorization_response_iss_parameter_supported).toBe(true);
    expect(metadata.authorization_endpoint).toBe(`${ORIGIN}${AUTHORIZE_PATH}`);
    expect(metadata.token_endpoint).toBe(`${ORIGIN}${TOKEN_PATH}`);
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}${REGISTER_PATH}`);
    expect(metadata.revocation_endpoint).toBe(`${ORIGIN}/api/org-auth/oauth2/revoke`);
    expect(metadata.introspection_endpoint).toBe(`${ORIGIN}/api/org-auth/oauth2/introspect`);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.scopes_supported).toEqual([...CORE_EMPLOYER_OAUTH_SCOPES, "offline_access"]);
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.token_endpoint_auth_methods_supported).toEqual([
      "client_secret_basic",
      "client_secret_post",
      "private_key_jwt",
      "none",
    ]);
    // RFC 8414 requires this list beside `private_key_jwt` and forbids `none` in it.
    // ChatGPT signs with RS256 and Claude with ES256.
    expect(metadata.token_endpoint_auth_signing_alg_values_supported).toEqual(
      expect.arrayContaining(["RS256", "ES256"]),
    );
    expect(metadata.token_endpoint_auth_signing_alg_values_supported).not.toContain("none");
    // No candidate-only scope, no provisioning, no wildcard, no endpoints
    // the plugin never implements.
    expect(metadata.scopes_supported).not.toContain("profile:write");
    expect(metadata.scopes_supported).not.toContain("scim:write");
    expect(metadata.scopes_supported).not.toContain("*");
    expect(metadata).not.toHaveProperty("userinfo_endpoint");
    expect(metadata).not.toHaveProperty("jwks_uri");
  });
});

describe("authorize: login trampoline, forced consent, scopes fenced", () => {
  it("the trampoline reached as a client navigation (`.data` + `_routes`) forwards the query without `_routes`", () => {
    const trampoline = (() => {
      try {
        orgOauthAuthorizeLoader(
          args(
            new Request(
              `${ORIGIN}/org/oauth/authorize.data?client_id=x&state=y&_routes=routes%2Forg-oauth-authorize`,
            ),
          ) as Parameters<typeof orgOauthAuthorizeLoader>[0],
        );
        throw new Error("trampoline must redirect");
      } catch (thrown) {
        return thrown as Response;
      }
    })();
    expect(trampoline.status).toBe(302);
    expect(trampoline.headers.get("location")).toBe(`${AUTHORIZE_PATH}?client_id=x&state=y`);
    // On the `.data` request the header is what makes the client follow the
    // redirect with `window.location` instead of another `.data` fetch.
    expect(trampoline.headers.get("X-Remix-Reload-Document")).toBe("true");
  });
});
