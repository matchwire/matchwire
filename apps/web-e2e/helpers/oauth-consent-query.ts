import { createHmac } from "node:crypto";

/**
 * The signed consent query `@better-auth/mcp` sends the browser to the
 * consent page with: the authorize query plus `exp` (seconds),
 * `ba_iat` (milliseconds) and `ba_param` (the signed parameter names), signed
 * with the realm's auth secret — HMAC-SHA256 over the canonical form (every
 * pair sorted by key, then value, `URLSearchParams` encoding), standard
 * base64. The lanes pin both realm secrets (playwright.vrt.config.ts), so a
 * seeded consent URL can be minted without walking the authorize endpoint:
 * VRT renders `/oauth/consent` and `/org/oauth/consent` from this query the
 * way the real redirect lands. `oauth-consent-query.test.ts` pins the shape
 * against the plugin's own `verifyOAuthQueryParams`, so an upstream change
 * to the signature surfaces as a red unit test, not as both consent shots
 * silently redirecting home.
 */

/** The realm auth secrets the e2e and VRT lanes pin on their web processes. */
export const E2E_AUTH_SECRETS = {
  candidate: "e2e-candidate-auth-secret",
  staff: "e2e-staff-auth-secret",
} as const;

const SIGNED_PARAM_NAMES = "ba_param";

/** The plugin's canonical form: pairs sorted by key, then by value. */
export function canonicalizeOAuthQuery(params: URLSearchParams): string {
  const canonical = new URLSearchParams();
  const entries = [...params.entries()].sort(([keyA, valueA], [keyB, valueB]) => {
    if (keyA < keyB) return -1;
    if (keyA > keyB) return 1;
    if (valueA < valueB) return -1;
    if (valueA > valueB) return 1;
    return 0;
  });
  for (const [key, value] of entries) canonical.append(key, value);
  return canonical.toString();
}

/** `makeSignature` from better-auth's crypto: HMAC-SHA256, standard base64. */
export function signOAuthQuery(canonical: string, secret: string): string {
  return createHmac("sha256", secret).update(canonical, "utf8").digest("base64");
}

export interface ConsentQueryInput {
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  /** Seconds the signature stays valid; the page only needs "in the future". */
  validForSeconds?: number;
}

/**
 * The consent URL's query for one realm, signed the way the authorize
 * endpoint signs it (`exp`, `ba_iat`, `ba_param`, then `sig`).
 */
export function signedConsentQuery(
  realm: keyof typeof E2E_AUTH_SECRETS,
  input: ConsentQueryInput,
  now: number = Date.now(),
): string {
  const params = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: input.scopes.join(" "),
    state: "vrt-state",
    code_challenge: "vrt-code-challenge-vrt-code-challenge-vrt-c",
    code_challenge_method: "S256",
    prompt: "consent",
  });
  params.set("exp", String(Math.floor(now / 1000) + (input.validForSeconds ?? 30 * 24 * 60 * 60)));
  params.set("ba_iat", String(now));
  for (const name of [...new Set([...params.keys(), SIGNED_PARAM_NAMES])].sort()) {
    params.append(SIGNED_PARAM_NAMES, name);
  }
  params.set("sig", signOAuthQuery(canonicalizeOAuthQuery(params), E2E_AUTH_SECRETS[realm]));
  return params.toString();
}
