import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createMemoryRateLimiter, type RateLimitGate } from "@matchwire/cache";
import { getDb } from "@matchwire/db";
import { type HostRefusal, renderHostRefusal, resolveViewerContext } from "@matchwire/mcp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { listenForTests } from "./testing/listen-for-tests";
import { createApiRateLimiter, credentialRateLimitKey } from "./ratelimit";

/** What an entrance writes for a refusal: the envelope, and its sentence in English. */
const spoken = (refusal: HostRefusal) => ({ error: refusal, message: renderHostRefusal(refusal) });
const UNAUTHENTICATED = spoken({ code: "forbidden", reason: "unauthenticated" });
/** The 429 body: its wait is the one `Retry-After` names. */
const rateLimited = (res: { headers: Headers }) =>
  spoken({
    code: "unavailable",
    reason: "rate_limited",
    details: { retryAfterSeconds: Number(res.headers.get("retry-after")) },
  });

/**
 * Rate limiting at the bearer boundary: an address that has used up its
 * budget on requests without a valid credential is answered 429 + headers
 * before credential resolution, each valid credential has a budget of its
 * own, addresses and credentials are counted independently, public routes are
 * unlimited, the env tunes both budgets, and a store that cannot count fails
 * open — with credential resolution mocked at the `resolveViewerContext` seam
 * (the app.test.ts pattern). Storage seam selection is covered in
 * ratelimit-storage.test.ts.
 */

const ORGANIZATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const VALID_SECRET = "unit-secret-valid";
const OTHER_VALID_SECRET = "unit-secret-valid-other";
const UNKNOWN_SECRET = "unit-secret-never-issued";
const LIMIT = 3;

// Spread the real module — `app.ts` composes the Resend webhook receiver's
// pure verifier/classifier from `@matchwire/db` — and fake only `getDb`.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));
vi.mock("@matchwire/mcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/mcp")>();
  return {
    ...actual,
    resolveViewerContext: vi.fn(async (_db: unknown, secret: string) =>
      secret === VALID_SECRET || secret === OTHER_VALID_SECRET
        ? {
            viewer: { organizationId: ORGANIZATION, viewerToken: VIEWER },
            scopes: ["*"],
            personId: null,
            realm: "employer",
          }
        : null,
    ),
  };
});

let server: Server;
let base: string;

beforeAll(async () => {
  process.env.OPENAI_API_KEY = "";
  process.env.DATABASE_URL = "";
  // A developer shell exporting the Upstash pair must not flip the default
  // limiter onto the real Redis path (network calls in a unit suite).
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  // Small env-tuned limit (spec: MW_API_RATE_LIMIT / MW_API_RATE_WINDOW_S
  // are honored) through the DEFAULT limiter path (memory — no Upstash env).
  process.env.MW_API_RATE_LIMIT = String(LIMIT);
  process.env.MW_API_RATE_WINDOW_S = "60";
  server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  delete process.env.MW_API_RATE_LIMIT;
  delete process.env.MW_API_RATE_WINDOW_S;
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

/** POST as a given client IP (X-Forwarded-For — MW_TRUST_PROXY defaults to one proxy). */
async function post(path: string, ip: string, authorization?: string) {
  return await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": ip,
      ...(authorization === undefined ? {} : { authorization }),
    },
    body: JSON.stringify({ query: "typescript" }),
  });
}

describe("the address budget on bearer routes", () => {
  // Distinct IP per route: this budget keys on the CLIENT IP (one bucket per
  // IP across the bearer surface), so each case needs its own counter.
  it.each([
    ["/mcp", "203.0.113.10"],
    ["/mcp/org", "203.0.113.11"],
  ])(
    "%s → 429 + Retry-After + RateLimit-* + envelope once requests without a valid credential used it up",
    async (path, ip) => {
      for (let i = 0; i < LIMIT; i++) {
        const res = await post(path, ip, `Bearer ${UNKNOWN_SECRET}`);
        expect(res.status).toBe(401);
        expect(res.headers.get("ratelimit-limit")).toBe(String(LIMIT));
        expect(res.headers.get("ratelimit-remaining")).toBe(String(LIMIT - 1 - i));
        await res.arrayBuffer(); // drain
      }
      // Each of those cost a lookup; the next one does not.
      const callCount = vi.mocked(resolveViewerContext).mock.calls.length;
      expect(callCount).toBeGreaterThanOrEqual(LIMIT);
      // A valid credential from that address is stopped too: the address is
      // refused before anything is looked up for it.
      for (const authorization of [`Bearer ${UNKNOWN_SECRET}`, `Bearer ${VALID_SECRET}`]) {
        const rejected = await post(path, ip, authorization);
        expect(rejected.status).toBe(429);
        expect(rejected.headers.get("retry-after")).toMatch(/^\d+$/);
        expect(rejected.headers.get("ratelimit-limit")).toBe(String(LIMIT));
        expect(rejected.headers.get("ratelimit-remaining")).toBe("0");
        expect(rejected.headers.get("ratelimit-reset")).toMatch(/^\d+$/);
        expect(await rejected.json()).toEqual(rateLimited(rejected));
      }
      // DoS surface closed: the 429 answered BEFORE credential resolution.
      expect(vi.mocked(resolveViewerContext).mock.calls.length).toBe(callCount);
    },
  );

  it("keys different client IPs (X-Forwarded-For) independently", async () => {
    const exhausted = "203.0.113.20";
    for (let i = 0; i <= LIMIT; i++) await (await post("/mcp", exhausted)).arrayBuffer();
    expect((await post("/mcp", exhausted)).status).toBe(429);
    // A different IP still has its full budget (401 = reached auth as usual).
    expect((await post("/mcp", "203.0.113.21")).status).toBe(401);
  });

  it("keeps under-limit behavior unchanged (401 posture intact)", async () => {
    const res = await post("/mcp", "203.0.113.30");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(await res.json()).toEqual(UNAUTHENTICATED);
  });

  it("leaves /health unlimited, even from an exhausted IP", async () => {
    const ip = "203.0.113.40";
    for (let i = 0; i <= LIMIT; i++) await (await post("/mcp", ip)).arrayBuffer();
    expect((await post("/mcp", ip)).status).toBe(429);
    for (let i = 0; i < LIMIT + 2; i++) {
      for (const path of ["/health"]) {
        const res = await fetch(`${base}${path}`, { headers: { "x-forwarded-for": ip } });
        expect(res.status).toBe(200);
        await res.arrayBuffer();
      }
    }
  });
});

describe("the credential budget on bearer routes", () => {
  it.each([
    ["/mcp", "203.0.113.60"],
    ["/mcp/org", "203.0.113.61"],
  ])(
    "%s: two credentials from one address have separate budgets, and neither spends the address's",
    async (path, ip) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const gate = createMemoryRateLimiter({ requests: 2, window: "60 s" });
      const count = vi.spyOn(gate, "limit");
      const firstHost = await listenForTests(createApp({ rateLimiter: gate }));
      const secondHost = await listenForTests(createApp({ rateLimiter: gate }));
      const ask = async (authorization?: string, host = firstHost, address = ip) => {
        const res = await fetch(`${host.base}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "x-forwarded-for": address,
            ...(authorization === undefined ? {} : { authorization }),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        return { status: res.status, headers: res.headers, text: await res.text() };
      };
      try {
        const first = await ask(`Bearer ${VALID_SECRET}`);
        expect(first.status).toBe(200);
        expect(first.headers.get("ratelimit-remaining")).toBe("1");
        const last = await ask(`Bearer ${VALID_SECRET}`);
        expect(last.status).toBe(200);
        expect(last.headers.get("ratelimit-remaining")).toBe("0");

        // The second host sees the same exhausted budget even after an address change.
        vi.mocked(getDb).mockClear();
        vi.mocked(resolveViewerContext).mockClear();
        count.mockClear();
        vi.advanceTimersByTime(59_900);
        const third = await ask(`Bearer ${VALID_SECRET}`, secondHost, "192.0.2.70");
        expect(third.status).toBe(429);
        expect(resolveViewerContext).not.toHaveBeenCalled();
        expect(getDb).not.toHaveBeenCalled();
        expect(count).not.toHaveBeenCalled();
        expect(third.headers.get("www-authenticate")).toBeNull();
        expect(third.headers.get("ratelimit-reset")).toBe("1");
        expect(third.headers.get("retry-after")).toBe("1");
        expect(third.headers.get("ratelimit-limit")).toBe("2");
        expect(third.headers.get("ratelimit-remaining")).toBe("0");
        expect(JSON.parse(third.text)).toEqual(rateLimited(third));

        // The other credential, same address: its own full budget.
        const other = await ask(`Bearer ${OTHER_VALID_SECRET}`);
        expect(other.status).toBe(200);
        expect(other.headers.get("ratelimit-remaining")).toBe("1");

        // The address still has its full budget. A request without
        // a credential is the first the address is counted for.
        const anonymous = await ask();
        expect(anonymous.status).toBe(401);
        expect(anonymous.headers.get("ratelimit-remaining")).toBe("1");

        // A token revoked in the meantime is checked afresh when a slot opens.
        vi.mocked(resolveViewerContext).mockResolvedValueOnce(null);
        expect((await ask(`Bearer ${VALID_SECRET}`)).status).toBe(429);
        vi.advanceTimersByTime(100);
        const revoked = await ask(`Bearer ${VALID_SECRET}`);
        expect(revoked.status).toBe(401);
        expect(revoked.headers.get("www-authenticate")).toBe("Bearer");
        expect(JSON.parse(revoked.text)).toEqual(UNAUTHENTICATED);
        expect(count).toHaveBeenLastCalledWith(ip);
      } finally {
        vi.useRealTimers();
        await Promise.all(
          [firstHost, secondHost].map(
            ({ server }) => new Promise<void>((resolve) => server.close(() => resolve())),
          ),
        );
      }
    },
  );

  it("the key is not the secret, and not the bare SHA-256 of it", () => {
    const key = credentialRateLimitKey(VALID_SECRET);
    expect(key).toMatch(/^cred:[A-Za-z0-9_-]{32}$/);
    expect(key).not.toContain(VALID_SECRET);
    // A bare SHA-256 of the secret is what a credential store keeps of it.
    const stored = createHash("sha256").update(VALID_SECRET).digest();
    expect(key).not.toContain(stored.toString("hex").slice(0, 16));
    expect(key).not.toBe(`cred:${stored.toString("base64url").slice(0, 32)}`);
    expect(credentialRateLimitKey(OTHER_VALID_SECRET)).not.toBe(key);
  });
});

describe("rate limiter injection seam and fail-open behavior", () => {
  let seamServer: Server;
  let seamBase: string;

  afterEach(async () => {
    await new Promise<void>((resolve, reject) =>
      seamServer.close((err) => (err ? reject(err) : resolve())),
    );
  });

  async function listen(app: ReturnType<typeof createApp>) {
    seamServer = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => seamServer.once("listening", resolve));
    seamBase = `http://127.0.0.1:${(seamServer.address() as AddressInfo).port}`;
  }

  it("a throwing limiter fails OPEN — the request proceeds, never a 5xx", async () => {
    await listen(
      createApp({
        rateLimiter: {
          limit: async () => {
            throw new Error("redis unreachable");
          },
          remaining: async () => {
            throw new Error("redis unreachable");
          },
        },
      }),
    );
    const res = await fetch(`${seamBase}/mcp`, { method: "POST" });
    // Reached auth as usual (401 for the missing credential) — not 5xx.
    expect(res.status).toBe(401);
  });

  it("a store that could not answer the read is not asked again for the count", async () => {
    // One wait on a store that is not answering, not two: the request is
    // already let on, uncounted, so it carries no RateLimit-* header.
    const limit = vi.fn(async () => refusing());
    await listen(
      createApp({
        rateLimiter: {
          limit,
          remaining: async () => ({ limit: 0, remaining: 0, reset: 0, reason: "timeout" }),
        },
      }),
    );
    const res = await fetch(`${seamBase}/mcp`, { method: "POST" });
    expect(res.status).toBe(401);
    expect(res.headers.get("ratelimit-limit")).toBeNull();
    expect(limit).not.toHaveBeenCalled();
  });

  const refusing = (): Awaited<ReturnType<RateLimitGate["limit"]>> => ({
    success: false,
    limit: 1,
    remaining: 0,
    reset: Date.now() + 60_000,
    pending: Promise.resolve(),
  });

  it("the injected limiter's read is enforced at the gate, before anything is counted", async () => {
    const limit = vi.fn(async () => refusing());
    await listen(createApp({ rateLimiter: { limit, remaining: async () => refusing() } }));
    const res = await fetch(`${seamBase}/mcp`, { method: "POST" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual(rateLimited(res));
    expect(limit).not.toHaveBeenCalled();
  });

  it.each([undefined, VALID_SECRET])(
    "the count decides a race for the last slot (secret %s)",
    async (secret) => {
      // Requests that arrive together can all read the last slot as free; the
      // count is what refuses the ones that lost.
      const limit = vi.fn(async () => refusing());
      await listen(
        createApp({
          rateLimiter: {
            limit,
            remaining: async () => ({ limit: 1, remaining: 1, reset: Date.now() + 60_000 }),
          },
        }),
      );
      const res = await fetch(`${seamBase}/mcp`, {
        method: "POST",
        headers: secret ? { authorization: `Bearer ${secret}` } : {},
      });
      expect(limit).toHaveBeenCalledExactlyOnceWith(
        secret ? credentialRateLimitKey(secret) : "127.0.0.1",
      );
      expect(res.status).toBe(429);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(await res.json()).toEqual(rateLimited(res));
    },
  );
});

describe("createApiRateLimiter env parsing", () => {
  it("falls back to defaults on garbage env values", async () => {
    process.env.MW_API_RATE_LIMIT = "not-a-number";
    process.env.MW_API_RATE_WINDOW_S = "-5";
    try {
      // Constructs the memory fallback with 100/60s — first call succeeds
      // and reports the default ceiling.
      const limiter = createApiRateLimiter();
      const result = await limiter.limit("env-test");
      expect(result.limit).toBe(100);
    } finally {
      process.env.MW_API_RATE_LIMIT = String(LIMIT);
      process.env.MW_API_RATE_WINDOW_S = "60";
    }
  });
});
