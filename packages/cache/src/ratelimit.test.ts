import { afterEach, describe, expect, it, vi } from "vitest";
import { getRateLimitRedis, resetRedis } from "./redis";
import { createRateLimiter } from "./ratelimit";

const URL_KEY = "UPSTASH_REDIS_REST_URL";
const TOKEN_KEY = "UPSTASH_REDIS_REST_TOKEN";

// The Upstash clients are the one external boundary here (ADR-0264 rule 9): the stand-ins record
// what each client is built with, so the window kind, the key prefix and the credentials are read
// off the construction instead of off a defined value. The Redis stand-in retains the options that govern
// retries and cancellation so the test can check them on the limiter.
const upstash = vi.hoisted(() => ({
  redis: vi.fn(),
  ratelimit: vi.fn(),
  limit: vi.fn(),
  getRemaining: vi.fn(),
  slidingWindow: vi.fn((requests: number, window: string) => ({
    kind: "sliding",
    requests,
    window,
  })),
}));

vi.mock("@upstash/redis", () => ({
  Redis: class {
    readonly builtWith: unknown;
    constructor(config: unknown) {
      this.builtWith = config;
      upstash.redis(config);
    }
  },
}));

vi.mock("@upstash/ratelimit", () => ({
  Ratelimit: Object.assign(
    class {
      constructor(config: unknown) {
        upstash.ratelimit(config);
      }
      limit = upstash.limit;
      getRemaining = upstash.getRemaining;
    },
    { slidingWindow: upstash.slidingWindow },
  ),
}));

afterEach(() => {
  resetRedis();
  vi.clearAllMocks();
  delete process.env[URL_KEY];
  delete process.env[TOKEN_KEY];
});

describe("getRateLimitRedis", () => {
  it("throws when the REST env is unset, and is built again after a reset", () => {
    expect(() => getRateLimitRedis()).toThrow(/UPSTASH_REDIS_REST_URL/);
    process.env[URL_KEY] = "https://example.upstash.io";
    process.env[TOKEN_KEY] = "token";
    const first = getRateLimitRedis();
    expect(getRateLimitRedis()).toBe(first);
    resetRedis();
    expect(getRateLimitRedis()).not.toBe(first);
  });
});

describe("createRateLimiter", () => {
  it("builds a sliding-window limiter that waits one second, on a client of its own that retries twice and cancels each request after two", () => {
    process.env[URL_KEY] = "https://example.upstash.io";
    process.env[TOKEN_KEY] = "token";
    const madeToFireAfter = vi.spyOn(AbortSignal, "timeout");
    createRateLimiter({ requests: 10, window: "10 s" });
    createRateLimiter({ requests: 3, window: "1 m", prefix: "mw:rl:api" });
    const [[{ signal }]] = upstash.redis.mock.calls as [[{ signal: () => AbortSignal }]];
    const counting = {
      builtWith: {
        url: "https://example.upstash.io",
        token: "token",
        retry: { retries: 2 },
        signal,
      },
    };
    // The client asks for a signal once per request. One signal shared by every request would,
    // once it fired, fail every later request before it was sent.
    const first = signal();
    expect(first).toBeInstanceOf(AbortSignal);
    expect(signal()).not.toBe(first);
    expect(madeToFireAfter.mock.calls).toEqual([[2_000], [2_000]]);
    madeToFireAfter.mockRestore();
    expect(upstash.ratelimit.mock.calls).toEqual([
      [
        {
          redis: counting,
          limiter: { kind: "sliding", requests: 10, window: "10 s" },
          prefix: "mw:rl",
          analytics: false,
          timeout: 1_000,
        },
      ],
      [
        {
          redis: counting,
          limiter: { kind: "sliding", requests: 3, window: "1 m" },
          prefix: "mw:rl:api",
          analytics: false,
          timeout: 1_000,
        },
      ],
    ]);
    // One client for every limiter.
    expect(upstash.redis).toHaveBeenCalledOnce();
  });

  it("says so when the client stopped waiting for the store and let the request through", async () => {
    process.env[URL_KEY] = "https://example.upstash.io";
    process.env[TOKEN_KEY] = "token";
    const pending = Promise.resolve();
    const counted = { success: true, limit: 10, remaining: 9, reset: 1_000, pending };
    const gaveUp = { success: true, limit: 0, remaining: 0, reset: 0, pending, reason: "timeout" };
    upstash.limit.mockResolvedValueOnce(counted).mockResolvedValueOnce(gaveUp);
    const limiter = createRateLimiter({ requests: 10, window: "10 s" });
    expect(await limiter.limit("someone")).toStrictEqual(counted);
    expect(await limiter.limit("someone")).toStrictEqual(gaveUp);
  });

  it("reads what is left with the client's own read, which counts nothing", async () => {
    process.env[URL_KEY] = "https://example.upstash.io";
    process.env[TOKEN_KEY] = "token";
    upstash.getRemaining.mockResolvedValue({ remaining: 4, reset: 2_000, limit: 10, extra: 1 });
    const limiter = createRateLimiter({ requests: 10, window: "10 s" });
    expect(await limiter.remaining("someone")).toStrictEqual({
      limit: 10,
      remaining: 4,
      reset: 2_000,
    });
    expect(upstash.getRemaining.mock.calls).toEqual([["someone"]]);
    expect(upstash.limit).not.toHaveBeenCalled();
  });

  it("stops waiting for that read after the same second, and says so", async () => {
    process.env[URL_KEY] = "https://example.upstash.io";
    process.env[TOKEN_KEY] = "token";
    vi.useFakeTimers();
    try {
      // A store that never answers.
      upstash.getRemaining.mockReturnValue(new Promise(() => {}));
      const limiter = createRateLimiter({ requests: 10, window: "10 s" });
      const settled = vi.fn();
      const asked = limiter.remaining("someone").then(settled);
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await asked;
      expect(settled).toHaveBeenCalledExactlyOnceWith({
        limit: 0,
        remaining: 0,
        reset: 0,
        reason: "timeout",
      });
      // An answer in time leaves no timer behind.
      upstash.getRemaining.mockResolvedValue({ remaining: 1, reset: 5, limit: 10 });
      await limiter.remaining("someone");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
