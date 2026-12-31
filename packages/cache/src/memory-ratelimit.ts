import type { Duration } from "@upstash/ratelimit";
import type {
  RateLimitGate,
  RateLimitOptions,
  RateLimitRemaining,
  RateLimitResponse,
} from "./ratelimit";

/** `createMemoryRateLimiter`'s result: the shared seam + test/ops introspection. */
export interface MemoryRateLimiter extends RateLimitGate {
  /** Number of identifiers currently tracked (test/ops introspection). */
  readonly size: number;
}

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Parse an Upstash `Duration` ("60 s", "500ms", "1 m", …) to milliseconds. */
function durationToMs(window: Duration): number {
  const match = /^(\d+(?:\.\d+)?)\s?(ms|s|m|h|d)$/.exec(window);
  const unit = match ? UNIT_MS[match[2] as string] : undefined;
  if (!match || unit === undefined) throw new Error(`invalid rate-limit window: "${window}"`);
  const ms = Number(match[1]) * unit;
  if (!(ms > 0)) throw new Error(`invalid rate-limit window: "${window}"`);
  return ms;
}

function isIdle(newest: number | undefined, now: number, windowMs: number) {
  return newest === undefined || newest <= now - windowMs;
}

/**
 * In-process sliding-window rate limiter: the fallback for
 * `createRateLimiter` when Upstash Redis is not configured, satisfying the
 * same `RateLimiter` seam. Defense stays always-on for self-host/dev — but
 * counters are PER INSTANCE (per process): horizontally scaled deployments
 * multiply the effective rate by the instance count; configure Upstash
 * (ADR-0031) to share counters instead.
 *
 * Exact sliding log: only admitted requests consume a slot (rejected calls
 * never extend the window), so each identifier stores at most `requests`
 * timestamps. Identifiers idle for a full window are swept opportunistically
 * on later calls, bounding total entries. `remaining` reads an identifier's
 * log without admitting anything and without starting a log for an identifier
 * that has none, so reads alone never grow the map. `prefix` is accepted for
 * interface parity and ignored — there is no shared keyspace to namespace.
 */
export function createMemoryRateLimiter(options: RateLimitOptions): MemoryRateLimiter {
  const { requests } = options;
  const windowMs = durationToMs(options.window);
  /** identifier → ascending admission timestamps within the current window. */
  const buckets = new Map<string, number[]>();
  let lastSweep = Date.now();

  function sweep(now: number): void {
    for (const [identifier, stamps] of buckets) {
      const newest = stamps[stamps.length - 1];
      if (isIdle(newest, now, windowMs)) buckets.delete(identifier);
    }
  }

  return {
    get size() {
      return buckets.size;
    },
    limit(identifier: string): Promise<RateLimitResponse> {
      const now = Date.now();
      if (now - lastSweep >= windowMs) {
        sweep(now);
        lastSweep = now;
      }
      let stamps = buckets.get(identifier);
      if (stamps === undefined) {
        stamps = [];
        buckets.set(identifier, stamps);
      }
      while (stamps.length > 0 && (stamps[0] as number) <= now - windowMs) stamps.shift();
      const success = stamps.length < requests;
      if (success) stamps.push(now);
      const oldest = stamps[0];
      return Promise.resolve({
        success,
        limit: requests,
        remaining: Math.max(0, requests - stamps.length),
        reset: oldest === undefined ? now + windowMs : oldest + windowMs,
        pending: Promise.resolve(),
      });
    },
    remaining(identifier: string): Promise<RateLimitRemaining> {
      const now = Date.now();
      const live = (buckets.get(identifier) ?? []).filter((stamp) => stamp > now - windowMs);
      const oldest = live[0];
      return Promise.resolve({
        limit: requests,
        remaining: Math.max(0, requests - live.length),
        reset: oldest === undefined ? now + windowMs : oldest + windowMs,
      });
    },
  };
}
