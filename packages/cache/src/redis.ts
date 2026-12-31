import { Redis } from "@upstash/redis";

let rateLimitClient: Redis | undefined;

/**
 * How many times the rate limits' client sends a request again after it could
 * not be sent. The waits between tries are the client library's own first
 * two, so a store that refuses the connection is given up on in about a fifth
 * of a second, with the refusal still readable in what is thrown.
 */
const RATE_LIMIT_STORE_RETRIES = 2;

/**
 * How long a rate limit waits for its store before it stops waiting, in
 * milliseconds. The one place this number is written: the shared limiter
 * gives up at it, and a caller that counts on the store directly reads it
 * from here.
 */
export const RATE_LIMIT_STORE_WAIT_MS = 1_000;

/**
 * How long after it was sent the rate limits' client cancels a request, in
 * milliseconds: twice the wait, so the wait always ends first and the
 * cancelling is never what a caller sees. It closes the connection of a
 * request nobody is waiting for any more.
 */
const RATE_LIMIT_STORE_CANCEL_MS = 2 * RATE_LIMIT_STORE_WAIT_MS;

function restCredentials(): { url: string; token: string } {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error("UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set");
  }
  return { url, token };
}

/** True when Upstash Redis env is present, so limits can share counters. */
export function isCacheEnabled(): boolean {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

/**
 * Reuse one client for all counters. Throw if either credential is missing.
 * Each request needs a fresh signal because an expired signal would cancel
 * every later request before the client could send it.
 */
export function getRateLimitRedis(): Redis {
  if (rateLimitClient) return rateLimitClient;
  rateLimitClient = new Redis({
    ...restCredentials(),
    retry: { retries: RATE_LIMIT_STORE_RETRIES },
    signal: () => AbortSignal.timeout(RATE_LIMIT_STORE_CANCEL_MS),
  });
  return rateLimitClient;
}

/** Only tests need this: the client keeps its initial credentials. */
export function resetRedis(): void {
  rateLimitClient = undefined;
}
