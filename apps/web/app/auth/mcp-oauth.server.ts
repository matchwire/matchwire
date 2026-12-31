import { getDb, resolveOAuthAccessToken, resolveStaffOAuthAccessToken } from "@matchwire/db";
import { beginMcpOperation, hasExtension, mcpActivitySlot } from "@matchwire/edition";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { mcp } from "@better-auth/mcp";
import type { BetterAuthPlugin } from "better-auth";
import { PRIVATE_KEY_JWT_SIGNING_ALGORITHMS } from "better-auth/oauth2";
import { publicOriginFromRequest } from "./request-origin.server";

/**
 * Realm-shared MCP OAuth plumbing: the two authorization
 * servers — candidate at `/api/auth`, staff at `/api/org-auth` — run the same
 * access-token TTL policy, the same canonical-resource floor, the same
 * public-origin request canonicalization, the same signed-consent-query
 * verification and the same RFC 8707 resource check against their own
 * canonical resource URL. ONE implementation here keeps the realms symmetric
 * by construction; everything realm-specific (paths, scope allowlists,
 * session gates) stays in each realm's own module.
 */

/** The protocol endpoints `@better-auth/mcp` mounts under a realm's base path. */
export const MCP_OAUTH_AUTHORIZE_ENDPOINT = "/oauth2/authorize";
export const MCP_OAUTH_TOKEN_ENDPOINT = "/oauth2/token";
export const MCP_OAUTH_REGISTER_ENDPOINT = "/oauth2/register";
export const MCP_OAUTH_CONSENT_ENDPOINT = "/oauth2/consent";
export const MCP_OAUTH_REVOKE_ENDPOINT = "/oauth2/revoke";
export const MCP_OAUTH_INTROSPECT_ENDPOINT = "/oauth2/introspect";

/**
 * How a client may prove who it is at either realm's token endpoint. A client
 * picks its method from this list, and some hosted clients sign when it names
 * `private_key_jwt`. ADR-0098 says why both realms accept that method. RFC 8414
 * requires the algorithms beside it, and they are the ones the library verifies.
 */
export const MCP_OAUTH_TOKEN_ENDPOINT_AUTH = {
  token_endpoint_auth_methods_supported: [
    "client_secret_basic",
    "client_secret_post",
    "private_key_jwt",
    "none",
  ],
  token_endpoint_auth_signing_alg_values_supported: [...PRIVATE_KEY_JWT_SIGNING_ALGORITHMS],
};

/** The backend's built-in port, the way `apps/backend/src/server.ts` reads it under `just dev`. */
const BACKEND_PORT_DEFAULT = "8080";

/**
 * The realm's canonical MCP resource for the 1.7 authorization server. `@better-auth/mcp`
 * makes the canonical MCP URL a REQUIRED,
 * validated option — an absolute `https:` URL, or `http:` on a loopback host
 * — and binds every issued token to it. matchwire derives it from
 * `MW_PUBLIC_BACKEND_URL` (`mcpConnectUrl()` / `orgMcpConnectUrl()`), which
 * a dev or self-host checkout may leave unset: then the floor is the
 * machine-local loopback origin on the backend's own port
 * (`MW_BACKEND_PORT`, the port `just dev` hands the backend), the one
 * plain-http origin the plugin itself admits. A configured origin that is
 * neither https nor loopback — a plain-http LAN self-host — refuses to boot
 * here, naming the variable: plaintext over a network is not admitted, and the plugin's validation is
 * never bypassed from outside it.
 */
export function mcpOAuthResource(
  canonical: string | null,
  path: "/mcp" | "/mcp/org",
  env: { MW_BACKEND_PORT?: string } = process.env,
): string {
  if (canonical === null) {
    // A port the backend could not listen on (empty, non-numeric, out of
    // range) is the default, the way the TTL env falls back: the floor must
    // always be a URL the plugin admits, whatever the env holds.
    const raw = env.MW_BACKEND_PORT?.trim() ?? "";
    const port =
      /^\d{1,5}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 65535
        ? raw
        : BACKEND_PORT_DEFAULT;
    return `http://127.0.0.1:${port}${path}`;
  }
  const url = new URL(canonical);
  if (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    return canonical;
  }
  throw new Error(
    "MW_PUBLIC_BACKEND_URL must be an https:// origin or a loopback http:// origin for MCP OAuth — " +
      `got ${url.origin}. Put TLS in front of the backend, or unset the variable for the loopback floor.`,
  );
}

/** The plugin's own loopback rule: `localhost`, `[::1]`, or a `127.0.0.0/8` address. */
function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/** The authorize grant a signed consent query carries, as the consent page renders it. */
export interface ConsentGrant {
  clientId: string;
  scopes: string[];
  redirectURI: string | null;
  /** The signed query verbatim — what the page posts back to the consent endpoint. */
  oauthQuery: string;
}

/**
 * The grant the authorization server parked in the consent page's URL: the plugin signs the
 * whole authorize query with the realm's
 * secret (`exp`, `ba_iat`, `ba_param` and `sig` ride along) and redirects
 * to the consent page with it; the page renders only a query whose
 * signature verifies and whose `exp` is in the future — a crafted link
 * cannot present a grant that differs from what accepting would mint, and
 * an expired one has nothing to decide on. `params` is the DOCUMENT's query
 * (a data request's `_routes` dropped), because every byte of it is under
 * the signature.
 */
export async function verifyConsentQuery(
  params: URLSearchParams,
  secret: string,
): Promise<ConsentGrant | null> {
  const oauthQuery = params.toString();
  if (!(await verifyOAuthQueryParams(oauthQuery, secret))) return null;
  const clientId = params.get("client_id");
  if (clientId === null || clientId === "") return null;
  return {
    clientId,
    scopes: (params.get("scope") ?? "").split(" ").filter((scope) => scope !== ""),
    redirectURI: params.get("redirect_uri"),
    oauthQuery,
  };
}

/**
 * The `error_description` of the refusal below. RFC 6749 §4.1.2.1 defines the
 * field as ASCII text for the developer of the client (no double quote, no
 * backslash), so it is one fixed English sentence with no catalog, like every
 * `error_description` the library writes.
 */
export const SCOPE_NAMES_NOTHING_DESCRIPTION =
  "The scope parameter names no scope. Name at least one scope, or leave the parameter out.";

/**
 * Whether an authorization query carries a `scope` parameter that names no
 * scope: `scope=`, or a value of spaces only (a plus sign in a query is a
 * space). The split is the library's own (on the space character, empty
 * parts dropped), so the rule and the library agree on every value. A query
 * WITHOUT the parameter is not such a query: it asks for the client's whole
 * list. Of a repeated parameter the first value is read, as
 * `verifyConsentQuery` reads it; the library refuses a repeated `scope`
 * before it signs anything, so that reading never decides a request.
 */
export function scopeNamesNothing(params: URLSearchParams): boolean {
  const scope = params.get("scope");
  if (scope === null) return false;
  return scope.split(" ").every((part) => part === "");
}

/** Where the library's answer to an authorization request sends the browser. */
async function authorizeAnswerTarget(
  answer: Response,
): Promise<{ location: string; json: boolean } | null> {
  if (answer.status >= 300 && answer.status < 400) {
    const location = answer.headers.get("location");
    return location === null ? null : { location, json: false };
  }
  // The library answers a request that a script made (`Sec-Fetch-Mode: cors`,
  // or `Accept: application/json`) with 200 and the address in the body.
  if (!answer.ok || !(answer.headers.get("content-type") ?? "").includes("application/json")) {
    return null;
  }
  try {
    const body: unknown = await answer.clone().json();
    if (typeof body !== "object" || body === null) return null;
    const { redirect, url } = body as { redirect?: unknown; url?: unknown };
    return redirect === true && typeof url === "string" ? { location: url, json: true } : null;
  } catch {
    return null;
  }
}

/**
 * The refusal of an authorization request whose `scope` names no scope, in
 * place of the consent page (ADR-0098). The library reads such a `scope` as
 * given, checks nothing and signs the request for a consent that lists no
 * permission; accepting it stores a consent for one empty scope and ends in
 * `invalid_scope` at the token endpoint. Both realms answer `invalid_scope`
 * here instead, where the library answers it for an unknown scope.
 *
 * The library answers first, and this function acts only on an answer that
 * carries a query SIGNED with the realm's secret. The library signs a
 * request only after it has checked the client and matched the redirect URI
 * against the client's registered ones, so the refusal goes to a redirect
 * URI the library accepted for that client: it and `state` are read from
 * the signed query, never from the request. Every other answer of the
 * library — its own refusal, an error page, anything unsigned — is returned
 * unchanged, as is every answer to a request that names a scope or carries
 * no `scope` at all.
 *
 * `iss` is the realm's issuer as its discovery document composes it: the
 * public origin plus the realm's mount path (RFC 9207). `request` is the
 * authorization request, `basePath` that mount path, and `secret` is asked
 * only for a request whose `scope` names nothing. No consent and no
 * authorization code is stored: the signed query is dropped with the
 * library's answer.
 */
export async function refuseScopeThatNamesNothing(
  request: Request,
  answer: Response,
  realm: { basePath: string; secret: () => Promise<string> },
): Promise<Response> {
  if (!scopeNamesNothing(new URL(request.url).searchParams)) return answer;
  const target = await authorizeAnswerTarget(answer);
  if (target === null) return answer;
  const question = target.location.indexOf("?");
  if (question === -1) return answer;
  const signed = new URLSearchParams(target.location.slice(question + 1));
  if (!signed.has("sig")) return answer;
  const grant = await verifyConsentQuery(signed, await realm.secret());
  if (grant === null || grant.scopes.length > 0 || grant.redirectURI === null) return answer;
  let refusal: URL;
  try {
    refusal = new URL(grant.redirectURI);
  } catch {
    return answer;
  }
  refusal.searchParams.append("error", "invalid_scope");
  refusal.searchParams.append("error_description", SCOPE_NAMES_NOTHING_DESCRIPTION);
  const state = signed.get("state");
  if (state !== null && state !== "") refusal.searchParams.append("state", state);
  refusal.searchParams.append("iss", `${publicOriginFromRequest(request)}${realm.basePath}`);
  if (target.json) return Response.json({ redirect: true, url: refusal.toString() });
  return new Response(null, { status: 302, headers: { Location: refusal.toString() } });
}

/** Access-token TTL default — better-auth's own plugin default, made explicit. */
export const MCP_OAUTH_ACCESS_TOKEN_TTL_S_DEFAULT = 3600;

/**
 * Use the same positive lifetime in seconds in both realms. Fall back to one hour for
 * invalid configuration so a bad value cannot create an unbounded token.
 */
export function mcpOAuthAccessTokenTtl(
  env: { MW_MCP_OAUTH_ACCESS_TOKEN_TTL_S?: string } = process.env,
): number {
  const raw = env.MW_MCP_OAUTH_ACCESS_TOKEN_TTL_S;
  if (raw === undefined || raw.trim() === "") return MCP_OAUTH_ACCESS_TOKEN_TTL_S_DEFAULT;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : MCP_OAUTH_ACCESS_TOKEN_TTL_S_DEFAULT;
}

type McpProvider = ReturnType<typeof mcp>;

/**
 * The authorization server of a realm without the library's rule for the end
 * of a session. When a session is deleted, that rule revokes every access
 * token that names it, and every refresh token that names it and lacks
 * `offline_access`. Here a sign-out ends the browser session and nothing else:
 * a connected AI goes on until the person revokes the connection (ADR-0073).
 * Everything else that the plugin sets up passes through. The rule also sends
 * back-channel logout messages. Neither realm loses any, because they need the
 * JWT plugin, which both turn off.
 */
export function keepTokensAtSignOut(
  provider: McpProvider,
): Omit<McpProvider, "init"> & Required<Pick<BetterAuthPlugin, "init">> {
  return {
    ...provider,
    init: async (context: Parameters<typeof provider.init>[0]) => {
      const setup = await provider.init(context);
      const { databaseHooks } = setup.options;
      const { delete: _revokeTokens, ...session } = databaseHooks.session;
      return {
        ...setup,
        options: { ...setup.options, databaseHooks: { ...databaseHooks, session } },
      };
    },
  };
}

/**
 * A TLS proxy can leave the request URL on an internal origin. Use the same public origin
 * for absolute authorization links and issuer metadata. A configured `BETTER_AUTH_URL`
 * still takes precedence.
 */
export function canonicalPublicRequest(request: Request): Request {
  const url = new URL(request.url);
  const canonical = new URL(`${url.pathname}${url.search}`, publicOriginFromRequest(request));
  if (canonical.origin === url.origin) return request;
  return new Request(canonical, request);
}

/**
 * A realm's answer to its authorization endpoint asked by POST, PUT, PATCH
 * or DELETE — the methods the framework hands a route's action. The library
 * takes the authorization request as a POST too, parameters in the body, and
 * answers that form from a stored consent without the consent screen;
 * nothing the product serves sends it. Each realm's mount returns this before
 * the library, a session or the body is read. The consent endpoint's own
 * re-run of the authorization happens inside the library and never passes
 * the mount.
 */
export function refuseAuthorizeMethod(): Response {
  return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
}

/**
 * The `resource` parameter of a token request, or null when absent or the
 * body is unreadable (a malformed body is better-auth's error to shape, not
 * the interceptor's).
 */
async function tokenParam(
  request: Request,
  key: "resource" | "grant_type",
): Promise<string | null> {
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const body: unknown = await request.json();
      const resource =
        typeof body === "object" && body !== null && key in body
          ? (body as Record<string, unknown>)[key]
          : undefined;
      return typeof resource === "string" ? resource : null;
    }
    const params = new URLSearchParams(await request.text());
    if (key === "grant_type" && params.getAll(key).length !== 1) return null;
    return params.get(key);
  } catch {
    return null;
  }
}

/**
 * A token request whose refresh keeps `offline_access`. A client may name
 * fewer scopes at a refresh (RFC 6749 §6). The library stores that shorter
 * list on the next refresh token, and without `offline_access` it gives out no
 * further one, or refuses the refresh once the session has ended. The client
 * would then lose the connection without a revocation (ADR-0073), so the
 * scope is put back before the library reads the request. The other scopes
 * that the client left out stay out, and the library still refuses a scope
 * that the refresh token does not hold. The answer states the scopes given.
 *
 * Every other request is returned unchanged: another grant, a refresh without
 * `scope`, a `scope` that names nothing, a repeated `scope`, a refresh token
 * that does not hold `offline_access` (the library would refuse the added
 * scope), and a body that is no readable form. The library shapes the answer
 * to each of them.
 */
export async function keepOfflineAccess(
  request: Request,
  holdsOfflineAccess: (refreshToken: string) => Promise<boolean>,
): Promise<Request> {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(await request.clone().text());
  } catch {
    return request;
  }
  const scopes = params.getAll("scope");
  if (params.get("grant_type") !== "refresh_token" || scopes.length !== 1) return request;
  const names = scopes.flatMap((scope) => scope.split(" ")).filter((name) => name !== "");
  if (names.length === 0 || names.includes("offline_access")) return request;
  if (!(await holdsOfflineAccess(params.get("refresh_token") ?? ""))) return request;
  params.set("scope", `${scopes[0]} offline_access`);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request, { headers, body: params.toString() });
}

/** Only the code exchange can issue a new grant. Never pass the response to a subscriber. */
export async function exchangeMcpGrant(
  request: Request,
  realm: "candidate" | "staff",
  delegate: (request: Request) => Promise<Response>,
) {
  if (!hasExtension(mcpActivitySlot)) return delegate(request);
  const gpc = request.headers.get("Sec-GPC") === "1";
  async function grantType() {
    try {
      return await tokenParam(request.clone(), "grant_type");
    } catch {
      return null;
    }
  }
  const grant = grantType();
  const response = await delegate(request);
  async function observe() {
    if (!response.ok) return;
    const copy = response.clone();
    if ((await grant) !== "authorization_code") return;
    const body: unknown = await copy.json();
    if (
      !body ||
      typeof body !== "object" ||
      !("access_token" in body) ||
      typeof body.access_token !== "string"
    )
      return;
    const resolve = realm === "candidate" ? resolveOAuthAccessToken : resolveStaffOAuthAccessToken;
    const token = await resolve(getDb(), body.access_token, true);
    if (token?.mcpPrincipal && token.issuedAt)
      beginMcpOperation(token.mcpPrincipal, gpc)?.announce("issued", token.issuedAt);
  }
  void observe().catch(() => console.error("MCP grant observation failed"));
  return response;
}

/**
 * RFC 8707 resource indication for a token request: when the realm's
 * canonical MCP resource is configured, a mismatched `resource` parameter is
 * refused; a null canonical (env unset — the loopback floor is the plugin's
 * only resource then, and the plugin's own `invalid_target` covers it) or an
 * absent parameter skips the check. The plugin validates the parameter
 * against its resource rows as well; this app-side check stays as the
 * second, env-named line. Each realm passes ITS canonical URL — handing the
 * other realm's resource to this check is exactly the mismatch it refuses.
 */
export async function rejectMismatchedResource(
  request: Request,
  canonical: string | null,
): Promise<Response | null> {
  if (canonical === null) return null;
  const resource = await tokenParam(request.clone(), "resource");
  if (resource === null || resource === canonical) return null;
  return Response.json(
    {
      error: "invalid_target",
      error_description: `resource must be the canonical MCP endpoint ${canonical}`,
    },
    { status: 400 },
  );
}
