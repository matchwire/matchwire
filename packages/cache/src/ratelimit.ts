import { Ratelimit, type Duration } from "@upstash/ratelimit";
import { getRateLimitRedis, RATE_LIMIT_STORE_WAIT_MS } from "./redis";

export interface RateLimitOptions {
  /** Allowed requests per window. */
  requests: number;
  /** Window duration, e.g. "10 s", "1 m", "1 h". */
  window: Duration;
  /** Key prefix for namespacing. */
  prefix?: string;
}

/**
 * The subset of `Ratelimit`'s check result callers rely on, shared by the
 * Upstash limiter and the in-process fallback.
 */
export interface RateLimitResponse {
  /** False when the identifier is over its limit for the current window. */
  success: boolean;
  /** The configured request ceiling per window. */
  limit: number;
  /** Requests left in the current window (0 when rejected). */
  remaining: number;
  /** Unix epoch milliseconds when the window frees the next slot. */
  reset: number;
  /** Background work a caller may await (Upstash multi-region sync). */
  pending: Promise<unknown>;
  /**
   * Set when the limiter stopped waiting for its store and let the request
   * through uncounted: `success` is true and the three numbers say nothing.
   * The in-process limiter never sets it.
   */
  reason?: "timeout";
}

/**
 * The storage-agnostic limiter seam: `createRateLimiter` (Upstash,
 * shared across instances) and `createMemoryRateLimiter` (in-process
 * fallback) both satisfy it, so consumers pick storage by environment
 * without branching at every call site.
 */
export interface RateLimiter {
  limit(identifier: string): Promise<RateLimitResponse>;
}

/** What is left of one identifier's budget, read without counting a request. */
export interface RateLimitRemaining {
  /** The configured request ceiling per window. */
  limit: number;
  /** Requests left in the current window; 0 when the next one would be rejected. */
  remaining: number;
  /** Unix epoch milliseconds when the window frees the next slot. */
  reset: number;
  /**
   * Set when the limiter stopped waiting for its store: the three numbers
   * say nothing. The in-process limiter never sets it.
   */
  reason?: "timeout";
}

/**
 * A limiter that can also be asked how much of a budget is left. The read
 * counts nothing, so a caller can refuse an identifier whose budget is used up
 * before it does the work a count would have come after. A separate seam from
 * {@link RateLimiter}: a caller that only counts keeps handing in, and faking,
 * the one method. Both `createRateLimiter` and `createMemoryRateLimiter`
 * satisfy it.
 */
export interface RateLimitGate extends RateLimiter {
  /**
   * A store that cannot answer makes it throw or time out exactly as
   * {@link RateLimiter.limit} does.
   */
  remaining(identifier: string): Promise<RateLimitRemaining>;
}

/**
 * What a limiter built by `createRateLimiter` throws when its store cannot
 * count. The message says the kind of failure and nothing else:
 * `rate limit store failed: <the thrown error's name>`, then ` (<code>)` when
 * the thrown error or one of its causes carries a system error code. A name or
 * a code that is not shaped like one is not copied.
 *
 * The store client's own message quotes the command it sent, and the command
 * holds the counted key — the identifier the caller passed, a client IP at
 * most call sites. So nothing of the thrown error travels on: not its
 * message, and not the error itself as `cause`, where a log or an error
 * tracker would write it out again.
 */
export class RateLimitStoreError extends Error {
  override name = "RateLimitStoreError";
}

/** How many `cause` links are read for a code before the search stops. */
const MAX_CAUSE_DEPTH = 8;

/** A system error code as Node and its HTTP client spell one: `ECONNREFUSED`, `UND_ERR_SOCKET`. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/;

function errorCodeOf(thrown: unknown): string | undefined {
  let link = thrown;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && link instanceof Error; depth++) {
    const { code } = link as Error & { code?: unknown };
    if (typeof code === "string" && ERROR_CODE.test(code)) return code;
    link = link.cause;
  }
  return undefined;
}

/** An error's name as a class spells one: `TypeError`, `UpstashError`. */
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/** The error a limiter throws in place of whatever its store client threw. */
export function rateLimitStoreError(thrown: unknown): RateLimitStoreError {
  // A name that is not shaped like one is somebody's sentence, and is not copied.
  const kind =
    thrown instanceof Error
      ? ERROR_NAME.test(thrown.name)
        ? thrown.name
        : "Error"
      : typeof thrown;
  const code = errorCodeOf(thrown);
  return new RateLimitStoreError(
    `rate limit store failed: ${kind}${code === undefined ? "" : ` (${code})`}`,
  );
}

/**
 * Sliding-window rate limiter backed by Upstash Redis. Call `.limit(identifier)`
 * on the result to check/consume a request. A store that cannot count makes
 * `limit` throw a `RateLimitStoreError`; a store that does not answer within
 * {@link RATE_LIMIT_STORE_WAIT_MS} makes it resolve with `success: true` and
 * `reason: "timeout"`. `.remaining(identifier)` reads the same budget without
 * consuming a request, and fails and stops waiting the same two ways.
 */
export function createRateLimiter(options: RateLimitOptions): RateLimitGate {
  const upstash = new Ratelimit({
    redis: getRateLimitRedis(),
    limiter: Ratelimit.slidingWindow(options.requests, options.window),
    // Changing the prefix resets existing counters at the next deployment.
    prefix: options.prefix ?? "mw:rl",
    analytics: false,
    timeout: RATE_LIMIT_STORE_WAIT_MS,
  });
  return {
    async limit(identifier) {
      let answer: Awaited<ReturnType<Ratelimit["limit"]>>;
      try {
        answer = await upstash.limit(identifier);
      } catch (thrown) {
        throw rateLimitStoreError(thrown);
      }
      const { success, limit, remaining, reset, pending } = answer;
      return {
        success,
        limit,
        remaining,
        reset,
        pending,
        ...(answer.reason === "timeout" ? { reason: "timeout" as const } : {}),
      };
    },
    async remaining(identifier) {
      // The client applies its `timeout` to `limit` alone, so the same wait is
      // kept here by hand. The timer is cleared either way and never holds the
      // process open.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gaveUp = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), RATE_LIMIT_STORE_WAIT_MS);
        timer.unref?.();
      });
      const read = upstash.getRemaining(identifier);
      // A read that fails after the wait ended has nobody left to tell.
      read.catch(() => {});
      let answer: Awaited<typeof read> | "timeout";
      try {
        answer = await Promise.race([read, gaveUp]);
      } catch (thrown) {
        throw rateLimitStoreError(thrown);
      } finally {
        clearTimeout(timer);
      }
      if (answer === "timeout") return { limit: 0, remaining: 0, reset: 0, reason: "timeout" };
      const { limit, remaining, reset } = answer;
      return { limit, remaining, reset };
    },
  };
}
