import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRateLimitFailOpenRecorder } from "@matchwire/cache";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { errorLogLines } from "./error-log.server";

/**
 * The web app's soft limits let a request through when their store cannot
 * count, and the process keeps one record of that (ADR-0268). The store here
 * is a stand-in on 127.0.0.1 that answers every command with 500; the limiter
 * and its client are the real ones, pointed at it by the environment.
 */

const tracker = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/react-router", () => tracker);

// The one site that reads a row before it counts: the row is handed in, and
// the step after the count is made to end the call, so "not rate_limited" is
// the reading of "let through".
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: () => ({}),
  getOrgSourceConnection: async () => ({ invalidAt: null }),
}));
vi.mock("@matchwire/connectors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/connectors")>()),
  isConnectorConfigured: () => true,
  freshConnectorAccessToken: async () => {
    throw new Error("past the count");
  },
}));

/** What the callers hand in as the counted key, and must appear nowhere in a record. */
const PERSON = "person-203.0.113.77";
const CONTEXT = { organizationId: "org-203.0.113.77" } as Parameters<
  typeof import("./company-import.server").registerOrgImports
>[0];

let store: Server;
let arrivals = 0;
const previous = {
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
};

beforeAll(async () => {
  store = createServer((request, response) => {
    arrivals += 1;
    request.resume();
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "ERR internal" }));
  });
  await new Promise<void>((resolve) => store.listen(0, "127.0.0.1", resolve));
  process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${(store.address() as AddressInfo).port}`;
  process.env.UPSTASH_REDIS_REST_TOKEN = "stand-in";
});

afterAll(async () => {
  await new Promise((resolve) => store.close(resolve));
  for (const [name, value] of [
    ["UPSTASH_REDIS_REST_URL", previous.url],
    ["UPSTASH_REDIS_REST_TOKEN", previous.token],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  tracker.captureException.mockReset();
});

function everythingWritten(stderr: { mock: { calls: unknown[][] } }): string {
  const captured = tracker.captureException.mock.calls.map(([error]) =>
    error instanceof Error ? `${error.name} ${error.message} ${error.stack}` : String(error),
  );
  return [...stderr.mock.calls.flat().map(String), ...captured].join("\n");
}

it("the eight soft limits pass on a failing store and add to one record, written without the counted key", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const { uploadAvatar } = await import("./avatar.server");
  const { checkBriefGuideRateLimit } = await import("./brief-guide.server");
  const { registerOrgImports, searchConnectorSources } = await import("./company-import.server");
  const { checkFaviconRateLimit } = await import("./favicon.server");
  const { registerAnswerFile } = await import("./import-tray.server");
  const { checkInterpretRateLimit } = await import("./interpret-query.server");
  const { checkRewriteRateLimit } = await import("./rewrite.server");

  const passed = [
    (
      await uploadAvatar(
        PERSON,
        { size: 1, bytes: new Uint8Array(1) },
        { storageConfigured: () => false },
      )
    ).ok === false,
    await checkBriefGuideRateLimit(PERSON),
    await registerOrgImports(CONTEXT, PERSON, { jobId: null, urls: ["not a url"], files: [] }),
    await searchConnectorSources(CONTEXT, PERSON, { provider: "notion", query: "q" }),
    await checkFaviconRateLimit(PERSON),
    await registerAnswerFile(PERSON, {
      name: "a.exe",
      size: 1,
      read: async () => new Uint8Array(),
    }),
    await checkInterpretRateLimit(PERSON),
    await checkRewriteRateLimit(PERSON),
  ];
  expect(JSON.stringify(passed)).not.toContain("rate_limited");
  expect(passed.filter((answer) => answer === true)).toHaveLength(5);
  expect(arrivals).toBe(8);
  expect(stderr).toHaveBeenCalledOnce();
  expect(String(stderr.mock.calls[0]?.[0]).split("\n")[0]).toBe(
    "rate limit fail-open: error passed=1",
  );
  expect(tracker.captureException).toHaveBeenCalledOnce();
  expect(tracker.captureException.mock.calls[0]?.[1]).toEqual({
    tags: { rate_limit_fail_open: "error" },
  });

  vi.setSystemTime(Date.now() + 5 * 60 * 1000);
  expect(await checkRewriteRateLimit(PERSON)).toBe(true);
  expect(stderr).toHaveBeenCalledTimes(2);
  expect(String(stderr.mock.calls[1]?.[0]).split("\n")[0]).toBe(
    "rate limit fail-open: error passed=8",
  );
  const written = everythingWritten(stderr);
  expect(written).not.toContain("203.0.113.77");
  expect(written).not.toContain("mw:rl");
});

describe("rateLimitAllows", () => {
  it("passes a request the limiter gave up on, and writes the store's return once when it counts again", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const { rateLimitAllows } = await import("./rate-limit-fail-open.server");
    const failOpen = createRateLimitFailOpenRecorder(errorLogLines);
    const answering = (answer: { success: boolean; reason?: "timeout" }) => ({
      limit: async () => answer,
    });

    expect(
      await rateLimitAllows(answering({ success: true, reason: "timeout" }), "k", failOpen),
    ).toBe(true);
    expect(String(stderr.mock.calls[0]?.[0]).split("\n")[0]).toBe(
      "rate limit fail-open: timeout passed=1",
    );

    // A refusal is an answer from the store too.
    expect(await rateLimitAllows(answering({ success: false }), "k", failOpen)).toBe(false);
    expect(stderr.mock.calls.slice(1)).toEqual([["rate limit fail-open ended passed=0"]]);
    expect(await rateLimitAllows(answering({ success: true }), "k", failOpen)).toBe(true);
    expect(stderr).toHaveBeenCalledTimes(2);
  });
});
