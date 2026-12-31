import type { Server } from "node:http";
import { createMemoryRateLimiter, type RateLimitGate } from "@matchwire/cache";
import { resolveViewerContext } from "@matchwire/mcp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { allowedMcpOrigins } from "./mcp-origin";
import { credentialRateLimitKey } from "./ratelimit";
import { listenForTests } from "./testing/listen-for-tests";

/**
 * Which browser origins the two MCP entrances answer, on the real app over a
 * real listener. A request with no `Origin` is not a page's and passes; a
 * present `Origin` passes only when it is one of the deployment's own, read
 * from the environment per request; anything else is refused before the
 * credential is looked up. A preflight is answered by the same rule.
 *
 * Credential resolution is a fake at the `resolveViewerContext` seam, and the
 * limiter is the real in-process one, wrapped so each count is seen with its
 * key.
 */

const VALID_SECRET = "unit-secret-valid";
const ADDRESS = "203.0.113.90";
const WEB = "https://app.example";
const BACKEND = "https://api.example";
const FOREIGN = "http://evil.example";
const ENTRANCES = ["/mcp", "/mcp/org"] as const;
const PING = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const EXPOSED =
  "WWW-Authenticate, Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset";
const CORS_HEADERS = [
  "access-control-allow-origin",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-allow-credentials",
  "access-control-expose-headers",
  "access-control-max-age",
] as const;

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

/** The key of every count the guard made, in order. */
const counted: string[] = [];
let server: Server;
let base: string;

beforeAll(async () => {
  process.env.OPENAI_API_KEY = "";
  process.env.DATABASE_URL = "";
  const inner = createMemoryRateLimiter({ requests: 10_000, window: "60 s" });
  const limiter: RateLimitGate = {
    limit: (key) => {
      counted.push(key);
      return inner.limit(key);
    },
    remaining: (key) => inner.remaining(key),
  };
  ({ server, base } = await listenForTests(createApp({ rateLimiter: limiter })));
});

beforeEach(() => {
  counted.length = 0;
  vi.mocked(resolveViewerContext).mockClear();
  // Nothing configured unless a case says so: a developer shell must not
  // decide which origins these cases allow.
  vi.stubEnv("MW_PUBLIC_WEB_URL", "");
  vi.stubEnv("MW_PUBLIC_BACKEND_URL", "");
  vi.stubEnv("MW_MCP_ALLOWED_ORIGINS", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

interface Ask {
  method?: string;
  origin?: string;
  secret?: string;
  headers?: Record<string, string>;
}

async function ask(path: string, { method = "POST", origin, secret, headers }: Ask = {}) {
  return await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-forwarded-for": ADDRESS,
      ...(origin === undefined ? {} : { origin }),
      ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
      ...headers,
    },
    ...(method === "POST" ? { body: PING } : {}),
  });
}

const corsOf = (res: Response) =>
  Object.fromEntries(
    CORS_HEADERS.flatMap((name) => {
      const value = res.headers.get(name);
      return value === null ? [] : [[name, value]];
    }),
  );

describe.each(ENTRANCES)("the MCP entrance %s", (path) => {
  it("a request with no Origin passes, and its answer carries no CORS header", async () => {
    vi.stubEnv("MW_PUBLIC_WEB_URL", WEB);
    const res = await ask(path, { secret: VALID_SECRET });
    expect(res.status).toBe(200);
    expect(corsOf(res)).toEqual({});
    expect(res.headers.get("vary")).toBeNull();
    expect(counted).toEqual([credentialRateLimitKey(VALID_SECRET)]);
  });

  it.each([
    ["a foreign origin", FOREIGN],
    ["the opaque origin", "null"],
    ["an empty Origin", ""],
    ["the web origin with another port", `${WEB}:8443`],
    ["the web origin with a trailing slash", `${WEB}/`],
    ["the web origin in other letters", "https://APP.example"],
    ["a host that only starts like the web origin", `${WEB}.evil.example`],
    ["the web origin over http", "http://app.example"],
  ])(
    "%s is refused 403 before the credential is looked up, whatever the credential",
    async (_label, origin) => {
      vi.stubEnv("MW_PUBLIC_WEB_URL", WEB);
      vi.stubEnv("MW_PUBLIC_BACKEND_URL", BACKEND);
      for (const secret of [VALID_SECRET, undefined]) {
        counted.length = 0;
        const res = await ask(path, { origin, secret });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({
          error: { code: "forbidden", reason: "origin_not_allowed" },
        });
        // Not the scope refusal's 403: no challenge, and nothing a page may read.
        expect(res.headers.get("www-authenticate")).toBeNull();
        expect(corsOf(res)).toEqual({});
        // Counted against the address, never the credential it did not look up.
        expect(counted).toEqual([ADDRESS]);
        expect(res.headers.get("ratelimit-limit")).toBe("10000");
      }
      expect(resolveViewerContext).not.toHaveBeenCalled();
    },
  );

  it("with no origin configured, every present Origin is refused", async () => {
    for (const origin of [WEB, BACKEND, base, FOREIGN]) {
      expect((await ask(path, { origin, secret: VALID_SECRET })).status).toBe(403);
    }
    expect(resolveViewerContext).not.toHaveBeenCalled();
  });

  it.each([
    ["the web app's origin", { MW_PUBLIC_WEB_URL: `${WEB}/some/path?x=1` }, WEB],
    ["the backend's own origin", { MW_PUBLIC_BACKEND_URL: `${BACKEND}/` }, BACKEND],
    [
      "an origin the operator listed",
      { MW_MCP_ALLOWED_ORIGINS: ` https://one.example , https://tools.example:8443,` },
      "https://tools.example:8443",
    ],
  ])("%s passes, and every answer to it says so", async (_label, env, origin) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const allowed = {
      "access-control-allow-origin": origin,
      "access-control-expose-headers": EXPOSED,
    };
    const passed = await ask(path, { origin, secret: VALID_SECRET });
    expect(passed.status).toBe(200);
    expect(corsOf(passed)).toEqual(allowed);
    expect(passed.headers.get("vary")).toBe("Origin");
    // The answers the host itself writes carry the same headers: without
    // them a page could not read why it was refused.
    const unauthenticated = await ask(path, { origin });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("www-authenticate")).toBe("Bearer");
    expect(corsOf(unauthenticated)).toEqual(allowed);
    const wrongMethod = await ask(path, { origin, secret: VALID_SECRET, method: "PUT" });
    expect(wrongMethod.status).toBe(405);
    expect(corsOf(wrongMethod)).toEqual(allowed);
    // And an origin that is not that one is still refused.
    expect((await ask(path, { origin: FOREIGN, secret: VALID_SECRET })).status).toBe(403);
  });

  it("another deployment's value changes the allowed origin, with no change of code or restart", async () => {
    vi.stubEnv("MW_PUBLIC_WEB_URL", WEB);
    expect((await ask(path, { origin: WEB, secret: VALID_SECRET })).status).toBe(200);
    vi.stubEnv("MW_PUBLIC_WEB_URL", "https://jobs.other.example");
    expect((await ask(path, { origin: WEB, secret: VALID_SECRET })).status).toBe(403);
    const moved = await ask(path, { origin: "https://jobs.other.example", secret: VALID_SECRET });
    expect(moved.status).toBe(200);
    expect(moved.headers.get("access-control-allow-origin")).toBe("https://jobs.other.example");
  });

  describe("a preflight", () => {
    const preflight = (origin: string | undefined, headers: Record<string, string> = {}) =>
      ask(path, {
        method: "OPTIONS",
        origin,
        headers: { "access-control-request-method": "POST", ...headers },
      });

    it("from an allowed origin is answered 204 with what the page may send, and no credential is asked", async () => {
      vi.stubEnv("MW_PUBLIC_WEB_URL", WEB);
      const res = await preflight(WEB, {
        "access-control-request-headers": "authorization, content-type, mcp-protocol-version",
      });
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      expect(corsOf(res)).toEqual({
        "access-control-allow-origin": WEB,
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
        "access-control-expose-headers": EXPOSED,
        "access-control-max-age": "600",
      });
      expect(res.headers.get("vary")).toBe("Origin");
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(resolveViewerContext).not.toHaveBeenCalled();
      // A preflight is a request like any other: counted, against the address.
      expect(counted).toEqual([ADDRESS]);
      expect(res.headers.get("ratelimit-limit")).toBe("10000");
    });

    it.each([
      ["none", undefined],
      ["a list that is not header names", "authorization, x y"],
      ["a list longer than any page sends", Array(200).fill("x-header").join(", ")],
    ])("asking for %s is answered without a list of headers", async (_label, requested) => {
      vi.stubEnv("MW_PUBLIC_WEB_URL", WEB);
      const res = await preflight(
        WEB,
        requested === undefined ? {} : { "access-control-request-headers": requested },
      );
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-headers")).toBeNull();
      expect(res.headers.get("access-control-allow-methods")).toBe("POST");
    });

    it("from any other origin is the same 403 as a call from it", async () => {
      vi.stubEnv("MW_PUBLIC_WEB_URL", WEB);
      const res = await preflight(FOREIGN);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: { code: "forbidden", reason: "origin_not_allowed" },
      });
      expect(corsOf(res)).toEqual({});
    });

    it("an OPTIONS without Origin is no preflight: 401 without a credential, 405 with one", async () => {
      vi.stubEnv("MW_PUBLIC_WEB_URL", WEB);
      const anonymous = await preflight(undefined);
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get("www-authenticate")).toBe("Bearer");
      const known = await ask(path, {
        method: "OPTIONS",
        secret: VALID_SECRET,
        headers: { "access-control-request-method": "POST" },
      });
      expect(known.status).toBe(405);
      expect(known.headers.get("allow")).toBe("POST");
      expect(corsOf(known)).toEqual({});
    });

    it("an OPTIONS from an allowed origin that names no method is no preflight either", async () => {
      vi.stubEnv("MW_PUBLIC_WEB_URL", WEB);
      const res = await ask(path, { method: "OPTIONS", origin: WEB });
      expect(res.status).toBe(401);
      expect(res.headers.get("access-control-allow-origin")).toBe(WEB);
      expect(res.headers.get("access-control-allow-methods")).toBeNull();
    });
  });
});

describe("the order of the address gate and the Origin check", () => {
  it("an address with nothing left is answered 429 whatever its Origin", async () => {
    const inner = createMemoryRateLimiter({ requests: 1, window: "60 s" });
    const counts: string[] = [];
    const own = await listenForTests(
      createApp({
        rateLimiter: {
          limit: (key) => {
            counts.push(key);
            return inner.limit(key);
          },
          remaining: (key) => inner.remaining(key),
        },
      }),
    );
    try {
      const send = (origin: string) =>
        fetch(`${own.base}/mcp`, { method: "POST", headers: { origin }, body: "" });
      expect((await send(FOREIGN)).status).toBe(403);
      // That refusal used the address's one slot.
      expect(counts).toHaveLength(1);
      expect((await send(FOREIGN)).status).toBe(429);
      // Refused at the gate, by the read alone: the Origin step, which would
      // have counted it, was never reached.
      expect(counts).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => own.server.close(() => resolve()));
    }
  });
});

describe("the origins a deployment allows", () => {
  it.each([
    ["nothing configured", {}, []],
    ["blank values", { MW_PUBLIC_WEB_URL: " ", MW_MCP_ALLOWED_ORIGINS: " , ," }, []],
    [
      "both public URLs, reduced to their origins",
      {
        MW_PUBLIC_WEB_URL: "https://app.example/x",
        MW_PUBLIC_BACKEND_URL: "http://localhost:8080",
      },
      ["http://localhost:8080", "https://app.example"],
    ],
    [
      "listed origins, and nothing that is not an http(s) URL",
      {
        MW_MCP_ALLOWED_ORIGINS:
          "https://a.example, null, *, app.example, file:///etc/hosts, data:text/html;x, https://b.example:444/path",
      },
      ["https://a.example", "https://b.example:444"],
    ],
  ])("%s", (_label, env, expected) => {
    expect([...allowedMcpOrigins(env)].sort()).toEqual(expected);
  });
});
