import type { Server } from "node:http";
import { createMemoryRateLimiter, type RateLimitGate } from "@matchwire/cache";
import { resolveViewerContext } from "@matchwire/mcp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { MCP_JSON_BODY_LIMIT_BYTES } from "./body-limits";
import { credentialRateLimitKey } from "./ratelimit";
import { listenForTests } from "./testing/listen-for-tests";

/**
 * The order the two MCP entrances take a request in, on the real app over a
 * real listener: the guard reads both budgets, resolves the credential,
 * then counts the request before the parser sees a body. Only an admitted
 * request reaches the parser.
 *
 * Credential resolution is a fake at the `resolveViewerContext` seam; the
 * limiter is the real in-process one, wrapped so each read and each count is
 * seen with its key.
 */

const VALID_SECRET = "unit-secret-valid";
const UNKNOWN_SECRET = "unit-secret-never-issued";
const ADDRESS = "203.0.113.50";
const ENTRANCES = ["/mcp", "/mcp/org"] as const;
const RATE_LIMIT_HEADERS = ["ratelimit-limit", "ratelimit-remaining", "ratelimit-reset"] as const;

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));
vi.mock("@matchwire/mcp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/mcp")>()),
  resolveViewerContext: vi.fn(async (_db: unknown, secret: string) =>
    secret === VALID_SECRET
      ? {
          viewer: {
            organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          },
          scopes: ["*"],
          personId: null,
          realm: "employer",
        }
      : null,
  ),
}));

/** What the guard asked of the limiter, in order: `read <key>` or `count <key>`. */
const asked: string[] = [];
const inner = createMemoryRateLimiter({ requests: 1_000, window: "60 s" });
const limiter: RateLimitGate = {
  limit: (key) => {
    asked.push(`count ${key}`);
    return inner.limit(key);
  },
  remaining: (key) => {
    asked.push(`read ${key}`);
    return inner.remaining(key);
  },
};
let server: Server;
let base: string;

beforeAll(async () => {
  process.env.OPENAI_API_KEY = "";
  process.env.DATABASE_URL = "";
  ({ server, base } = await listenForTests(createApp({ rateLimiter: limiter })));
});

beforeEach(() => {
  asked.length = 0;
  vi.mocked(resolveViewerContext).mockClear();
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

async function post(path: string, body: string, secret?: string) {
  return await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-forwarded-for": ADDRESS,
      ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
    },
    body,
  });
}

/** Valid JSON of exactly `target` bytes. */
const bodyOfExactly = (target: number) =>
  JSON.stringify({ p: "x".repeat(target - Buffer.byteLength(JSON.stringify({ p: "" }))) });

const MALFORMED = "{broken";
const OVERSIZE = bodyOfExactly(400 * 1024);
const WELL_FORMED = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

describe.each(ENTRANCES)("the MCP entrance %s", (path) => {
  describe.each([
    ["no credential", undefined, 0],
    ["a credential that does not resolve", UNKNOWN_SECRET, 1],
  ] as const)("with %s", (_label, secret, lookups) => {
    it.each([
      ["a malformed body", MALFORMED],
      ["a 400 KiB body", OVERSIZE],
      ["a well-formed body", WELL_FORMED],
    ])(
      "%s is answered 401 with the count's headers, counted once under the address",
      async (_body, body) => {
        expect(Buffer.byteLength(OVERSIZE)).toBeGreaterThan(MCP_JSON_BODY_LIMIT_BYTES);
        const res = await post(path, body, secret);
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
        expect(res.headers.get("ratelimit-limit")).toBe("1000");
        for (const name of RATE_LIMIT_HEADERS) expect(res.headers.get(name)).toMatch(/^\d+$/);
        expect(asked).toEqual([
          `read ${ADDRESS}`,
          ...(secret ? [`read ${credentialRateLimitKey(secret)}`] : []),
          `count ${ADDRESS}`,
        ]);
        expect(resolveViewerContext).toHaveBeenCalledTimes(lookups);
      },
    );
  });

  it("judges the origin and preflight before reading a spent credential", async () => {
    const origin = "https://client.example";
    vi.stubEnv("MW_MCP_ALLOWED_ORIGINS", origin);
    const key = credentialRateLimitKey(VALID_SECRET);
    const remaining = vi.fn(async (id: string) => ({
      limit: id === key ? 7 : 10,
      remaining: id === key ? 0 : 2,
      reset: Date.now() - 1,
    }));
    const limit = vi.fn(limiter.limit);
    const own = await listenForTests(createApp({ rateLimiter: { remaining, limit } }));
    const request = (from: string, method = "POST") =>
      fetch(own.base + path, {
        method,
        headers: {
          "x-forwarded-for": ADDRESS,
          origin: from,
          authorization: `Bearer ${VALID_SECRET}`,
          "access-control-request-method": "POST",
          "content-type": "application/json",
        },
        body: MALFORMED,
      });
    try {
      expect((await request("null")).status).toBe(403);
      expect((await request(origin, "OPTIONS")).status).toBe(204);
      const refused = await request(origin);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("access-control-allow-origin")).toBe(origin);
      expect(refused.headers.get("ratelimit-limit")).toBe("7");
      expect(refused.headers.get("ratelimit-reset")).toBe("0");
      expect(refused.headers.get("retry-after")).toBe("1");
      expect(await refused.json()).toMatchObject({ error: { details: { retryAfterSeconds: 1 } } });
      expect(remaining.mock.calls).toEqual([[ADDRESS], [ADDRESS], [ADDRESS], [key]]);
      expect(limit.mock.calls).toEqual([[ADDRESS], [ADDRESS]]);
      expect(resolveViewerContext).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve) => own.server.close(() => resolve()));
    }
  });

  describe("with a valid credential", () => {
    const key = credentialRateLimitKey(VALID_SECRET);
    const counted = [`read ${ADDRESS}`, `read ${key}`, `count ${key}`];

    it.each([
      ["malformed JSON", MALFORMED, 400, "malformed_json"],
      ["a 400 KiB body", OVERSIZE, 413, "payload_too_large"],
    ])(
      "%s is refused by the parser after the request was counted under the credential",
      async (_label, body, status, reason) => {
        const res = await post(path, body, VALID_SECRET);
        expect(res.status).toBe(status);
        expect(await res.json()).toMatchObject({ error: { code: "refused", reason } });
        expect(res.headers.get("ratelimit-limit")).toBe("1000");
        for (const name of RATE_LIMIT_HEADERS) expect(res.headers.get(name)).toMatch(/^\d+$/);
        expect(asked).toEqual(counted);
      },
    );

    it("a 380 KiB register_material call still reaches the MCP server", async () => {
      const call = JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "register_material",
          arguments: {
            personId: "11111111-1111-4111-8111-111111111111",
            pastedText: "x".repeat(380 * 1024 - 200),
          },
        },
      });
      expect(Buffer.byteLength(call)).toBeGreaterThan(379 * 1024);
      expect(Buffer.byteLength(call)).toBeLessThanOrEqual(MCP_JSON_BODY_LIMIT_BYTES);
      const res = await post(path, call, VALID_SECRET);
      // The transport answered the call: a JSON-RPC message for id 7, whatever
      // the tool made of its arguments.
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('"id":7');
      expect(asked).toEqual(counted);
    });

    it("a method the entrance does not take is refused 405 after the count, before the body", async () => {
      const res = await fetch(`${base}${path}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": ADDRESS,
          authorization: `Bearer ${VALID_SECRET}`,
        },
        body: MALFORMED,
      });
      // The malformed body would have been the parser's 400 had it been read.
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      expect(res.headers.get("ratelimit-limit")).toBe("1000");
      expect(asked).toEqual(counted);
    });
  });
});

/**
 * `MW_TRUST_PROXY` is read as the app is made. What each value means is the
 * table of `packages/cache/src/client-address.test.ts`; here, that the guard
 * reads and counts under the address found, and that a valid credential is
 * counted under its own key whatever that address is.
 */
describe("the address a request is counted under", () => {
  const WRITTEN = "203.0.113.66";
  const EDGE = "192.0.2.200";
  const CHAIN = { "x-real-ip": ADDRESS, "x-forwarded-for": `${WRITTEN}, ${ADDRESS}, ${EDGE}` };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["x-real-ip", { MW_TRUST_PROXY: "x-real-ip" }, CHAIN, ADDRESS],
    ["two proxies", { MW_TRUST_PROXY: "2" }, CHAIN, ADDRESS],
    ["unset on Railway", { RAILWAY_ENVIRONMENT_NAME: "production" }, CHAIN, ADDRESS],
    ["unset elsewhere: one proxy", {}, { "x-forwarded-for": `${WRITTEN}, ${ADDRESS}` }, ADDRESS],
    ["no proxy", { MW_TRUST_PROXY: "0" }, CHAIN, "127.0.0.1"],
    ["no address", { MW_TRUST_PROXY: "x-real-ip" }, { "x-forwarded-for": WRITTEN }, "unknown"],
  ])("%s", async (_label, env: Record<string, string>, headers: Record<string, string>, key) => {
    for (const name of ["MW_TRUST_PROXY", "RAILWAY_ENVIRONMENT_NAME"]) {
      vi.stubEnv(name, env[name] ?? "");
    }
    const own = await listenForTests(createApp({ rateLimiter: limiter }));
    const ask = async (path: string, secret?: string) => {
      asked.length = 0;
      const res = await fetch(`${own.base}${path}`, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
        },
        body: WELL_FORMED,
      });
      await res.arrayBuffer();
      return { status: res.status, asked: [...asked] };
    };
    try {
      for (const path of ENTRANCES) {
        const counted = { status: 401, asked: [`read ${key}`, `count ${key}`] };
        expect(await ask(path)).toEqual(counted);
        expect(await ask(path, UNKNOWN_SECRET)).toEqual({
          status: 401,
          asked: [`read ${key}`, `read ${credentialRateLimitKey(UNKNOWN_SECRET)}`, `count ${key}`],
        });
        expect(await ask(path, VALID_SECRET)).toEqual({
          status: 200,
          asked: [
            `read ${key}`,
            `read ${credentialRateLimitKey(VALID_SECRET)}`,
            `count ${credentialRateLimitKey(VALID_SECRET)}`,
          ],
        });
      }
    } finally {
      await new Promise<void>((resolve) => own.server.close(() => resolve()));
    }
  });

  it("a setting nobody can read stops the app from being made", () => {
    vi.stubEnv("MW_TRUST_PROXY", "yes");
    expect(() => createApp({ rateLimiter: limiter })).toThrow("MW_TRUST_PROXY");
  });
});

describe("the key a credential is counted under", () => {
  it("is cred: and 32 base64url characters, the same for the same secret and different for another", () => {
    const key = credentialRateLimitKey(VALID_SECRET);
    expect(key).toMatch(/^cred:[A-Za-z0-9_-]{32}$/);
    expect(credentialRateLimitKey(VALID_SECRET)).toBe(key);
    expect(credentialRateLimitKey(UNKNOWN_SECRET)).not.toBe(key);
  });
});
