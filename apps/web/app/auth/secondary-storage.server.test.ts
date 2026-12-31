import { createRateLimitFailOpenRecorder, type RateLimitFailOpenRecorder } from "@matchwire/cache";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorLogLines } from "../error-log.server";
import {
  type AuthRedisClient,
  createAuthRateLimitStorage,
  isAuthCacheConfigured,
} from "./secondary-storage.server";

// Tests can supply a counter even when the caller uses the default client.
const doors = vi.hoisted(() => ({ counting: undefined as unknown }));
vi.mock("@matchwire/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/cache")>()),
  getRateLimitRedis: () => doors.counting,
}));

interface FakeEntry {
  count: number;
  expiresAt?: number;
}

type CountingClient = AuthRedisClient;

/** In-memory Redis fake honoring TTLs against the (fake) clock. */
function createFakeRedis(store = new Map<string, FakeEntry>()) {
  const live = (key: string): FakeEntry | undefined => {
    const entry = store.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };
  const client: CountingClient = {
    incr: async (key) => {
      const entry = live(key);
      const count = (entry?.count ?? 0) + 1;
      store.set(key, { ...(entry ?? {}), count });
      return count;
    },
    expire: async (key, seconds, option) => {
      const entry = live(key);
      if (entry === undefined) return 0;
      if (option === "NX" && entry.expiresAt !== undefined) return 0;
      entry.expiresAt = Date.now() + seconds * 1_000;
      return 1;
    },
  };
  return { client, store };
}

/** A backing client where every operation fails (Redis outage). */
const brokenRedis: CountingClient = {
  incr: async () => {
    throw new Error("redis down");
  },
  expire: async () => {
    throw new Error("redis down");
  },
};

/** A recorder that only notes what it was told. */
function notedRecorder() {
  const told: string[] = [];
  const recorder: RateLimitFailOpenRecorder = {
    storeFailed: () => told.push("error"),
    storeTimedOut: () => told.push("timeout"),
    storeAnswered: () => told.push("answered"),
  };
  return { recorder, told };
}

const SIGN_IN = "1.2.3.4|/sign-in/email";
const RULE = { window: 10, max: 3 };
const ALLOWED = { allowed: true, retryAfter: null };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("isAuthCacheConfigured", () => {
  it("requires BOTH halves of the Upstash env pair", () => {
    expect(isAuthCacheConfigured({})).toBe(false);
    expect(isAuthCacheConfigured({ UPSTASH_REDIS_REST_URL: "https://r.example" })).toBe(false);
    expect(isAuthCacheConfigured({ UPSTASH_REDIS_REST_TOKEN: "t" })).toBe(false);
    expect(
      isAuthCacheConfigured({
        UPSTASH_REDIS_REST_URL: "https://r.example",
        UPSTASH_REDIS_REST_TOKEN: "t",
      }),
    ).toBe(true);
  });
});

describe("createAuthRateLimitStorage", () => {
  it("the first hit counts 1 under the namespace and attaches the window; later hits count up without extending it", async () => {
    const { client, store } = createFakeRedis();
    const storage = createAuthRateLimitStorage("mw:auth:candidate:", () => client);

    expect(await storage.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    expect([...store.keys()]).toEqual([`mw:auth:candidate:${SIGN_IN}`]);
    const entry = store.get(`mw:auth:candidate:${SIGN_IN}`);
    expect(entry?.count).toBe(1);
    const expiresAt = entry?.expiresAt;
    expect(expiresAt).toBe(Date.now() + 10_000);

    vi.advanceTimersByTime(5_000);
    expect(await storage.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    expect(await storage.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    expect(store.get(`mw:auth:candidate:${SIGN_IN}`)?.count).toBe(3);
    // TTL still anchored to creation time — NOT extended by the later hits.
    expect(store.get(`mw:auth:candidate:${SIGN_IN}`)?.expiresAt).toBe(expiresAt);
  });

  it("counts on the rate limits' client when no client is handed in", async () => {
    const { client, store } = createFakeRedis();
    doors.counting = client;
    const storage = createAuthRateLimitStorage("mw:auth:candidate:");

    expect(await storage.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    expect(store.get(`mw:auth:candidate:${SIGN_IN}`)?.count).toBe(1);
  });

  it("refuses past the limit for the rest of the window, and the counter starts over once the window has passed", async () => {
    const { client, store } = createFakeRedis();
    const storage = createAuthRateLimitStorage("mw:auth:candidate:", () => client);

    for (let hit = 0; hit < RULE.max; hit += 1) {
      expect(await storage.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    }
    expect(await storage.consume(SIGN_IN, RULE)).toEqual({ allowed: false, retryAfter: 10 });

    // The window runs from CREATION → the counter is back at 1.
    vi.advanceTimersByTime(10_000);
    expect(await storage.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    expect(store.get(`mw:auth:candidate:${SIGN_IN}`)?.count).toBe(1);
  });

  it("candidate/staff counters never collide on one backing store (ADR-0098)", async () => {
    const { client, store } = createFakeRedis();
    const candidate = createAuthRateLimitStorage("mw:auth:candidate:", () => client);
    const staff = createAuthRateLimitStorage("mw:auth:staff:", () => client);

    for (let hit = 0; hit < RULE.max + 1; hit += 1) await candidate.consume(SIGN_IN, RULE);
    expect(await staff.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    expect(store.get(`mw:auth:staff:${SIGN_IN}`)?.count).toBe(1);
  });

  it("two instances over one backing store consume one counter (multi-instance equivalence)", async () => {
    const { store } = createFakeRedis();
    // Two clients over the SAME map = two web instances on one Redis.
    const a = createAuthRateLimitStorage("mw:auth:candidate:", () => createFakeRedis(store).client);
    const b = createAuthRateLimitStorage("mw:auth:candidate:", () => createFakeRedis(store).client);

    expect(await a.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    expect(await b.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    expect(await a.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    expect(await b.consume(SIGN_IN, RULE)).toEqual({ allowed: false, retryAfter: 10 });
  });

  it("allows the request while Redis is down (fail-open)", async () => {
    const { recorder, told } = notedRecorder();
    const storage = createAuthRateLimitStorage("mw:auth:candidate:", () => brokenRedis, recorder);

    for (let hit = 0; hit < RULE.max + 1; hit += 1) {
      await expect(storage.consume(SIGN_IN, RULE)).resolves.toEqual(ALLOWED);
    }
    expect(told).toEqual(["error", "error", "error", "error"]);
  });

  it("adds to the web process's own record when no recorder is handed in", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const storage = createAuthRateLimitStorage("mw:auth:candidate:", () => brokenRedis);

    expect(await storage.consume(SIGN_IN, RULE)).toEqual(ALLOWED);
    expect(String(stderr.mock.calls[0]?.[0]).split("\n")[0]).toBe(
      "rate limit fail-open: error passed=1",
    );
  });

  it("records the kind of failure once, never the store client's sentence with the counted key in it", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const captured: unknown[][] = [];
    const key = "203.0.113.77|/sign-in/email";
    const quoting: CountingClient = {
      incr: async (namespaced) => {
        throw new Error(`ERR internal, command was: [["incr","${namespaced}"]]`);
      },
      expire: async () => 1,
    };
    const storage = createAuthRateLimitStorage(
      "mw:auth:candidate:",
      () => quoting,
      createRateLimitFailOpenRecorder(errorLogLines, (...args) => captured.push(args)),
    );

    for (let hit = 0; hit < 3; hit += 1) {
      expect(await storage.consume(key, RULE)).toEqual(ALLOWED);
    }
    expect(warn).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledOnce();
    expect(String(stderr.mock.calls[0]?.[0]).split("\n")[0]).toBe(
      "rate limit fail-open: error passed=1",
    );
    expect(captured).toHaveLength(1);
    const error = captured[0]?.[0] as Error;
    const written = [stderr.mock.calls.flat().join("\n"), error.message, error.stack].join("\n");
    for (const mark of ["203.0.113.77", "/sign-in/email", "mw:auth"]) {
      expect(written).not.toContain(mark);
    }
  });

  it("stops waiting for a count after one second and allows the request; the late ending is dropped", async () => {
    const { recorder, told } = notedRecorder();
    let endLate: (reason: Error) => void = () => {};
    const silent: CountingClient = {
      incr: () =>
        new Promise((_resolve, reject) => {
          endLate = reject;
        }),
      expire: async () => 1,
    };
    const storage = createAuthRateLimitStorage("mw:auth:candidate:", () => silent, recorder);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      let answer: unknown;
      void storage.consume(SIGN_IN, RULE).then((value) => {
        answer = value;
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toEqual(ALLOWED);
      expect(told).toEqual(["timeout"]);

      endLate(new Error("redis down"));
      vi.useRealTimers();
      // Past the microtasks and one turn of the loop, where an unheld rejection is reported.
      await new Promise((resolve) => setImmediate(resolve));
      expect(rejections).toEqual([]);
      expect(told).toEqual(["timeout"]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it.each([
    [
      "throws",
      "error",
      async () => {
        throw new Error("redis down");
      },
    ],
    ["is not answered in one second", "timeout", () => new Promise<0 | 1>(() => {})],
  ])(
    "a TTL attach that %s is judged on the real count, and only a request it allowed is recorded",
    async (_label, cause, expire) => {
      const { recorder, told } = notedRecorder();
      const { client } = createFakeRedis();
      let ttl: CountingClient["expire"] = expire;
      const flaky: CountingClient = { ...client, expire: (...args) => ttl(...args) };
      const storage = createAuthRateLimitStorage("mw:auth:candidate:", () => flaky, recorder);
      const consume = async () => {
        const answer = storage.consume(SIGN_IN, RULE);
        await vi.advanceTimersByTimeAsync(1_000);
        return answer;
      };

      for (let hit = 0; hit < RULE.max; hit += 1) {
        expect(await consume()).toEqual(ALLOWED);
      }
      expect(told).toEqual([cause, cause, cause]);
      // Over the limit: refused on the count, and a refusal is not a request let through.
      expect(await consume()).toEqual({ allowed: false, retryAfter: 10 });
      expect(told).toHaveLength(RULE.max);

      // Both steps answered: only now is the store back.
      ttl = client.expire;
      expect(await consume()).toEqual({ allowed: false, retryAfter: 10 });
      expect(told).toEqual([cause, cause, cause, "answered"]);
    },
  );
});
