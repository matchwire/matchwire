import { CORE_CANDIDATE_OAUTH_SCOPES } from "@matchwire/schema";
import { describe, expect, it, vi } from "vitest";
import { loader as oauthAuthorizeLoader } from "../routes/oauth-authorize";
import {
  keepOfflineAccess,
  refuseScopeThatNamesNothing,
  SCOPE_NAMES_NOTHING_DESCRIPTION,
  scopeNamesNothing,
} from "./mcp-oauth.server";
import { loader as asMetadataLoader } from "../routes/well-known-oauth-authorization-server";

/**
 * The candidate realm's discovery document and login trampoline, answered
 * from the request alone, and the rule for a `scope` that names nothing,
 * shared by both realms. The flows that reach the auth store are in
 * `mcp-oauth.integration.test.ts`; the refusal itself, built from a query
 * the library signed, is in `mcp-oauth-empty-scope.integration.test.ts`.
 */

const ORIGIN = "http://localhost";
const AUTHORIZE_PATH = "/api/auth/oauth2/authorize";
const TOKEN_PATH = "/api/auth/oauth2/token";
const REGISTER_PATH = "/api/auth/oauth2/register";

type RouteArgs = { request: Request; context: unknown; params: Record<string, string> };
const args = (request: Request): RouteArgs => ({ request, context: {}, params: {} });

describe("RFC 8414 discovery + RFC 7591 registration", () => {
  it("AS metadata advertises the real endpoints, S256-only PKCE, and the candidate scope allowlist", async () => {
    const response = asMetadataLoader(
      args(new Request(`${ORIGIN}/.well-known/oauth-authorization-server/api/auth`)) as Parameters<
        typeof asMetadataLoader
      >[0],
    );
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(metadata.authorization_response_iss_parameter_supported).toBe(true);
    expect(metadata.authorization_endpoint).toBe(`${ORIGIN}${AUTHORIZE_PATH}`);
    expect(metadata.token_endpoint).toBe(`${ORIGIN}${TOKEN_PATH}`);
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}${REGISTER_PATH}`);
    expect(metadata.revocation_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/revoke`);
    expect(metadata.introspection_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/introspect`);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.scopes_supported).toEqual([...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"]);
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
    // No employer scope, no wildcard, no endpoints the plugin never implements.
    expect(metadata.scopes_supported).not.toContain("posting:write");
    expect(metadata.scopes_supported).not.toContain("*");
    expect(metadata).not.toHaveProperty("userinfo_endpoint");
    expect(metadata).not.toHaveProperty("jwks_uri");
  });
});

describe("authorize: consent forced, login resumed, scopes fenced", () => {
  it("the trampoline reached as a client navigation (`.data` + `_routes`) forwards the query without `_routes`", () => {
    // The post-login `redirect(returnTo)` is followed as a client
    // navigation, so the loader sees `/oauth/authorize.data?…&_routes=…`;
    // the authorize endpoint must not receive the fetch artifact.
    const trampoline = (() => {
      try {
        oauthAuthorizeLoader(
          args(
            new Request(
              `${ORIGIN}/oauth/authorize.data?client_id=x&state=y&_routes=routes%2Foauth-authorize`,
            ),
          ) as Parameters<typeof oauthAuthorizeLoader>[0],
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

describe("a `scope` parameter that names no scope", () => {
  const named = (query: string) => scopeNamesNothing(new URLSearchParams(query));

  it.each([
    ["an empty value", "scope="],
    ["one space", "scope=%20"],
    ["a plus sign, which a query reads as a space", "scope=+"],
    ["several spaces", "scope=%20%20+%20"],
    ["an empty value among other parameters", "client_id=x&scope=&state=y"],
    ["a repeated parameter whose first value is empty", "scope=&scope=offline_access"],
  ])("names nothing: %s", (_case, query) => {
    expect(named(query)).toBe(true);
  });

  it.each([
    ["no `scope` parameter", "client_id=x&state=y"],
    ["no parameter at all", ""],
    ["a named scope", "scope=offline_access"],
    ["a named scope after a space", "scope=%20offline_access"],
    ["a named scope between spaces", "scope=+offline_access+"],
    ["a tab, which only the library can refuse: the space alone separates scopes", "scope=%09"],
    ["a repeated parameter whose first value names a scope", "scope=offline_access&scope="],
    ["a parameter of another name", "scopes=&xscope="],
  ])("does not name nothing: %s", (_case, query) => {
    expect(named(query)).toBe(false);
  });

  it("the sentence of the refusal is ASCII text an `error_description` may carry (RFC 6749 §4.1.2.1)", () => {
    // %x20-21 / %x23-5B / %x5D-7E: printable ASCII without the double quote and the backslash.
    expect(SCOPE_NAMES_NOTHING_DESCRIPTION).toMatch(/^[\x20\x21\x23-\x5B\x5D-\x7E]+$/);
  });
});

describe("a refresh keeps `offline_access`", () => {
  const tokenRequest = (body: string) =>
    new Request(`${ORIGIN}${TOKEN_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic eA==" },
      body,
    });
  const holds = async (token: string) => token === "holds-it";

  it("a refresh that names scopes without it gets it back, and nothing else of the request changes", async () => {
    const kept = await keepOfflineAccess(
      tokenRequest(
        "grant_type=refresh_token&refresh_token=holds-it&scope=profile%3Aread&resource=a&resource=b",
      ),
      holds,
    );
    expect(kept.method).toBe("POST");
    expect(kept.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(kept.headers.get("authorization")).toBe("Basic eA==");
    expect([...new URLSearchParams(await kept.text())]).toEqual([
      ["grant_type", "refresh_token"],
      ["refresh_token", "holds-it"],
      ["scope", "profile:read offline_access"],
      ["resource", "a"],
      ["resource", "b"],
    ]);
  });

  it.each([
    ["a refresh without `scope`", "grant_type=refresh_token&refresh_token=r"],
    ["a refresh with an empty `scope`", "grant_type=refresh_token&scope="],
    ["a refresh with a `scope` of spaces", "grant_type=refresh_token&scope=+"],
    ["a refresh that names it", "grant_type=refresh_token&scope=offline_access+profile%3Aread"],
    ["a refresh that repeats `scope`", "grant_type=refresh_token&scope=a&scope=b"],
    [
      "a refresh whose token does not hold it",
      "grant_type=refresh_token&refresh_token=r&scope=profile%3Aread",
    ],
    ["the code exchange", "grant_type=authorization_code&code=c&scope=profile%3Aread"],
    ["another grant", "grant_type=client_credentials&scope=profile%3Aread"],
  ])("%s goes to the library as it is", async (_case, body) => {
    const request = tokenRequest(body);
    expect(await keepOfflineAccess(request, holds)).toBe(request);
    expect(await request.text()).toBe(body);
  });
});

describe("the refusal of a `scope` that names nothing leaves every other answer alone", () => {
  const AUTHORIZE = `${ORIGIN}${AUTHORIZE_PATH}?client_id=x&redirect_uri=https%3A%2F%2Felsewhere.example%2Fcb&state=s`;
  const secret = vi.fn(async () => "a-realm-secret");
  const realm = { basePath: "/api/auth", secret };
  const found = (location: string) => new Response(null, { status: 302, headers: { location } });
  /** A query shaped like a signed one, whose signature the realm's secret did not make. */
  const FORGED =
    "client_id=x&redirect_uri=https%3A%2F%2Felsewhere.example%2Fcb&scope=&state=s&exp=99999999999&sig=AAAA";

  it("a request that names a scope, or carries no `scope`, gets the library's answer without the secret being read", async () => {
    secret.mockClear();
    for (const scope of ["&scope=offline_access", "&scope=%20offline_access", ""]) {
      const answer = found(`/oauth/consent?${FORGED}`);
      const request = new Request(`${AUTHORIZE}${scope}`);
      expect(await refuseScopeThatNamesNothing(request, answer, realm)).toBe(answer);
    }
    expect(secret).not.toHaveBeenCalled();
  });

  it.each([
    ["the library's error page", () => found("/signin?error=invalid_redirect")],
    [
      "the library's own refusal on the client's redirect URI",
      () => found("https://client.example/callback?error=invalid_request&state=s"),
    ],
    ["a redirect with no query", () => found("/oauth/consent")],
    ["a redirect with no address", () => new Response(null, { status: 302 })],
    [
      "a consent address whose signature the realm's secret did not make",
      () => found(`/oauth/consent?${FORGED}`),
    ],
    [
      "a client's address that carries such a query",
      () => found(`https://client.example/callback?${FORGED}`),
    ],
    [
      "a body with such an address",
      () => Response.json({ redirect: true, url: `/oauth/consent?${FORGED}` }),
    ],
    ["a body that is no redirect", () => Response.json({ url: `/oauth/consent?${FORGED}` })],
    ["a refusal in a body", () => Response.json({ error: "invalid_request" }, { status: 400 })],
    ["a failure", () => new Response("boom", { status: 500 })],
  ])("with an empty `scope=`, %s is returned unchanged", async (_case, make) => {
    const answer = make();
    const request = new Request(`${AUTHORIZE}&scope=`);
    const result = await refuseScopeThatNamesNothing(request, answer, realm);
    expect(result).toBe(answer);
    // Nothing sends the browser to the address the request named.
    expect(result.headers.get("location") ?? "").not.toContain("elsewhere.example/cb?error");
  });
});
