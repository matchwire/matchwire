import { createHash } from "node:crypto";
import {
  createMemoryRateLimiter,
  createRateLimiter,
  isCacheEnabled,
  type RateLimitGate,
  type RateLimitOptions,
} from "@matchwire/cache";

/**
 * Rate limiting at the bearer boundary: storage selection and env tuning for
 * the limiter the bearer guard reads and counts on, and the key a credential
 * is counted under. Kept separate from `app.ts` so the seam is unit-testable.
 */

const DEFAULT_LIMIT = 100;
const DEFAULT_WINDOW_S = 60;

/** A positive-integer env var, or the fallback on unset/garbage. */
function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Build the API boundary limiter: `MW_API_RATE_LIMIT` requests (default 100)
 * per `MW_API_RATE_WINDOW_S` seconds (default 60) per key. One limiter holds
 * both budgets, told apart by their keys: a credential that resolved is
 * counted under {@link credentialRateLimitKey}, every other request under its
 * client IP (`docs/decisions/0277`). Upstash
 * configured (`isCacheEnabled`, ADR-0031) → the shared `createRateLimiter`
 * under the API prefix of the `mw:rl` family, so horizontally scaled
 * instances share counters; otherwise the in-process fallback (always-on
 * defense, per-instance counters).
 */
export function createApiRateLimiter(): RateLimitGate {
  const requests = positiveIntFromEnv("MW_API_RATE_LIMIT", DEFAULT_LIMIT);
  const window: RateLimitOptions["window"] = `${positiveIntFromEnv("MW_API_RATE_WINDOW_S", DEFAULT_WINDOW_S)} s`;
  return isCacheEnabled()
    ? createRateLimiter({ requests, window, prefix: "mw:rl:api" })
    : createMemoryRateLimiter({ requests, window });
}

/** Says what the digest below is of, so it equals no other digest of the same secret. */
const CREDENTIAL_KEY_DOMAIN = "matchwire:rate-limit:credential:v1\0";

/**
 * The key one credential's budget is counted under: `cred:` and 32 base64url
 * characters of a SHA-256 over a fixed prefix and the presented secret. The
 * same derivation for every credential kind — key, candidate token, staff
 * token — so it names no person and no organization. The prefix makes it a
 * different value from the hash the credential store keeps, so a counter key
 * read out of the limiter's store finds no credential row. It is derived only
 * from a secret that has resolved, and it is never logged. Every other request
 * is counted under a valid IP address or the word `unknown`, so the two kinds
 * of key never meet.
 */
export function credentialRateLimitKey(secret: string): string {
  const digest = createHash("sha256").update(CREDENTIAL_KEY_DOMAIN).update(secret).digest();
  return `cred:${digest.toString("base64url").slice(0, 32)}`;
}
