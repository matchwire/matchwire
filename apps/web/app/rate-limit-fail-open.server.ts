import {
  createRateLimiter,
  createRateLimitFailOpenRecorder,
  isCacheEnabled,
  type RateLimitFailOpenRecorder,
  type RateLimitOptions,
} from "@matchwire/cache";
import * as Sentry from "@sentry/react-router";
import { errorLogLines } from "./error-log.server";

/**
 * The web process's one record of requests a rate limit let through because
 * its store could not count (ADR-0268). Every limit in this app that passes a
 * request on a store failure — the soft limits built below and the two auth
 * realms' counters — adds to this one count: they all read the same store, so
 * a record per limit would say the same thing once each.
 *
 * The fold and the tracker are read when a record is written, as at the other
 * capture sites.
 */
export const webRateLimitFailOpen: RateLimitFailOpenRecorder = createRateLimitFailOpenRecorder(
  (error) => errorLogLines(error),
  (error, context) => Sentry.captureException(error, context),
);

/** What this module reads of a limiter: the shared one, or one a test hands in. */
export interface CountingLimiter {
  limit(key: string): Promise<{ success: boolean; reason?: "timeout" }>;
}

/**
 * Ask `limiter` whether `key` may proceed, for a limit that is a courtesy
 * brake and not a correctness gate: a store that cannot count must not take
 * the feature down with it, so a limiter that throws, or that stopped waiting
 * for its store, lets the request through — and that is recorded.
 */
export async function rateLimitAllows(
  limiter: CountingLimiter,
  key: string,
  failOpen: RateLimitFailOpenRecorder = webRateLimitFailOpen,
): Promise<boolean> {
  let answer: Awaited<ReturnType<CountingLimiter["limit"]>>;
  try {
    answer = await limiter.limit(key);
  } catch (error) {
    failOpen.storeFailed(error);
    return true;
  }
  if (answer.reason === "timeout") {
    failOpen.storeTimedOut();
    return true;
  }
  failOpen.storeAnswered();
  return answer.success;
}

/**
 * A soft limit over the shared store: the returned check answers whether
 * `key` may proceed. Without a configured store nothing is counted and every
 * request proceeds; the limiter is built on the first counted request.
 */
export function createSoftRateLimit(options: RateLimitOptions): (key: string) => Promise<boolean> {
  let limiter: CountingLimiter | undefined;
  return async (key) => {
    if (!isCacheEnabled()) return true;
    limiter ??= createRateLimiter(options);
    return rateLimitAllows(limiter, key);
  };
}
