import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Deployment gate (ADR-0094): when `MW_BASIC_AUTH` ("user:password")
 * is set, every route — `/signin` included — demands matching HTTP Basic
 * credentials before any loader/action runs, and every response is stamped
 * `noindex`. Unset (the default) the gate is inert: local dev, CI, and
 * self-hosters see no change. This is one shared secret in front of the
 * deployment, not application auth; application sessions and roles remain separate.
 *
 * The machine-called MCP OAuth endpoints of both realms ride their own
 * variable, `MW_BASIC_AUTH_MCP`, and never consult `MW_BASIC_AUTH`: MCP
 * clients fetch discovery and call register/token server-side and cannot
 * answer a Basic challenge, so a gated deployment that wants remote
 * connectors leaves the MCP variable unset — setting it (any value)
 * effectively disables connectors for that deployment.
 */

const ROBOTS_HEADER = ["X-Robots-Tag", "noindex, nofollow"] as const;

/**
 * The MCP OAuth protocol surface, the same three endpoints for the candidate
 * realm and the staff realm: RFC 8414 discovery (each issuer carries its
 * realm's mount path, so its document sits at the path-insertion form), RFC
 * 7591 dynamic client registration, and token exchange — anonymous by design, protected
 * by OAuth itself (PKCE + consent), like the ungated backend's `/mcp`,
 * `/mcp/org` and their RFC 9728 metadata. Everything else a discovery
 * document names stays under the main gate: the browser-navigated legs
 * (sign-in, consent, the authorize interceptor) because browsers can answer
 * the Basic challenge, revocation and introspection because no connection
 * needs them to complete.
 *
 * Spelled out here rather than composed from the realms' modules, so the
 * whole list of paths this gate leaves open reads in one place.
 */
const MCP_OAUTH_PATHS = new Set([
  "/.well-known/oauth-authorization-server/api/auth",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/token",
  "/.well-known/oauth-authorization-server/api/org-auth",
  "/api/org-auth/oauth2/register",
  "/api/org-auth/oauth2/token",
]);

/** Timing-safe over digests so unequal lengths compare without throwing. */
function credentialsMatch(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** The decoded `user:password`, or null for a missing/non-Basic/bad header. */
function decodeBasicAuth(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (header === null) return null;
  const [scheme, payload, ...rest] = header.split(" ");
  if (scheme?.toLowerCase() !== "basic" || payload === undefined || rest.length > 0) return null;
  try {
    return Buffer.from(payload, "base64").toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Root server middleware. Returning a Response short-circuits the chain
 * (react-router only auto-runs `next()` when a middleware returns undefined),
 * so the 401 goes out before any handler; on a match we run the chain and
 * append the robots header.
 */
export async function previewGate(
  { request }: { request: Request },
  next: () => Promise<Response>,
): Promise<Response | undefined> {
  // Read per-request: tests stub the env, and rotation needs no code change.
  const url = new URL(request.url);
  const expected = MCP_OAUTH_PATHS.has(url.pathname)
    ? process.env.MW_BASIC_AUTH_MCP
    : process.env.MW_BASIC_AUTH;
  if (expected === undefined || expected === "") return undefined;

  // Railway's deploy healthcheck cannot send credentials (no header support —
  // docs.railway.com/reference/healthchecks), so a gated /api/health fails
  // every dev/PR web deploy. Scope the pass-through to the checker's
  // documented Host: the edge routes by Host, so external clients cannot reach
  // the service with this hostname — the public surface keeps answering 401.
  // The endpoint itself is anonymous-safe by design: no organization
  // data, fixed body, no error details).
  if (url.pathname === "/api/health" && url.hostname === "healthcheck.railway.app") {
    return undefined;
  }

  const presented = decodeBasicAuth(request);
  if (presented === null || !credentialsMatch(presented, expected)) {
    return new Response("Unauthorized", {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Basic realm="matchwire preview", charset="UTF-8"',
        [ROBOTS_HEADER[0]]: ROBOTS_HEADER[1],
      },
    });
  }

  const response = await next();
  response.headers.set(ROBOTS_HEADER[0], ROBOTS_HEADER[1]);
  return response;
}
