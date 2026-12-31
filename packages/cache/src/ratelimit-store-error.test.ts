import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createRateLimiter, RateLimitStoreError, rateLimitStoreError } from "./ratelimit";
import { resetRedis } from "./redis";

/**
 * What a limiter throws when its store cannot count names the kind of failure
 * and nothing the caller passed. Asked of the real Upstash clients, pointed at
 * a stand-in store on the loopback: the client's own message — the command it
 * sent, with the counted key in it — is the thing being kept out, and a
 * stand-in for the client would not write it.
 */

/** The identifier handed to `limit`: a client IP at most call sites. */
const MARK = "probe-identifier-7c41e9";
const TOKEN = "probe-token-5b2d08";

let store: Server | undefined;

afterEach(async () => {
  resetRedis();
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  await new Promise<void>((resolve) =>
    store === undefined ? resolve() : store.close(() => resolve()),
  );
  store = undefined;
});

/** Everything an error carries that a log or an error tracker could write out. */
function everythingOn(error: Error): string {
  const own = Object.fromEntries(
    Object.getOwnPropertyNames(error).map((key) => [key, String(Reflect.get(error, key))]),
  );
  return `${error.name}\n${error.message}\n${error.stack}\n${JSON.stringify(own)}`;
}

it.each([
  ["counting a request", "limit"],
  ["reading what is left", "remaining"],
] as const)(
  "a store that answers 500 to %s: the error names the kind, and carries no key, command or token",
  async (_label, method) => {
    const bodies: string[] = [];
    store = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        bodies.push(body);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "ERR internal" }));
      });
    });
    const listening = store;
    await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
    process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
    process.env.UPSTASH_REDIS_REST_TOKEN = TOKEN;

    const limiter = createRateLimiter({ requests: 3, window: "1 m", prefix: "mw:rl:probe" });
    const thrown = await limiter[method](MARK).then(
      () => undefined,
      (error: unknown) => error,
    );

    // The request reached this store, once, and it did carry the key: what the
    // client was given to quote is what the error below must not hold.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(`mw:rl:probe:${MARK}`);

    expect(thrown).toBeInstanceOf(RateLimitStoreError);
    const error = thrown as RateLimitStoreError;
    expect(error.name).toBe("RateLimitStoreError");
    expect(error.message).toBe("rate limit store failed: UpstashError");
    expect(error.cause).toBeUndefined();
    const everything = everythingOn(error);
    expect(everything).not.toContain(MARK);
    expect(everything).not.toContain("command was");
    expect(everything).not.toContain("ERR internal");
    expect(everything).not.toContain(TOKEN);
  },
);

describe("the error made from what the store client threw", () => {
  it("adds the system error code found on a cause", () => {
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error(`connect ECONNREFUSED ${MARK}`), { code: "ECONNREFUSED" }),
    });
    const error = rateLimitStoreError(refused);
    expect(error.message).toBe("rate limit store failed: TypeError (ECONNREFUSED)");
    expect(error.cause).toBeUndefined();
    expect(everythingOn(error)).not.toContain(MARK);
  });

  it.each([
    ["a number", 111],
    ["a sentence", `refused by ${MARK}`],
  ])("adds nothing for a code that is %s", (_label, code) => {
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect failed"), { code }),
    });
    expect(rateLimitStoreError(refused).message).toBe("rate limit store failed: TypeError");
  });

  it("does not copy a name that is a sentence", () => {
    const named = Object.assign(new Error("failed"), { name: `refused by ${MARK}` });
    expect(rateLimitStoreError(named).message).toBe("rate limit store failed: Error");
  });

  it("names a thrown value that is not an error by its type", () => {
    expect(rateLimitStoreError(`refused by ${MARK}`).message).toBe(
      "rate limit store failed: string",
    );
  });
});
