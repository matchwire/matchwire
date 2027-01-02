import type { Server } from "node:http";
import type { RateLimitGate, RateLimitResponse } from "@matchwire/cache";
import { errorLogLines } from "@matchwire/db";
import { resolveViewerContext } from "@matchwire/mcp";
import * as Sentry from "@sentry/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { credentialRateLimitKey } from "./ratelimit";
import { listenForTests } from "./testing/listen-for-tests";

/**
 * A request the boundary limiter lets through because its store could not
 * count gets the answer it always got, and leaves a record: at most one per
 * five minutes on stderr and to the tracker, with the count of what passed,
 * and one line when the store answers again. Asked of the real app and the
 * real SDK, as app-mcp-failures-recorded.test.ts asks it — an initialized
 * client, `beforeSend` as the last stop before a transport that sends nothing
 * — so a second capture by the app's own error handler would be counted.
 *
 * Every credential is unknown unless a case says otherwise, so a request that
 * passes the limiter answers 401. Only `Date` is faked: the sockets keep their
 * real timers.
 */

/**
 * Values a request carries, nowhere in any expectation but their own absence;
 * the request's origin stands for its URL.
 */
const MARK = "probe-request-mark-9be214";
const CLIENT_IP = "203.0.113.77";
const SECRET = "unit-secret-probe-41c7";
const FIVE_MINUTES = 5 * 60 * 1000;

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));
vi.mock("@matchwire/mcp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/mcp")>()),
  resolveViewerContext: vi.fn(async () => null),
}));

/** Every event the client was about to send. */
const events: Sentry.ErrorEvent[] = [];
const stderr = vi.fn();
let server: Server | undefined;

beforeAll(() => {
  process.env.OPENAI_API_KEY = "";
  process.env.DATABASE_URL = "";
  Sentry.init({
    dsn: "https://public@sentry.invalid/1",
    defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration()],
    skipOpenTelemetrySetup: true,
    sendClientReports: false,
    transport: () => ({ send: async () => ({}), flush: async () => true }),
    beforeSend: (event) => {
      events.push(event);
      return null;
    },
  });
});

beforeEach(() => {
  events.length = 0;
  stderr.mockReset();
  vi.spyOn(console, "error").mockImplementation(stderr);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2020-01-01T00:00:00Z") });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) =>
    server === undefined ? resolve() : server.close(() => resolve()),
  );
  server = undefined;
});

afterAll(async () => {
  await Sentry.close();
});

const counted = (success: boolean): RateLimitResponse => ({
  success,
  limit: 3,
  remaining: success ? 2 : 0,
  reset: Date.now() + 60_000,
  pending: Promise.resolve(),
});
const gaveUp = (): RateLimitResponse => ({
  success: true,
  limit: 0,
  remaining: 0,
  reset: 0,
  pending: Promise.resolve(),
  reason: "timeout",
});
/** A fresh error per failure, as a store client throws: the SDK reports one error object once. */
const storeDown = () => new Error("redis unreachable");

/** The address read starts each request, even when the guard never counts. */
function limiterOf(next: () => RateLimitResponse | Error): RateLimitGate {
  let step: RateLimitResponse | Error;
  const answer = async () => {
    if (step instanceof Error) throw step;
    return step;
  };
  return {
    remaining: (key) => {
      if (key === CLIENT_IP) step = next();
      return answer();
    },
    limit: answer,
  };
}

async function serve(limiter: RateLimitGate): Promise<string> {
  const listening = await listenForTests(createApp({ rateLimiter: limiter }));
  server = listening.server;
  return listening.base;
}

function sendOne(base: string) {
  return fetch(`${base}/mcp?probe=${MARK}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": CLIENT_IP,
      authorization: `Bearer ${SECRET}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { note: MARK } }),
  });
}

/** Send `count` requests, one after another; each carries the marks. */
async function send(base: string, count = 1): Promise<Response[]> {
  const responses: Response[] = [];
  for (let sent = 0; sent < count; sent++) {
    const res = await sendOne(base);
    await res.arrayBuffer();
    responses.push(res);
  }
  return responses;
}

/** What was written to stderr, one entry per write, and the tags of every event. */
async function recorded() {
  await Sentry.flush();
  const written = stderr.mock.calls.map(([text]) => String(text));
  return {
    written,
    headlines: written.map((text) => text.split("\n")[0]),
    tags: events.map((event) => event.tags),
    /** Everything written and everything about to be sent, as one text. */
    everything: `${written.join("\n")}\n${JSON.stringify(events)}`,
  };
}

const RATE_LIMIT_HEADERS = ["ratelimit-limit", "ratelimit-remaining", "ratelimit-reset"];

describe("the limiter throws", () => {
  it("every request passes as before, and the record is written once per five minutes with the count", async () => {
    const thrown: Error[] = [];
    const base = await serve(limiterOf(() => thrown[thrown.push(storeDown()) - 1] as Error));

    const responses = await send(base, 20);
    expect(responses.map((res) => res.status)).toEqual(Array(20).fill(401));
    const first = await recorded();
    expect(first.written).toEqual([
      ["rate limit fail-open: error passed=1", ...errorLogLines(thrown[0])].join("\n"),
    ]);
    expect(first.written[0]?.split("\n")[1]).toBe("Error: redis unreachable");
    expect(first.tags).toEqual([{ rate_limit_fail_open: "error" }]);
    expect(events[0]?.exception?.values?.at(-1)?.value).toBe("redis unreachable");
    for (const mark of [MARK, CLIENT_IP, SECRET, base]) {
      expect(first.everything).not.toContain(mark);
    }

    // Five minutes after that record: the nineteen in between, and this one.
    vi.setSystemTime(Date.now() + FIVE_MINUTES);
    expect((await send(base))[0]?.status).toBe(401);
    const second = await recorded();
    expect(second.headlines).toEqual([
      "rate limit fail-open: error passed=1",
      "rate limit fail-open: error passed=20",
    ]);
    expect(second.tags).toHaveLength(2);

    // One second short of the next five minutes nothing is added; at five, it is.
    vi.setSystemTime(Date.now() + FIVE_MINUTES - 1000);
    await send(base);
    expect((await recorded()).headlines).toHaveLength(2);
    vi.setSystemTime(Date.now() + 1000);
    await send(base);
    const third = await recorded();
    expect(third.headlines.at(-1)).toBe("rate limit fail-open: error passed=2");
    expect(third.headlines).toHaveLength(3);
    expect(third.tags).toHaveLength(3);
  });

  it("a wall clock set back does not silence the record until it catches up", async () => {
    const base = await serve(limiterOf(storeDown));
    await send(base);
    vi.setSystemTime(Date.now() - 60 * 60 * 1000);
    await send(base);
    expect((await recorded()).headlines).toEqual([
      "rate limit fail-open: error passed=1",
      "rate limit fail-open: error passed=1",
    ]);
  });

  it("a console that throws changes no answer", async () => {
    stderr.mockImplementation(() => {
      throw new Error("stderr closed");
    });
    const base = await serve(limiterOf(storeDown));
    expect((await send(base, 2)).map((res) => res.status)).toEqual([401, 401]);
    expect(stderr).toHaveBeenCalledOnce();
  });
});

it("the limiter stopped waiting for its store: the request passes with no RateLimit header, and is recorded as a timeout", async () => {
  const base = await serve(limiterOf(gaveUp));

  const [res] = await send(base);
  expect(res?.status).toBe(401);
  expect(RATE_LIMIT_HEADERS.map((name) => res?.headers.get(name))).toEqual([null, null, null]);

  const { written, tags, everything } = await recorded();
  expect(written).toHaveLength(1);
  expect(written[0]?.split("\n").slice(0, 2)).toEqual([
    "rate limit fail-open: timeout passed=1",
    "Error: rate limit store did not answer in time",
  ]);
  expect(tags).toEqual([{ rate_limit_fail_open: "timeout" }]);
  for (const mark of [MARK, CLIENT_IP, SECRET, base]) expect(everything).not.toContain(mark);
});

describe.each(["error", "timeout"])("a store %s", (cause) => {
  const key = credentialRateLimitKey(SECRET);
  const steps = [`read ${CLIENT_IP}`, `read ${key}`, `count ${key}`];

  it.each([
    ["address read", 1],
    ["credential read", 2],
    ["count", 3],
  ] as const)(
    "stops at the %s and records one outcome without identifying the request",
    async (_label, failure) => {
      const calls: string[] = [];
      let recovering = false;
      const answer = async (step: string) => {
        calls.push(step);
        if (recovering) return counted(step !== `read ${key}`);
        if (calls.length !== failure) return counted(true);
        if (cause === "timeout") return gaveUp();
        throw storeDown();
      };
      const base = await serve({
        remaining: (id) => answer(`read ${id}`),
        limit: (id) => answer(`count ${id}`),
      });

      vi.mocked(resolveViewerContext)
        .mockClear()
        .mockResolvedValueOnce({
          viewer: {
            organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          },
          scopes: ["*"],
          personId: null,
          realm: "employer",
        } as never);
      // A valid token reaches the transport. An unknown one still gets a challenge.
      const first = await sendOne(base);
      expect(first.status).toBe(406);
      expect(calls).toEqual(steps.slice(0, failure));
      calls.length = 0;
      const invalid = await sendOne(base);
      expect(invalid.status).toBe(401);
      expect(invalid.headers.get("www-authenticate")).toBe("Bearer");
      expect(calls).toEqual([...steps.slice(0, 2), `count ${CLIENT_IP}`].slice(0, failure));
      const response =
        JSON.stringify([...first.headers, ...invalid.headers]) +
        (await first.text()) +
        (await invalid.text());
      for (const name of [...RATE_LIMIT_HEADERS, "retry-after"]) {
        expect(first.headers.has(name)).toBe(false);
        expect(invalid.headers.has(name)).toBe(false);
      }

      // Recovery can itself be an early refusal. Neither request is counted twice.
      recovering = true;
      expect((await send(base))[0]?.status).toBe(429);
      expect(resolveViewerContext).toHaveBeenCalledTimes(2);
      const { headlines, tags, everything } = await recorded();
      expect(headlines).toEqual([
        `rate limit fail-open: ${cause} passed=1`,
        "rate limit fail-open ended passed=1",
      ]);
      expect(tags).toEqual([{ rate_limit_fail_open: cause }]);
      for (const mark of [MARK, CLIENT_IP, SECRET, key, key.slice("cred:".length), base]) {
        expect(everything + response).not.toContain(mark);
      }
    },
  );
});

describe("the store answers again", () => {
  it.each([
    ["allowing the request", true, 401],
    ["refusing the request as over the limit", false, 429],
  ])("%s: one line on stderr, once, and no event", async (_label, success, status) => {
    const steps = [storeDown(), storeDown(), gaveUp(), counted(success), counted(success)];
    const base = await serve(limiterOf(() => steps.shift() ?? counted(true)));

    const responses = await send(base, 6);
    expect(responses.map((res) => res.status)).toEqual([401, 401, 401, status, status, 401]);
    // A counted answer keeps its headers.
    expect(responses[3]?.headers.get("ratelimit-limit")).toBe("3");

    const { written, tags } = await recorded();
    expect(written.slice(1)).toEqual(["rate limit fail-open ended passed=2"]);
    expect(written[0]?.split("\n")[0]).toBe("rate limit fail-open: error passed=1");
    expect(tags).toEqual([{ rate_limit_fail_open: "error" }]);

    // The two that line counted are not counted again by the next record.
    steps.push(storeDown());
    vi.setSystemTime(Date.now() + FIVE_MINUTES);
    await send(base);
    expect((await recorded()).headlines.at(-1)).toBe("rate limit fail-open: error passed=1");
  });

  it("a limiter that never failed writes nothing", async () => {
    const base = await serve(limiterOf(() => counted(true)));
    await send(base, 3);
    const { written, tags } = await recorded();
    expect(written).toEqual([]);
    expect(tags).toEqual([]);
  });

  it("a store that fails every other request: two writes and one event in five minutes", async () => {
    let calls = 0;
    const base = await serve(limiterOf(() => (calls++ % 2 === 0 ? storeDown() : counted(true))));

    await send(base, 100);
    const within = await recorded();
    expect(within.headlines).toEqual([
      "rate limit fail-open: error passed=1",
      "rate limit fail-open ended passed=0",
    ]);
    expect(within.tags).toHaveLength(1);

    // What passed unrecorded since is in the next record's count: 49, and this one.
    vi.setSystemTime(Date.now() + FIVE_MINUTES);
    await send(base);
    expect((await recorded()).headlines.at(-1)).toBe("rate limit fail-open: error passed=50");
  });
});
