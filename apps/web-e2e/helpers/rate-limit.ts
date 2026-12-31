import { randomBytes } from "node:crypto";

/** What the helper needs of a Playwright `Page` or `BrowserContext`. */
export type RateLimitBucketOwner =
  | { setExtraHTTPHeaders(headers: Record<string, string>): Promise<void> }
  | { context(): { setExtraHTTPHeaders(headers: Record<string, string>): Promise<void> } };

/**
 * Give one browser context an auth rate-limit bucket of its own, as a
 * person at another address has.
 *
 * The production bundle enforces better-auth's rate limit, keyed by the
 * client IP read from `x-forwarded-for` (a single entry is honored as-is
 * when no trusted proxies are configured). Playwright talks to the lane's
 * server directly, so every request arrives without that header and the
 * whole lane shares ONE bucket per path: the parallel scenarios would spend
 * the three password sign-ins per 10 s, and the magic-link plugin's five
 * verifies per 60 s, between them. A private address isolates each
 * scenario. The organization sign-up limiter also uses this header
 * to choose a bucket.
 *
 * Given a page, the address is set on its context, so the page's own
 * `request` sends it too. Each call draws a new address: the sign-in helpers
 * call it before every walk, so a scenario that signs in several times stays
 * under the ceiling as well.
 */
export async function isolateRateLimitBucket(owner: RateLimitBucketOwner): Promise<void> {
  const [b, c, d] = randomBytes(3);
  const target = "context" in owner ? owner.context() : owner;
  await target.setExtraHTTPHeaders({ "x-forwarded-for": `10.${b}.${c}.${d}` });
}
