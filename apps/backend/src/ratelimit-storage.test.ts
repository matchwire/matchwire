import { createMemoryRateLimiter, createRateLimiter, isCacheEnabled } from "@matchwire/cache";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiRateLimiter } from "./ratelimit";

/**
 * Storage seam selection uses Upstash when `isCacheEnabled` and
 * the shared `createRateLimiter` under the API prefix; otherwise the
 * in-process `createMemoryRateLimiter`. Mocked at the `@matchwire/cache`
 * boundary so no Redis client is ever constructed.
 */

vi.mock("@matchwire/cache", () => ({
  isCacheEnabled: vi.fn(() => false),
  createRateLimiter: vi.fn(() => ({ limit: vi.fn() })),
  createMemoryRateLimiter: vi.fn(() => ({ limit: vi.fn(), size: 0 })),
}));

beforeEach(() => {
  // A developer shell pre-setting the tuning env must not skew the
  // default-value assertions below.
  delete process.env.MW_API_RATE_LIMIT;
  delete process.env.MW_API_RATE_WINDOW_S;
});

afterEach(() => {
  vi.clearAllMocks();
  delete process.env.MW_API_RATE_LIMIT;
  delete process.env.MW_API_RATE_WINDOW_S;
});

describe("createApiRateLimiter storage selection", () => {
  it("picks the shared Upstash limiter (prefix mw:rl:api) when the cache env is set", () => {
    vi.mocked(isCacheEnabled).mockReturnValue(true);
    createApiRateLimiter();
    expect(createRateLimiter).toHaveBeenCalledWith({
      requests: 100,
      window: "60 s",
      prefix: "mw:rl:api",
    });
    expect(createMemoryRateLimiter).not.toHaveBeenCalled();
  });

  it("falls back to the in-process limiter when Upstash is not configured", () => {
    vi.mocked(isCacheEnabled).mockReturnValue(false);
    createApiRateLimiter();
    expect(createMemoryRateLimiter).toHaveBeenCalledWith({ requests: 100, window: "60 s" });
    expect(createRateLimiter).not.toHaveBeenCalled();
  });

  it("honors MW_API_RATE_LIMIT / MW_API_RATE_WINDOW_S", () => {
    vi.mocked(isCacheEnabled).mockReturnValue(true);
    process.env.MW_API_RATE_LIMIT = "7";
    process.env.MW_API_RATE_WINDOW_S = "30";
    createApiRateLimiter();
    expect(createRateLimiter).toHaveBeenCalledWith({
      requests: 7,
      window: "30 s",
      prefix: "mw:rl:api",
    });
  });
});
