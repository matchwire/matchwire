/**
 * The consent screens' trust frame derives its return-host line from the
 * STORED grant's `redirectURI` and NOTHING else — never a query parameter.
 * Fail-closed: a missing value, an unparsable one, or any non-http(s) scheme
 * yields null and the line is omitted entirely. Only the hostname renders
 * (never the full URL, never a link): the URI is attacker input — RFC 7591
 * registration is deliberately unauthenticated — and a crafted path/query has
 * no business borrowing the page's trust. Shared by both realms' routes
 * (`/oauth/consent`, `/org/oauth/consent`); the same stored grant on both
 * sides, the same fence.
 */
export function consentReturnHost(redirectURI: string | null): string | null {
  if (redirectURI === null) return null;
  let url: URL;
  try {
    url = new URL(redirectURI);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.hostname;
}
