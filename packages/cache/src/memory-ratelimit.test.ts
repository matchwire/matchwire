import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRateLimiter } from "./memory-ratelimit";

/**
 * The in-process fallback behind the shared `RateLimiter` seam verifies
 * sliding-window admission, window recovery, and bounded entry growth, all
 * on fake timers (`Date.now` mocked).
 */

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-19T00:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createMemoryRateLimiter", () => {
  it("admits up to `requests` per window, then rejects with the limiter shape", async () => {
    const limiter = createMemoryRateLimiter({ requests: 3, window: "10 s" });
    for (let i = 0; i < 3; i++) {
      const result = await limiter.limit("203.0.113.1");
      expect(result.success).toBe(true);
      expect(result.limit).toBe(3);
      expect(result.remaining).toBe(3 - (i + 1));
    }
    const rejected = await limiter.limit("203.0.113.1");
    expect(rejected.success).toBe(false);
    expect(rejected.remaining).toBe(0);
    // reset = when the OLDEST admitted slot frees (first hit + window).
    expect(rejected.reset).toBe(Date.now() + 10_000);
  });

  it("rejected calls consume no slot (each identifier stores ≤ `requests` stamps)", async () => {
    const limiter = createMemoryRateLimiter({ requests: 1, window: "10 s" });
    await limiter.limit("ip");
    const firstReset = (await limiter.limit("ip")).reset;
    vi.advanceTimersByTime(5_000);
    // Hammering while blocked must not push the recovery point out.
    expect((await limiter.limit("ip")).reset).toBe(firstReset);
  });

  it("recovers when the window slides past the oldest admission (fake timers)", async () => {
    const limiter = createMemoryRateLimiter({ requests: 2, window: "10 s" });
    await limiter.limit("ip");
    vi.advanceTimersByTime(6_000);
    await limiter.limit("ip");
    expect((await limiter.limit("ip")).success).toBe(false);
    // 4s later the FIRST admission (t=0) ages out — one slot frees.
    vi.advanceTimersByTime(4_000);
    expect((await limiter.limit("ip")).success).toBe(true);
    expect((await limiter.limit("ip")).success).toBe(false);
  });

  it("keys identifiers independently", async () => {
    const limiter = createMemoryRateLimiter({ requests: 1, window: "10 s" });
    expect((await limiter.limit("a")).success).toBe(true);
    expect((await limiter.limit("a")).success).toBe(false);
    expect((await limiter.limit("b")).success).toBe(true);
  });

  it("sweeps identifiers idle for a full window — entries never grow unbounded", async () => {
    const limiter = createMemoryRateLimiter({ requests: 5, window: "10 s" });
    for (let i = 0; i < 50; i++) await limiter.limit(`ip-${i}`);
    expect(limiter.size).toBe(50);
    vi.advanceTimersByTime(10_001);
    await limiter.limit("fresh"); // any later call triggers the sweep
    expect(limiter.size).toBe(1);
  });

  it("reads what is left without counting, however often it is asked", async () => {
    const limiter = createMemoryRateLimiter({ requests: 2, window: "10 s" });
    // An identifier never counted has its whole budget, and reading it starts no log.
    expect(await limiter.remaining("ip")).toEqual({
      limit: 2,
      remaining: 2,
      reset: Date.now() + 10_000,
    });
    expect(limiter.size).toBe(0);

    await limiter.limit("ip");
    const first = Date.now();
    vi.advanceTimersByTime(1_000);
    for (let asked = 0; asked < 5; asked++) {
      expect(await limiter.remaining("ip")).toEqual({
        limit: 2,
        remaining: 1,
        reset: first + 10_000,
      });
    }
    // The five reads took nothing: the one slot left is still there to count.
    expect((await limiter.limit("ip")).success).toBe(true);
    expect((await limiter.remaining("ip")).remaining).toBe(0);
    expect((await limiter.limit("ip")).success).toBe(false);
  });

  it("reads a slot as free again once the window has slid past it", async () => {
    const limiter = createMemoryRateLimiter({ requests: 1, window: "10 s" });
    await limiter.limit("ip");
    expect((await limiter.remaining("ip")).remaining).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect((await limiter.remaining("ip")).remaining).toBe(1);
    expect((await limiter.remaining("other")).remaining).toBe(1);
  });

  it("rejects a malformed window at construction", () => {
    expect(() => createMemoryRateLimiter({ requests: 1, window: "soon" as never })).toThrow(
      /invalid rate-limit window/,
    );
  });
});
