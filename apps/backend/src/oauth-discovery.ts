import { candidateOAuthScopes, employerOAuthScopes } from "@matchwire/schema";

/**
 * Clients follow the RFC 9728 metadata pointer to the correct authorization server. The
 * metadata of `/mcp` stays at the well-known URL without a path suffix, and that of
 * `/mcp/org` carries the suffix `/mcp/org`; neither address says anything about the
 * issuer. Each document names its realm's issuer, the web origin plus the realm's mount
 * path, exactly as the realm's RFC 8414 document and the `iss` of its authorization
 * responses do. If either origin is absent or invalid, return 404 and advertise only
 * `Bearer` to avoid sending clients to a broken URL (ADR-0175).
 */

/**
 * The two realms' issuer paths — apps/web's `CANDIDATE_AUTH_BASE_PATH` and
 * `STAFF_AUTH_BASE_PATH`, held as constants here because the dependency arrow
 * forbids the import (backend never imports apps/web). A cross-app contract of
 * `MW_PUBLIC_WEB_URL`'s kind; the discovery unit tests pin the composed issuers
 * verbatim so a drift on either side surfaces as a red assertion, not a broken
 * connect.
 */
const CANDIDATE_AUTH_ISSUER_PATH = "/api/auth";
const STAFF_AUTH_ISSUER_PATH = "/api/org-auth";

/** `new URL(path, origin).href`, or null when the env value is unusable. */
function publicUrl(origin: string | undefined, path: string): string | null {
  if (origin === undefined || origin.trim() === "") return null;
  try {
    return new URL(path, origin).href;
  } catch {
    return null;
  }
}

export interface McpProtectedResource {
  /** The metadata document served at the resource's well-known URL. */
  metadata: {
    resource: string;
    authorization_servers: string[];
    scopes_supported: string[];
    bearer_methods_supported: string[];
  };
  /** The absolute PRM URL for the 401 `WWW-Authenticate` challenge. */
  prmUrl: string;
}

interface DiscoveryEnv {
  MW_PUBLIC_BACKEND_URL?: string;
  MW_PUBLIC_WEB_URL?: string;
}

/** ONE builder for both realms' documents — dark the same way, shaped the same way. */
function protectedResource(
  env: DiscoveryEnv,
  paths: { resource: string; prm: string; issuer: string },
  scopes: readonly string[],
): McpProtectedResource | null {
  const resource = publicUrl(env.MW_PUBLIC_BACKEND_URL, paths.resource);
  const prmUrl = publicUrl(env.MW_PUBLIC_BACKEND_URL, paths.prm);
  const webUrl = publicUrl(env.MW_PUBLIC_WEB_URL, "/");
  const isDark = resource === null || prmUrl === null || webUrl === null;
  if (isDark) return null;
  const origin = new URL(webUrl).origin;
  return {
    metadata: {
      resource,
      authorization_servers: [`${origin}${paths.issuer}`],
      scopes_supported: [...scopes, "offline_access"],
      bearer_methods_supported: ["header"],
    },
    prmUrl,
  };
}

/** The candidate `/mcp` PRM when both public origins are configured, else null (dark). */
export function mcpProtectedResource(env: DiscoveryEnv = process.env): McpProtectedResource | null {
  // The candidate consent allowlist verbatim (ADR-0105) — the same
  // vocabulary the AS advertises; employer scopes and the wildcard are
  // deliberately absent from both faces.
  return protectedResource(
    env,
    {
      resource: "/mcp",
      prm: "/.well-known/oauth-protected-resource",
      issuer: CANDIDATE_AUTH_ISSUER_PATH,
    },
    candidateOAuthScopes(),
  );
}

/** The staff `/mcp/org` PRM when both public origins are configured, else null (dark). */
export function orgMcpProtectedResource(
  env: DiscoveryEnv = process.env,
): McpProtectedResource | null {
  // The employer consent allowlist verbatim — the census-pinned
  // vocabulary the staff AS advertises; never `scim:write`, never `*`.
  return protectedResource(
    env,
    {
      resource: "/mcp/org",
      prm: "/.well-known/oauth-protected-resource/mcp/org",
      issuer: STAFF_AUTH_ISSUER_PATH,
    },
    employerOAuthScopes(),
  );
}

/**
 * Both challenges must point to the same resource metadata when discovery is available. A
 * 401 has no grant and must omit error and scope. A 403 names insufficient scope and the
 * scopes for reauthorization. Compose one quoted challenge because a second `res.set`
 * would overwrite the first (RFC 6750 §3).
 */
export interface McpEntranceChallenges {
  /** The 401 challenge value. */
  unauthorized(): string;
  /** The 403 step-up challenge value for `scopes` (granted ∪ required). */
  insufficientScope(scopes: readonly string[]): string;
}

function renderChallenge(prm: McpProtectedResource | null, params: [string, string][]): string {
  const all = prm === null ? params : [...params, ["resource_metadata", prm.prmUrl]];
  if (all.length === 0) return "Bearer";
  return `Bearer ${all.map(([name, value]) => `${name}="${value}"`).join(", ")}`;
}

function challengesOf(
  prmOf: (env: DiscoveryEnv) => McpProtectedResource | null,
  env?: DiscoveryEnv,
): McpEntranceChallenges {
  // Resolved per call, never captured: `process.env` may be lit after the
  // app was assembled (the tests stub it per request), and a captured
  // object would freeze the dark state.
  const prm = () => prmOf(env ?? process.env);
  return {
    unauthorized: () => renderChallenge(prm(), []),
    insufficientScope: (scopes) =>
      renderChallenge(prm(), [
        ["error", "insufficient_scope"],
        ["scope", [...new Set(scopes)].join(" ")],
      ]),
  };
}

/** The `/mcp` entrance's challenges, and a bundle route's. */
export function mcpChallenges(env?: DiscoveryEnv): McpEntranceChallenges {
  return challengesOf(mcpProtectedResource, env);
}

/** The staff entrance's (`/mcp/org`) challenges. */
export function orgMcpChallenges(env?: DiscoveryEnv): McpEntranceChallenges {
  return challengesOf(orgMcpProtectedResource, env);
}

/** The `/mcp` entrance's 401 challenge, and a bundle route's. */
export function wwwAuthenticateChallenge(env: DiscoveryEnv = process.env): string {
  return mcpChallenges(env).unauthorized();
}

/**
 * Preserve all granted scopes, including `offline_access`, then append each missing scope
 * once. The provider replaces the consent in place, so omitting an existing grant would
 * narrow access.
 */
export function stepUpScope(granted: readonly string[], missing: readonly string[]): string[] {
  return [...new Set([...granted.filter((scope) => scope !== ""), ...missing])];
}
