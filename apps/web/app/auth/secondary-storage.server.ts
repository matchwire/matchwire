import {
  getRateLimitRedis,
  RATE_LIMIT_STORE_WAIT_MS,
  type RateLimitFailOpenRecorder,
  rateLimitStoreError,
} from "@matchwire/cache";
import type { BetterAuthOptions } from "better-auth";
import { webRateLimitFailOpen } from "../rate-limit-fail-open.server";

/**
 * The auth realms' rate-limit counting over Upstash Redis (ADR-0031).
 *
 * Redis holds ONE thing for the two better-auth realms: the built-in
 * limiter's counters, so N web instances consume one counter. Sessions and
 * one-time verification values are NOT mirrored here — the login row in
 * Postgres is the one thing a session read trusts, so deleting or rewriting
 * that row takes effect at once in every configuration. The
 * counting semantics (INCR, then a create-time-only TTL) live HERE, next to
 * the better-auth config — `@matchwire/cache` provides the client and the
 * time one step is waited on.
 *
 * Failure posture (ADR-0031 fail-open): a counter outage allows the request
 * — a limiter outage must never 5xx the auth surface, and must not hold it
 * either: the store is waited on for a bounded time. What was allowed
 * uncounted is recorded with the web app's other limits (ADR-0268).
 */

/** better-auth's rate-limit storage contract (not re-exported by the package index). */
export type AuthRateLimitStorage = NonNullable<
  NonNullable<BetterAuthOptions["rateLimit"]>["customStorage"]
>;

/**
 * The realms' Redis key namespaces — never shared with each other
 * (ADR-0098).
 */
export const CANDIDATE_AUTH_KEY_NAMESPACE = "mw:auth:candidate:";
export const STAFF_AUTH_KEY_NAMESPACE = "mw:auth:staff:";

/**
 * The Redis surface the auth tier needs — a structural subset of
 * `@upstash/redis`'s `Redis`, so tests inject an in-memory fake and the app
 * injects the cache package's client (ADR-0031). `incr` / `expire` count,
 * on the rate limits' client.
 */
export interface AuthRedisClient {
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number, option?: "NX"): Promise<0 | 1>;
}

/** Provider of the counting client, resolved lazily on first operation. */
export type AuthRedisProvider = () => AuthRedisClient;

/**
 * The env gate, evaluated against the PASSED env (not `process.env`) so the
 * realm options stay pure functions of their env argument — same predicate
 * as `isCacheEnabled()` (ADR-0031).
 */
export function isAuthCacheConfigured(env: {
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
}): boolean {
  return Boolean(env.UPSTASH_REDIS_REST_URL) && Boolean(env.UPSTASH_REDIS_REST_TOKEN);
}

type Outcome<T> = { kind: "answered"; value: T } | { kind: "failed"; error: unknown } | "timeout";

/**
 * Run one store operation and report how it ended, never rejecting. The wait
 * is the shared limiter's own number, so every limit in the web app stops
 * waiting for a silent store after the same time. Once the
 * wait is over the operation's own ending — an answer or an error — arrives
 * at nobody and is dropped.
 */
function waited<T>(operation: () => Promise<T>): Promise<Outcome<T>> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), RATE_LIMIT_STORE_WAIT_MS);
    const ended = (outcome: Outcome<T>) => {
      clearTimeout(timer);
      resolve(outcome);
    };
    // Inside a promise chain, so a provider that throws ends the same way.
    Promise.resolve()
      .then(operation)
      .then(
        (value) => ended({ kind: "answered", value }),
        (error: unknown) => ended({ kind: "failed", error }),
      );
  });
}

/**
 * Build better-auth's `rateLimit.customStorage` over Redis, prefixing EVERY
 * key with `namespace` (better-auth passes `<ip>|<path>`) so the
 * candidate/staff realms never collide on one store (ADR-0098).
 *
 * `consume` is the atomic step: INCR (the atomic primitive) then EXPIRE NX —
 * the TTL attaches only when none exists, so the counter expires one window
 * after its creation and later hits never extend it (EXPIRE NX on every call
 * also heals a counter whose creator crashed before setting the TTL). The
 * request is allowed while the count is within `rule.max`.
 *
 * A step that throws or is not answered within `RATE_LIMIT_STORE_WAIT_MS`
 * never refuses a request. Without a count the request is allowed; with a
 * count but no TTL it is judged on the count. Each request allowed past a
 * failed step is added to `failOpen`, and only a request whose both steps
 * were answered tells it the store is back. The store client's error quotes
 * the command it sent, key included, so the record is handed the kind of
 * failure and never that error.
 */
export function createAuthRateLimitStorage(
  namespace: string,
  redis: AuthRedisProvider = getRateLimitRedis,
  failOpen: RateLimitFailOpenRecorder = webRateLimitFailOpen,
): AuthRateLimitStorage {
  const allowedUncounted = (outcome: { kind: "failed"; error: unknown } | "timeout") => {
    if (outcome === "timeout") failOpen.storeTimedOut();
    else failOpen.storeFailed(rateLimitStoreError(outcome.error));
  };
  return {
    consume: async (key, rule) => {
      const namespaced = `${namespace}${key}`;
      const counted = await waited(() => redis().incr(namespaced));
      if (counted === "timeout" || counted.kind === "failed") {
        allowedUncounted(counted);
        return { allowed: true, retryAfter: null };
      }
      const windowed = await waited(() => redis().expire(namespaced, rule.window, "NX"));
      const allowed = counted.value <= rule.max;
      if (windowed !== "timeout" && windowed.kind === "answered") failOpen.storeAnswered();
      else if (allowed) allowedUncounted(windowed);
      return allowed
        ? { allowed: true, retryAfter: null }
        : { allowed: false, retryAfter: rule.window };
    },
  };
}
