import { ZodError } from "zod";
import { expect, test, vi, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  ReceiptMetadataUnavailable,
  downloadReceiptLog,
} from "@matchwire/evals/quality-collection";
import { collectionTransport, collectionRequester } from "./testing/quality-collection-transport";

afterEach(() => vi.unstubAllGlobals());

test("owned worker returns bounded bytes without interpolating its URL into code", async () => {
  await using request = collectionRequester();
  const value = request.send(
    "data:application/json,%7B%22value%22%3A%22%24(foo)%60secret%60%22%7D",
    5000,
    false,
  );
  expect(value.status).toBe(200);
  expect(value.body.buffer.byteLength).toBeLessThan(8388608);
  expect(JSON.parse(value.body.toString())).toEqual({ value: "$(foo)`secret`" });
});

test.each([false, true])(
  "late worker notifications preserve response/deadline: stalled=%s",
  async (stalled) => {
    vi.resetModules();
    vi.doMock("node:worker_threads", async (original) => {
      const native = await original<typeof import("node:worker_threads")>();
      return {
        ...native,
        Worker: class extends native.Worker {
          constructor(code: string, options: import("node:worker_threads").WorkerOptions) {
            super(
              `{
              const { workerData: { port, signal } } = require('node:worker_threads');
              const on = port.on.bind(port);
              let requests = 0;
              port.on = (event, listener) => on(event, (message) => {
                if (++requests === 2) {
                  Atomics.notify(signal, 0);
                  ${stalled ? "setInterval(() => Atomics.notify(signal, 0), 5);" : "setTimeout(() => listener(message), 20);"}
                } else listener(message);
              });
            }\n${code}`,
              options,
            );
          }
        },
      };
    });
    try {
      const { collectionRequester: create } = await import(
        "./testing/quality-collection-transport"
      );
      await using request = create();
      expect(request.send("data:text/plain,first", 5000, false).body.toString()).toBe("first");
      if (stalled) {
        const session = collectionTransport(
          () => 0,
          () => request.send("data:text/plain,second", 100, false),
        );
        const started = performance.now();
        expect(() => session.get("repos/matchwire/matchwire")).toThrow("collection-incomplete");
        expect(performance.now() - started).toBeLessThan(2000);
        expect(session.report()).toMatchObject({
          reason: "timeout",
          requests: 1,
          confirmedRequests: 0,
          unknownRequests: 1,
        });
        await request.close();
        expect(() => request.send("data:text/plain,third", 100, false)).toThrow("transport-closed");
      } else
        for (const body of ["second", "third"])
          expect(request.send(`data:text/plain,${body}`, 5000, false).body.toString()).toBe(body);
    } finally {
      vi.doUnmock("node:worker_threads");
      vi.resetModules();
    }
  },
);

test("owned worker observes manual redirect, stream limit and timed-out body", async () => {
  await using request = collectionRequester();
  const server = spawn(
    process.execPath,
    [
      "-e",
      `
    const http = require('node:http');
    const s = http.createServer((req, res) => {
      if (req.url === '/redirect') { res.writeHead(302, {location:'https://signed.example/private'}); res.end(); }
      else if (req.url === '/quota') { res.writeHead(403, {'x-ratelimit-remaining':'0', 'x-ratelimit-limit':'15000', 'x-ratelimit-resource':'core', 'x-github-request-id':'ABCD:123:ABCDEF:01234567'}); res.end('{}'); }
      else if (req.url === '/large') res.end(Buffer.alloc(8388609));
      else { res.writeHead(200); res.write('partial'); }
    });
    s.listen(0, '127.0.0.1', () => process.stdout.write(String(s.address().port)));
  `,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    const [port] = await once(server.stdout!, "data");
    const base = `http://127.0.0.1:${String(port)}`;
    const quota = collectionTransport(Date.now, () => request.send(`${base}/quota`, 5000, false));
    expect(() =>
      quota.get("repos/matchwire/matchwire/actions/runs/1/artifacts?per_page=100&page=1"),
    ).toThrow();
    expect(quota.report()).toMatchObject({
      endpoint: "run-artifacts",
      http: {
        kind: "primary",
        limit: 15000,
        remaining: 0,
        resource: "core",
        requestId: "ABCD:123:ABCDEF:01234567",
      },
    });
    expect(request.send(`${base}/redirect`, 5000, false)).toMatchObject({ status: 302 });
    expect(request.send(`${base}/large`, 5000, false)).toMatchObject({
      failure: "oversized",
    });
    const session = collectionTransport(Date.now, (_url, _timeout, auth) =>
      request.send(`${base}/slow`, 300, auth),
    );
    expect(() => session.get("repos/matchwire/matchwire")).toThrow("collection-incomplete");
    expect(await request.close()).toEqual(expect.any(Number));
    expect(() => request.send(`${base}/redirect`, 5000, false)).toThrow("transport-closed");
    expect(session.report()).toMatchObject({
      requests: 1,
      confirmedRequests: 1,
      unknownRequests: 0,
      operation: "metadata",
      status: 200,
    });
  } finally {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
});

test("2000 actual sends; rejected request 2001 is neither sent nor counted", () => {
  const send = vi.fn(() => ({ status: 200, body: Buffer.from("{}") }));
  const session = collectionTransport(() => 0, send);
  for (let i = 0; i < 2000; i++) session.get("repos/matchwire/matchwire");
  expect(() => session.get("repos/matchwire/matchwire")).toThrow("collection-incomplete");
  expect(send).toHaveBeenCalledTimes(2000);
  expect(session.report()).toMatchObject({ requests: 2000, reason: "request-budget" });
  // Terminal even when a reader caught the failure.
  expect(() => session.check()).toThrow("collection-incomplete");
});

test.each(["initial", "response", "redirect"])("deadline covers %s and clamps timeout", (stage) => {
  let now = 0;
  const send = vi.fn((_url: string, timeout: number) => {
    expect(timeout).toBe(7);
    now = 120000;
    return {
      status: stage === "redirect" ? 302 : 200,
      location: "https://signed.example/private",
      body: Buffer.from("{}"),
    };
  });
  const session = collectionTransport(() => now, send);
  now = stage === "initial" ? 120000 : 119993;
  expect(() => session.download("repos/matchwire/matchwire/actions/artifacts/7/zip")).toThrow(
    "collection-incomplete",
  );
  expect(send).toHaveBeenCalledTimes(stage === "initial" ? 0 : 1);
  expect(session.report().reason).toBe("deadline");
});

test("artifact redirect has its own request and never carries API authentication", () => {
  const send = vi.fn((_url: string, _timeout: number, auth: boolean) =>
    auth
      ? { status: 302, location: "https://signed.example/private", body: Buffer.alloc(0) }
      : { status: 200, body: Buffer.from("original") },
  );
  const session = collectionTransport(() => 0, send);
  expect(session.download("repos/matchwire/matchwire/actions/artifacts/7/zip").toString()).toBe(
    "original",
  );
  expect(send.mock.calls.map(([, , auth]) => auth)).toEqual([true, false]);
  expect(session.report().requests).toBe(2);
  expect(JSON.stringify(session.report())).not.toContain("private");
});

test.each([401, 403, 404, 410, 429, 501, 505])(
  "HTTP %s remains unavailable, never confirmed artifact absence",
  (status) => {
    const send = vi.fn(() => ({ status, body: Buffer.from("private response") }));
    const session = collectionTransport(() => 0, send);
    expect(() => session.get("repos/matchwire/matchwire")).toThrow("collection-incomplete");
    // Never re-read: one send, and no retry is recorded.
    expect(send).toHaveBeenCalledTimes(1);
    expect(session.report()).not.toHaveProperty("retried");
    expect(session.report().reason).toBe(
      status === 401 ? "authentication" : status === 429 ? "quota" : "http",
    );
    expect(session.report()).toMatchObject({
      operation: "metadata",
      status,
      confirmedRequests: 1,
      unknownRequests: 0,
    });
    expect(JSON.stringify(session.report())).not.toContain("private");
  },
);

test("log API and redirect share the same counter and final response deadline", async () => {
  let now = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      now = 120000;
      return new Response("private");
    }),
  );
  const session = collectionTransport(() => now);
  now = 119999;
  await expect(
    session.fetch("https://api.github.com/repos/matchwire/matchwire/actions/jobs/7/logs"),
  ).rejects.toThrow("collection-incomplete");
  expect(session.report()).toMatchObject({
    reason: "deadline",
    requests: 1,
    operation: "log-api",
    status: 200,
  });
  expect(() => session.check()).toThrow();
});

test("crashed worker remains bounded and disposal waits for its exit", async () => {
  vi.resetModules();
  vi.doMock("node:worker_threads", async (original) => {
    const native = await original<typeof import("node:worker_threads")>();
    return {
      ...native,
      Worker: class extends native.Worker {
        constructor(_code: string, options: import("node:worker_threads").WorkerOptions) {
          super("throw new Error('synthetic-worker-crash')", options);
        }
      },
    };
  });
  try {
    const { collectionRequester: create } = await import("./testing/quality-collection-transport");
    await using request = create();
    const started = Date.now();
    expect(() => request.send("data:text/plain,unused", 100, false)).toThrow("transport-timeout");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await request.close()).toEqual(expect.any(Number));
    expect(() => request.send("data:text/plain,unused", 100, false)).toThrow("transport-closed");
  } finally {
    vi.doUnmock("node:worker_threads");
    vi.resetModules();
  }
});

test("disposal on a throwing scope closes its worker before the caller continues", async () => {
  let owned: ReturnType<typeof collectionRequester> | undefined;
  await expect(
    (async () => {
      await using request = collectionRequester();
      owned = request;
      expect(request.send("data:text/plain,complete", 5000, false).status).toBe(200);
      throw new Error("synthetic-consumer-failure");
    })(),
  ).rejects.toThrow("synthetic-consumer-failure");
  expect(() => owned!.send("data:text/plain,unused", 100, false)).toThrow("transport-closed");
  expect(await owned!.close()).toEqual(expect.any(Number));
});

test.each(["metadata", "artifact-redirect"])(
  "unknown %s never inherits a previous HTTP status",
  (operation) => {
    let calls = 0;
    const session = collectionTransport(
      () => 0,
      () => {
        if (++calls === 1)
          return {
            status: operation === "metadata" ? 200 : 302,
            location: "https://signed.example/PRIVATE_MARKER",
            body: Buffer.from("{}"),
          };
        throw new Error("PRIVATE_MARKER https://signed.example/?sig=PRIVATE_MARKER");
      },
    );
    if (operation === "metadata") {
      session.get("repos/matchwire/matchwire");
      expect(() => session.get("repos/matchwire/matchwire/actions/runs/1")).toThrow();
    } else
      expect(() => session.download("repos/matchwire/matchwire/actions/artifacts/1/zip")).toThrow();
    expect(session.report()).toMatchObject({
      operation,
      status: "unknown",
      requests: 2,
      confirmedRequests: 1,
      unknownRequests: 1,
      error: [{ name: "Error" }],
      firstFailure: { error: [{ name: "Error" }] },
    });
    expect(JSON.stringify(session.report())).not.toContain("PRIVATE_MARKER");
  },
);

test("later deadline reports its own tuple while preserving the first observed HTTP failure", () => {
  let now = 0;
  const session = collectionTransport(
    () => now,
    () => ({ status: 404, body: Buffer.from("PRIVATE_MARKER") }),
  );
  session.phase("listing");
  expect(() => session.get("repos/matchwire/matchwire")).toThrow();
  now = 120000;
  session.phase("publication");
  expect(() => session.download("repos/matchwire/matchwire/actions/artifacts/1/zip")).toThrow();
  expect(session.report()).toMatchObject({
    phase: "publication",
    reason: "deadline",
    operation: "artifact-api",
    status: "unknown",
    firstFailure: { phase: "listing", reason: "http", operation: "metadata", status: 404 },
    requests: 1,
  });
  expect(JSON.stringify(session.report())).not.toContain("PRIVATE_MARKER");
});

test("a session that recorded no failure reports no reason; the generic name needs a failure", () => {
  const session = collectionTransport(
    () => 0,
    () => ({ status: 200, body: Buffer.from("{}") }),
  );
  session.phase("restore-collection");
  session.get("repos/matchwire/matchwire/actions/runs/1");
  expect(session.report()).toMatchObject({
    phase: "restore-collection",
    reason: "none",
    requests: 1,
    confirmedRequests: 1,
    operation: "unknown",
    status: "unknown",
    endpoint: "unknown",
  });
  expect(session.report().firstFailure).toBeUndefined();
  session.failure(new Error("x"));
  expect(session.report()).toMatchObject({
    reason: "read-failed",
    firstFailure: { phase: "restore-collection", reason: "read-failed" },
  });
});

test("a refused step-less publisher rides with the first failure tuple as its job", () => {
  const session = collectionTransport(
    () => 0,
    () => ({ status: 200, body: Buffer.from("{}") }),
  );
  session.phase("publication");
  session.get("repos/matchwire/matchwire/actions/jobs/501");
  session.failure(new ReceiptMetadataUnavailable(501, "cancelled", "empty-steps"));
  const job = { id: 501, conclusion: "cancelled", reason: "empty-steps" };
  expect(session.report()).toMatchObject({
    phase: "publication",
    reason: "read-failed",
    operation: "metadata",
    endpoint: "job",
    firstFailure: { endpoint: "job", reason: "read-failed", job },
  });
  // A later ordinary failure keeps the first tuple and carries no stale job of its own.
  session.failure(new Error("other"));
  const report = session.report();
  expect(report.firstFailure).toMatchObject({ job });
  expect(JSON.stringify(report)).not.toContain("PRIVATE_MARKER");
  const plain = collectionTransport(
    () => 0,
    () => ({ status: 200, body: Buffer.from("{}") }),
  );
  plain.phase("publication");
  plain.get("repos/matchwire/matchwire/actions/jobs/501");
  plain.failure(new Error("job-binding"));
  expect(plain.report().firstFailure).not.toHaveProperty("job");
  expect(plain.report().firstFailure).toMatchObject({
    error: [{ name: "Error", message: "job-binding" }],
  });
});

test("W1: a reader's own exception is named in the failure record the way a dead read's is", () => {
  const session = () =>
    collectionTransport(
      () => 0,
      () => ({ status: 200, body: Buffer.from("{}") }),
    );
  const plain = session();
  plain.phase("history");
  plain.get("repos/matchwire/matchwire/actions/runs/1/attempts/1/jobs?per_page=100&page=1");
  plain.failure(new Error("history-jobs-missing"));
  const chain = [{ name: "Error", message: "history-jobs-missing" }];
  expect(plain.report()).toMatchObject({
    phase: "history",
    reason: "read-failed",
    operation: "jobs",
    endpoint: "attempt-jobs",
    error: chain,
    firstFailure: { reason: "read-failed", endpoint: "attempt-jobs", error: chain },
  });
  // A schema refusal keeps its class and drops its issue list, which the charset refuses.
  const schema = session();
  schema.failure(new ZodError([]));
  expect(schema.report()).toMatchObject({ reason: "read-failed", error: [{ name: "ZodError" }] });
  expect(schema.report().error).toEqual([{ name: "ZodError" }]);
  // Any other message keeps only its class: it may be a library sentence with private text.
  const foreign = session();
  foreign.failure(new Error("PRIVATE_MARKER"));
  expect(foreign.report().error).toEqual([{ name: "Error" }]);
  expect(JSON.stringify(foreign.report())).not.toContain("PRIVATE_MARKER");
  // The transport's own wrapper carried its chain already and adds none.
  const wrapped = session();
  wrapped.failure(Object.assign(new Error("collection-incomplete"), { reason: "network" }));
  expect(wrapped.report()).not.toHaveProperty("error");
  expect(wrapped.report().firstFailure).not.toHaveProperty("error");
});

const logUrl = "https://api.github.com/repos/matchwire/matchwire/actions/jobs/7/logs";
// The shape undici gives a connection that died before any response.
const resetError = () =>
  Object.assign(new TypeError("fetch failed PRIVATE_MARKER https://x/?t=PRIVATE_MARKER"), {
    cause: Object.assign(new Error("connect ECONNRESET 20.1.2.3:443"), { code: "ECONNRESET" }),
  });
const resetChain = [{ name: "TypeError" }, { name: "Error", code: "ECONNRESET" }];

test("a self-aborted log read keeps its exception and is never re-read", async () => {
  const fetch = vi.fn(() =>
    Promise.reject(Object.assign(new Error("PRIVATE_MARKER"), { name: "TimeoutError" })),
  );
  vi.stubGlobal("fetch", fetch);
  const session = collectionTransport(() => 0);
  await expect(session.fetch(logUrl)).rejects.toThrow("collection-incomplete");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(session.report()).toMatchObject({
    reason: "timeout",
    requests: 1,
    confirmedRequests: 0,
    unknownRequests: 1,
    operation: "log-api",
    status: "unknown",
    error: [{ name: "TimeoutError", message: "PRIVATE_MARKER" }],
  });
  expect(session.report()).not.toHaveProperty("retried");
});

test("a response-less log rejection is re-read once and the record names the exception", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(resetError())
    .mockResolvedValueOnce(new Response("log body"));
  vi.stubGlobal("fetch", fetch);
  const session = collectionTransport(() => 0);
  session.phase("publication");
  const response = await session.fetch(logUrl);
  expect(await response.text()).toBe("log body");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([logUrl, logUrl]);
  // Each request carries its own bound: the second signal is not the first.
  expect(fetch.mock.calls[0]![1]!.signal).not.toBe(fetch.mock.calls[1]![1]!.signal);
  const report = session.report();
  expect(report).toMatchObject({
    reason: "none",
    requests: 2,
    confirmedRequests: 1,
    unknownRequests: 1,
    counts: { "publication:log-api": 2 },
    retried: [
      { phase: "publication", operation: "log-api", endpoint: "job-log", error: resetChain },
    ],
  });
  expect(report.firstFailure).toBeUndefined();
  expect(report).not.toHaveProperty("error");
  expect(JSON.stringify(report)).not.toContain("PRIVATE_MARKER");
});

test("a re-read that rejects again fails with the exception on the tuple and no third request", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(() => Promise.reject(resetError()));
  vi.stubGlobal("fetch", fetch);
  const session = collectionTransport(() => 0);
  session.phase("publication");
  await expect(session.fetch(logUrl)).rejects.toMatchObject({
    message: "collection-incomplete",
    reason: "network",
    error: resetChain,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  const report = session.report();
  expect(report).toMatchObject({
    reason: "network",
    requests: 2,
    confirmedRequests: 0,
    unknownRequests: 2,
    operation: "log-api",
    status: "unknown",
    error: resetChain,
    retried: [
      { phase: "publication", operation: "log-api", endpoint: "job-log", error: resetChain },
    ],
  });
  expect(report.firstFailure).toEqual({
    operation: "log-api",
    status: "unknown",
    phase: "publication",
    reason: "network",
    endpoint: "job-log",
    error: resetChain,
  });
  expect(JSON.stringify(report)).not.toContain("PRIVATE_MARKER");
  // The URL was re-read once in this invocation: a later rejection of it is final at once.
  await expect(session.fetch(logUrl)).rejects.toThrow("collection-incomplete");
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("a re-read the request budget refuses still names the first rejection", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(() => Promise.reject(resetError()));
  vi.stubGlobal("fetch", fetch);
  const session = collectionTransport(
    () => 0,
    () => ({ status: 200, location: null, body: Buffer.from("{}") }),
  );
  while (session.report().requests < 1999) session.get("repos/matchwire/matchwire");
  await expect(session.fetch(logUrl)).rejects.toMatchObject({
    reason: "request-budget",
    error: resetChain,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(session.report()).toMatchObject({
    reason: "request-budget",
    requests: 2000,
    firstFailure: { operation: "log-api", status: "unknown", error: resetChain },
  });
  expect(session.report()).not.toHaveProperty("retried");
});

test("a rejection past the deadline is a deadline, carried with its exception and not re-read", async () => {
  let now = 0;
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() => {
    now = 120000;
    return Promise.reject(resetError());
  });
  vi.stubGlobal("fetch", fetch);
  const session = collectionTransport(() => now);
  await expect(session.fetch(logUrl)).rejects.toMatchObject({
    reason: "deadline",
    error: resetChain,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(session.report()).toMatchObject({
    reason: "deadline",
    requests: 1,
    unknownRequests: 1,
    error: resetChain,
    firstFailure: { reason: "deadline", status: "unknown", error: resetChain },
  });
  expect(session.report()).not.toHaveProperty("retried");
});

test("the reader labels the adapter's verdict and keeps its exception chain", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(resetError())
    .mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "https://signed.example/log" } }),
    )
    .mockResolvedValueOnce(new Response("log body"));
  vi.stubGlobal("fetch", fetch);
  const session = collectionTransport(() => 0);
  const acquired = await downloadReceiptLog(7, "token", session.fetch);
  expect(acquired.body?.toString()).toBe("log body");
  expect(acquired.http).toEqual({
    phase: "redirect",
    apiStatus: 302,
    redirectStatus: 200,
    bytes: 8,
    complete: true,
  });
  expect(session.report()).toMatchObject({
    requests: 3,
    counts: { "current:log-api": 2, "current:log-redirect": 1 },
    retried: [{ operation: "log-api", endpoint: "job-log" }],
  });
  fetch.mockReset().mockImplementation(() => Promise.reject(resetError()));
  const failed = await downloadReceiptLog(7, "token", collectionTransport(() => 0).fetch);
  expect(failed.body).toBeUndefined();
  expect(failed.http).toEqual({ phase: "api", failure: "network", error: resetChain });
  let now = 0;
  fetch.mockReset().mockImplementation(() => {
    now = 120000;
    return Promise.reject(resetError());
  });
  const expired = await downloadReceiptLog(7, "token", collectionTransport(() => now).fetch);
  expect(expired.http).toEqual({ phase: "api", failure: "deadline", error: resetChain });
});

const observedAt = Date.UTC(2030, 0, 1);
const primaryHeaders = [
  "x-ratelimit-limit",
  "1000",
  "x-ratelimit-remaining",
  "0",
  "x-ratelimit-reset",
  String(observedAt / 1000 + 60),
  "retry-after",
  "120",
  "x-ratelimit-resource",
  "core",
  "x-github-request-id",
  "ABCD:123:ABCDEF:01234567",
];
const secondaryBody = JSON.stringify({
  message:
    "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
});

test.each([
  [403, primaryHeaders, "", "primary"],
  [429, primaryHeaders, "{}", "primary"],
  [403, [], secondaryBody, "secondary"],
  [429, [], secondaryBody, "secondary"],
  [403, [], JSON.stringify({ message: "Resource not accessible by integration" }), "permission"],
  [
    403,
    [],
    JSON.stringify({ message: "Resource not accessible by personal access token" }),
    "permission",
  ],
  [401, primaryHeaders, secondaryBody, "authentication"],
  [429, [], "malformed", "quota"],
  [501, [], secondaryBody, "unknown"],
  [403, [], "", "unknown"],
  [403, [], "secondary rate limit", "unknown"],
  [
    403,
    [],
    JSON.stringify({ message: "permission denied; secondary rate limit documentation" }),
    "unknown",
  ],
  [
    403,
    [],
    JSON.stringify({ message: "Resource not accessible by integration PRIVATE_MARKER" }),
    "unknown",
  ],
  [403, [], JSON.stringify({ errors: [{ type: "RATE_LIMITED" }] }), "unknown"],
  [403, [], secondaryBody.slice(0, -1), "unknown"],
  [403, [], JSON.stringify({ message: secondaryBody, padding: "x".repeat(16384) }), "unknown"],
  [
    403,
    [],
    JSON.stringify({ message: `You have exceeded a secondary rate limit.${"x".repeat(1024)}` }),
    "unknown",
  ],
] as const)(
  "failed HTTP %s retains only proven %s classification (%s)",
  (status, headers, body, kind) => {
    const send = vi.fn(() => ({
      status,
      diagnosticHeaders: [...headers],
      body: Buffer.from(body),
    }));
    const session = collectionTransport(() => observedAt, send);
    expect(() =>
      session.get("repos/matchwire/matchwire/actions/runs/12/artifacts?per_page=100&page=1"),
    ).toThrow("collection-incomplete");
    expect(session.report()).toMatchObject({
      endpoint: "run-artifacts",
      http: { kind },
      requests: 1,
      confirmedRequests: 1,
    });
    expect(send).toHaveBeenCalledTimes(1);
    const report = JSON.stringify(session.report());
    expect(report).not.toMatch(/PRIVATE_MARKER|documentation|https:|repos\/|You have exceeded/);
  },
);

test("primary report keeps bounded numeric facts and UTC recovery bounds, never a retry", () => {
  const session = collectionTransport(
    () => observedAt,
    () => ({ status: 403, diagnosticHeaders: primaryHeaders, body: Buffer.alloc(0) }),
  );
  expect(() => session.get("repos/matchwire/matchwire")).toThrow();
  expect(session.report().http).toEqual({
    kind: "primary",
    observedAt,
    limit: 1000,
    remaining: 0,
    resetAt: observedAt + 60000,
    retryAfter: observedAt + 120000,
    retryAt: observedAt + 120000,
    resource: "core",
    requestId: "ABCD:123:ABCDEF:01234567",
  });
});

test.each(["-1", "1e3", "1.2", "1000000001", "0, 0", "PRIVATE_MARKER", "9".repeat(129)])(
  "malformed numeric headers remain unknown: %s",
  (value) => {
    const session = collectionTransport(
      () => observedAt,
      () => ({
        status: 403,
        diagnosticHeaders: [
          "x-ratelimit-limit",
          value,
          "x-ratelimit-remaining",
          value,
          "x-ratelimit-reset",
          value,
          "retry-after",
          value,
          "x-ratelimit-resource",
          value,
          "x-github-request-id",
          value,
        ],
        body: Buffer.from("PRIVATE_MARKER"),
      }),
    );
    expect(() => session.get("repos/matchwire/matchwire")).toThrow();
    const result = session.report().http!;
    expect(result).toMatchObject({
      kind: "unknown",
      limit: null,
      remaining: null,
      retryAt: null,
      resource: null,
      requestId: null,
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_MARKER");
  },
);

test.each(["604801", "PRIVATE_MARKER", "9".repeat(129)])(
  "invalid Retry-After cannot authorize earlier reset retry: %s",
  (value) => {
    const headers = primaryHeaders.slice();
    headers[7] = value;
    const session = collectionTransport(
      () => observedAt,
      () => ({ status: 403, diagnosticHeaders: headers, body: Buffer.alloc(0) }),
    );
    expect(() => session.get("repos/matchwire/matchwire")).toThrow();
    expect(session.report().http).toMatchObject({
      kind: "primary",
      retryAt: null,
      retryAfter: null,
    });
  },
);

test("duplicate headers and success evidence cannot become the next failure's facts", () => {
  let request = 0;
  const session = collectionTransport(
    () => observedAt,
    () => ({
      status: ++request === 1 ? 200 : 403,
      diagnosticHeaders:
        request === 1
          ? primaryHeaders
          : ["x-ratelimit-remaining", "0", "x-ratelimit-remaining", "bad"],
      body: Buffer.from("{}"),
    }),
  );
  session.get("repos/matchwire/matchwire");
  expect(session.report()).not.toHaveProperty("http");
  expect(() =>
    session.get("repos/matchwire/matchwire/actions/runs/1/attempts/2/jobs?per_page=100&page=1"),
  ).toThrow();
  expect(session.report()).toMatchObject({
    endpoint: "attempt-jobs",
    http: { kind: "unknown", remaining: null, requestId: null },
  });
});

test.each([false, true])(
  "log failure stream is consumed once with bounded facts; redirect=%s",
  async (redirect) => {
    const body = Buffer.from(secondaryBody);
    const fetch = vi.fn(
      async () =>
        new Response(body, {
          status: 403,
          headers: { "retry-after": "60", "x-github-request-id": "ABCD:123:ABCDEF:01234567" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const session = collectionTransport(() => observedAt);
    const response = await session.fetch(
      redirect
        ? "https://signed.example/PRIVATE_MARKER"
        : "https://api.github.com/repos/matchwire/matchwire/actions/jobs/1/logs",
    );
    expect(Buffer.from(await response.arrayBuffer())).toEqual(body);
    expect(session.report()).toMatchObject({
      requests: 1,
      confirmedRequests: 1,
      endpoint: redirect ? "redirect" : "job-log",
      http: {
        kind: redirect ? "unknown" : "secondary",
        retryAt: redirect ? null : observedAt + 60000,
      },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(session.report()).not.toHaveProperty("retried");
    expect(JSON.stringify(session.report())).not.toContain("PRIVATE_MARKER");
  },
);

test.each(["large", "malformed", "deadline"])(
  "error log %s stays incomplete without unbounded capture",
  async (mode) => {
    let now = observedAt;
    const body =
      mode === "large"
        ? `{"message":"Resource not accessible by integration","padding":"${"x".repeat(17000)}"}`
        : "{";
    vi.stubGlobal("fetch", async () => new Response(body, { status: 403 }));
    const session = collectionTransport(() => now);
    const response = await session.fetch(
      "https://api.github.com/repos/matchwire/matchwire/actions/jobs/1/logs",
    );
    if (mode === "deadline") {
      now += 120000;
      await expect(response.text()).rejects.toThrow("collection-incomplete");
      expect(session.report()).toMatchObject({ reason: "deadline", requests: 1 });
    } else {
      expect(await response.text()).toBe(body);
      expect(session.report()).toMatchObject({ requests: 1, http: { kind: "unknown" } });
    }
  },
);

test("later failure keeps the first failed response facts without copying them forward", () => {
  let now = observedAt;
  const session = collectionTransport(
    () => now,
    () => ({ status: 403, diagnosticHeaders: primaryHeaders, body: Buffer.alloc(0) }),
  );
  expect(() =>
    session.get("repos/matchwire/matchwire/actions/runs/1/artifacts?per_page=100&page=1"),
  ).toThrow();
  now += 120000;
  expect(() => session.get("repos/matchwire/matchwire")).toThrow();
  expect(session.report()).toMatchObject({
    reason: "deadline",
    endpoint: "repository",
    status: "unknown",
    firstFailure: { endpoint: "run-artifacts", http: { kind: "primary", remaining: 0 } },
  });
  expect(session.report()).not.toHaveProperty("http");
});

test.each([
  ["actions/runs/1/attempts/2", "run-attempt"],
  ["actions/runs/1", "run"],
  ["actions/workflows/harness-tests.yml/runs?branch=PRIVATE_MARKER", "workflow-runs"],
  ["actions/workflows/harness-tests.yml", "workflow"],
  ["actions/jobs/1", "job"],
  ["check-runs/1", "check-run"],
  ["check-runs/1/annotations?page=2", "check-annotations"],
  ["unknown/PRIVATE_MARKER", "unknown"],
])("failed endpoint %s projects only its kind", (path, endpoint) => {
  const session = collectionTransport(
    () => observedAt,
    () => ({ status: 403, body: Buffer.alloc(0) }),
  );
  expect(() => session.get(`repos/matchwire/matchwire/${path}`)).toThrow();
  expect(session.report().endpoint).toBe(endpoint);
  expect(JSON.stringify(session.report())).not.toContain("PRIVATE_MARKER");
});

test.each(["repos/other/PRIVATE_MARKER", "repos/matchwire/matchwire/../../PRIVATE_MARKER"])(
  "source rejection has no previous response facts: %s",
  (path) => {
    const send = vi.fn(() => ({
      status: 403,
      diagnosticHeaders: primaryHeaders,
      body: Buffer.alloc(0),
    }));
    const session = collectionTransport(() => observedAt, send);
    expect(() => session.get("repos/matchwire/matchwire")).toThrow();
    expect(() => session.get(path)).toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(session.report()).toMatchObject({
      reason: "source",
      endpoint: "unknown",
      status: "unknown",
      operation: "unknown",
      firstFailure: { http: { kind: "primary", remaining: 0 } },
    });
    expect(session.report()).not.toHaveProperty("http");
    expect(JSON.stringify(session.report())).not.toContain("PRIVATE_MARKER");
  },
);

test("prefetched responses keep one transferred body until its explicit release", async () => {
  await using request = collectionRequester();
  const tickets = Array.from({ length: 8 }, (_, i) =>
    request.prepare(`data:text/plain,body-${i}`, 5000, false),
  );
  let previous: Buffer | undefined;
  for (const [index, ticket] of tickets.entries()) {
    const result = ticket.take();
    if (previous) expect(previous.byteLength).toBe(0);
    expect(result.body.toString()).toBe(`body-${index}`);
    expect(result.body.buffer.byteLength).toBe(8388608);
    if (index < tickets.length - 1)
      expect(() => tickets[index + 1]?.take()).toThrow("transport-body-owned");
    expect(() => request.release(Buffer.from("foreign"))).toThrow("transport-body-owner");
    request.release(result.body);
    previous = result.body;
  }
  expect(tickets.every((ticket) => ticket.facts().started && ticket.facts().status === 200)).toBe(
    true,
  );
});

test("joining a stopped worker separates started responses from unsent reservations", async () => {
  await using request = collectionRequester();
  const tickets = Array.from({ length: 8 }, (_, i) =>
    request.prepare(`data:text/plain,body-${i}`, 5000, false),
  );
  const first = tickets[0]?.take();
  expect(first?.body.toString()).toBe("body-0");
  if (first) request.release(first.body);
  await request.close();
  expect(tickets.slice(4).every((ticket) => !ticket.facts().started)).toBe(true);
  expect(() => tickets[4]?.take()).toThrow("transport-closed");
});

test("all starts share the fixed network bound, including out-of-order headers and bodies", async () => {
  await using request = collectionRequester();
  const tickets = Array.from({ length: 8 }, (_, i) =>
    request.prepare(`data:text/plain,body-${i}`, 5000, false),
  );
  expect(tickets[3]?.headers().status).toBe(200);
  expect(() => tickets[4]?.headers()).toThrow("transport-network-owned");
  expect(() => tickets[4]?.take()).toThrow("transport-network-owned");
  expect(tickets[4]?.facts().started).toBe(false);
  const first = tickets[0]!.take();
  request.release(first.body);
  const next = tickets[4]!.take();
  expect(next.body.toString()).toBe("body-4");
  request.release(next.body);
  await request.close();
  expect(tickets.slice(5).every((ticket) => !ticket.facts().started)).toBe(true);
});

test("out-of-order large bodies share one backing region and reject only the oversized body", async () => {
  await using request = collectionRequester();
  const server = spawn(
    process.execPath,
    [
      "-e",
      `
    const http = require('node:http');
    const s = http.createServer((req, res) => {
      const size = Number(req.url.slice(1));
      res.writeHead(200); res.flushHeaders();
      setTimeout(() => res.end(Buffer.alloc(size, 97)), size === 8388607 ? 20 : 1);
    });
    s.listen(0, '127.0.0.1', () => process.stdout.write(String(s.address().port)));
  `,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    const [port] = await once(server.stdout!, "data");
    const base = `http://127.0.0.1:${String(port)}`;
    const tickets = [8388607, 8388608, 8388609].map((size) =>
      request.prepare(`${base}/${size}`, 5000, false),
    );
    expect(tickets[1]!.headers().status).toBe(200);
    for (const index of [1, 0]) {
      const result = tickets[index]!.take();
      expect(result.failure).toBeUndefined();
      expect(result.body.length).toBe(index === 1 ? 8388608 : 8388607);
      expect(result.body.buffer.byteLength).toBe(8388608);
      expect(result.body[0]).toBe(97);
      expect(result.body.at(-1)).toBe(97);
      request.release(result.body);
    }
    const oversized = tickets[2]!.take();
    expect(oversized).toMatchObject({ status: 200, failure: "oversized" });
    expect(oversized.body.length).toBe(0);
    request.release(oversized.body);
  } finally {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
});

test("queue wait keeps its absolute deadline while request timeout starts at dispatch", async () => {
  let now = 0;
  await using request = collectionRequester(4, () => now);
  // Dispatched at 0: their request deadline has to outlast the advance below.
  const first = Array.from({ length: 3 }, (_, i) =>
    request.prepare(`data:text/plain,${i}`, 20000, false),
  );
  const queued = request.prepare("data:text/plain,queued", 5000, false, 60000);
  const expired = request.prepare("data:text/plain,expired", 5000, false, 20);
  now = 6000;
  expect(queued.facts().started).toBe(false);
  const body = queued.take().body;
  expect(body.toString()).toBe("queued");
  request.release(body);
  expect(() => expired.take()).toThrow("transport-timeout");
  expect(expired.facts().started).toBe(false);
  for (const ticket of first) {
    const result = ticket.take();
    request.release(result.body);
  }
});

test("a failed BYOB body cannot poison the next already-started response", async () => {
  await using request = collectionRequester();
  const server = spawn(
    process.execPath,
    [
      "-e",
      `
    const http = require('node:http');
    const s = http.createServer((req, res) => {
      res.writeHead(200); res.flushHeaders();
      if (req.url === '/bad') {res.write('prefix');setTimeout(()=>res.destroy(),20);}
      else res.end('valid');
    });
    s.listen(0,'127.0.0.1',()=>process.stdout.write(String(s.address().port)));
  `,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    const [port] = await once(server.stdout!, "data");
    const first = request.prepare(`http://127.0.0.1:${String(port)}/bad`, 3000, false);
    const second = request.prepare(`http://127.0.0.1:${String(port)}/good`, 3000, false);
    const failed = first.take();
    expect(failed).toMatchObject({
      status: 200,
      failure: "network",
      error: [{ name: "TypeError" }, { name: "SocketError", code: "UND_ERR_SOCKET" }],
    });
    expect(failed.body.buffer.byteLength).toBe(8388608);
    request.release(failed.body);
    expect(second.facts().started).toBe(true);
    const valid = second.take();
    expect(valid.failure).toBeUndefined();
    expect(valid.body.toString()).toBe("valid");
    expect(valid.body.buffer.byteLength).toBe(8388608);
    request.release(valid.body);
  } finally {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
});

test("a connection dropped before any response names its exception on the worker and the tuple", async () => {
  const server = spawn(
    process.execPath,
    [
      "-e",
      `
    const http = require('node:http');
    const s = http.createServer((req) => req.socket.destroy());
    s.listen(0,'127.0.0.1',()=>process.stdout.write(String(s.address().port)));
  `,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    const [port] = await once(server.stdout!, "data");
    const url = `http://127.0.0.1:${String(port)}/log`;
    await using request = collectionRequester();
    const dropped = request.prepare(url, 3000, false).take();
    expect(dropped.status).toBeUndefined();
    expect(dropped).toMatchObject({
      failure: "network",
      error: [{ name: "TypeError" }, { name: "SocketError", code: "UND_ERR_SOCKET" }],
    });
    request.release(dropped.body);
    await using session = collectionTransport(Date.now, undefined, true);
    session.phase("publication");
    await expect(session.ownedRequest(url)).rejects.toMatchObject({
      reason: "network",
      error: dropped.error,
    });
    expect(session.report()).toMatchObject({
      reason: "network",
      operation: "log-redirect",
      status: "unknown",
      firstFailure: { reason: "network", status: "unknown", error: dropped.error },
      error: dropped.error,
      requests: 2,
      confirmedRequests: 0,
      retried: [
        {
          phase: "publication",
          operation: "log-redirect",
          endpoint: "redirect",
          error: dropped.error,
        },
      ],
    });
    expect(JSON.stringify(session.report())).not.toContain("127.0.0.1");
  } finally {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
});

test.each([2, 4] as const)(
  "the fixed width-%s control cannot start an extra response",
  async (width) => {
    await using request = collectionRequester(width);
    const tickets = Array.from({ length: width + 1 }, (_, i) =>
      request.prepare(`data:text/plain,${i}`, 5000, false),
    );
    expect(tickets[width - 1]!.headers().status).toBe(200);
    expect(() => tickets[width]!.headers()).toThrow("transport-network-owned");
    expect(tickets[width]!.facts().started).toBe(false);
  },
);

// The quota classification is the backend's own copy of the harness's
// `responseFailure` subset (quality-collection-transport.ts); each branch of
// the copy that the table above does not reach is pinned here.
const primaryWith = (patch: Record<string, string | null>) => {
  const headers: string[] = [];
  for (let i = 0; i < primaryHeaders.length; i += 2) {
    const name = primaryHeaders[i]!;
    const value = name in patch ? patch[name] : primaryHeaders[i + 1]!;
    if (value !== null && value !== undefined) headers.push(name, value);
  }
  return headers;
};
const failed = (status: number, headers: string[], body = "") => {
  const session = collectionTransport(
    () => observedAt,
    () => ({ status, diagnosticHeaders: headers, body: Buffer.from(body) }),
  );
  expect(() => session.get("repos/matchwire/matchwire")).toThrow();
  return session.report().http!;
};

test("an RFC 7231 UTC date in Retry-After is a retry bound like the seconds form", () => {
  const date = new Date(observedAt + 90000).toUTCString();
  expect(failed(403, primaryWith({ "retry-after": date }))).toMatchObject({
    kind: "primary",
    resetAt: observedAt + 60000,
    retryAfter: observedAt + 90000,
    retryAt: observedAt + 90000,
  });
});

test("a reset at or before the observation is no reset; a primary without one has no retry bound", () => {
  expect(
    failed(
      403,
      primaryWith({ "x-ratelimit-reset": String(observedAt / 1000), "retry-after": null }),
    ),
  ).toMatchObject({ kind: "primary", resetAt: null, retryAfter: null, retryAt: null });
  expect(
    failed(403, primaryWith({ "x-ratelimit-reset": null, "retry-after": null })),
  ).toMatchObject({
    kind: "primary",
    resetAt: null,
    retryAt: null,
  });
  expect(failed(403, primaryWith({ "x-ratelimit-reset": null }))).toMatchObject({
    kind: "primary",
    resetAt: null,
    retryAfter: observedAt + 120000,
    retryAt: null,
  });
});

test("a secondary limit needs the reset only when remaining is 0", () => {
  expect(failed(403, ["retry-after", "60"], secondaryBody)).toMatchObject({
    kind: "secondary",
    remaining: null,
    resetAt: null,
    retryAt: observedAt + 60000,
  });
  expect(
    failed(403, ["x-ratelimit-remaining", "7", "retry-after", "60"], secondaryBody),
  ).toMatchObject({ kind: "secondary", remaining: 7, retryAt: observedAt + 60000 });
  expect(
    failed(429, ["x-ratelimit-remaining", "0", "retry-after", "60"], secondaryBody),
  ).toMatchObject({ kind: "primary", remaining: 0, resetAt: null, retryAt: null });
  expect(
    failed(
      403,
      [
        "x-ratelimit-remaining",
        "0",
        "x-ratelimit-reset",
        String(observedAt / 1000 + 300),
        "retry-after",
        "60",
      ],
      secondaryBody,
    ),
  ).toMatchObject({ kind: "primary", retryAt: observedAt + 300000 });
});

const repository = "repos/matchwire/matchwire";
const answers =
  (
    ...list: {
      status?: number;
      failure?: string;
      location?: string;
      headers?: string[];
    }[]
  ) =>
  () => {
    const next = list.length > 1 ? list.shift()! : list[0]!;
    return {
      status: next.status,
      failure: next.failure,
      location: next.location ?? null,
      ...(next.failure
        ? {
            error: [{ name: "TypeError" }, { name: "Error", code: "ECONNRESET" }],
          }
        : {}),
      diagnosticHeaders: next.headers,
      body: Buffer.from(
        next.status === 200 ? '{"value":1}' : "PRIVATE_MARKER https://x/?t=PRIVATE_MARKER",
      ),
    };
  };

test.each([500, 502, 503, 504])(
  "A1: a metadata read answered %s once is re-read once and succeeds",
  (status) => {
    const send = vi.fn(answers({ status }, { status: 200 }));
    const session = collectionTransport(() => 0, send);
    session.phase("history");
    expect(session.get(repository)).toEqual({ value: 1 });
    const report = session.report();
    expect(report).toMatchObject({
      reason: "none",
      requests: 2,
      confirmedRequests: 2,
      counts: { "history:metadata": 2 },
    });
    expect(report.retried).toEqual([
      {
        phase: "history",
        operation: "metadata",
        endpoint: "repository",
        status,
      },
    ]);
    expect(report.firstFailure).toBeUndefined();
    expect(JSON.stringify(report)).not.toMatch(/PRIVATE_MARKER|https:|repos\//);
  },
);

test.each([
  ["artifact-redirect", "redirect", 503],
  ["artifact-api", "artifact-download", 502],
] as const)(
  "A2: an artifact download whose %s read fails once is re-read",
  (operation, endpoint, status) => {
    const api = operation === "artifact-api";
    let failed = false;
    const send = vi.fn((_url: string, _timeout: number, auth: boolean) => {
      if (auth === api && !failed) {
        failed = true;
        return { status, body: Buffer.from("PRIVATE_MARKER") };
      }
      return auth
        ? {
            status: 302,
            location: "https://signed.example/private",
            body: Buffer.alloc(0),
          }
        : { status: 200, body: Buffer.from("original") };
    });
    const session = collectionTransport(() => 0, send);
    expect(session.download(`${repository}/actions/artifacts/7/zip`).toString()).toBe("original");
    expect(send.mock.calls.map(([, , auth]) => auth)).toEqual(
      api ? [true, true, false] : [true, false, false],
    );
    const report = session.report();
    expect(report).toMatchObject({
      reason: "none",
      requests: 3,
      confirmedRequests: 3,
    });
    expect(report.retried).toEqual([{ phase: "current", operation, endpoint, status }]);
    expect(JSON.stringify(report)).not.toMatch(/PRIVATE_MARKER|signed\.example/);
  },
);

test("A3: a URL answered 503 twice fails on the second answer and is never re-read again", () => {
  const send = vi.fn(answers({ status: 503 }));
  const session = collectionTransport(() => 0, send);
  expect(() => session.get(repository)).toThrow("collection-incomplete");
  expect(send).toHaveBeenCalledTimes(2);
  expect(session.report()).toMatchObject({
    reason: "http",
    requests: 2,
    status: 503,
    firstFailure: { operation: "metadata", status: 503, reason: "http" },
    retried: [
      {
        phase: "current",
        operation: "metadata",
        endpoint: "repository",
        status: 503,
      },
    ],
  });
  expect(() => session.get(repository)).toThrow("collection-incomplete");
  expect(send).toHaveBeenCalledTimes(3);
  expect(session.report().retried).toHaveLength(1);
});

test("A5: a 503 that names Retry-After is not re-read and keeps its retry bound", () => {
  const send = vi.fn(answers({ status: 503, headers: ["retry-after", "120"] }));
  const session = collectionTransport(() => observedAt, send);
  expect(() => session.get(repository)).toThrow("collection-incomplete");
  expect(send).toHaveBeenCalledTimes(1);
  expect(session.report()).toMatchObject({
    reason: "http",
    requests: 1,
    status: 503,
    http: { retryAt: observedAt + 120000 },
  });
  expect(session.report()).not.toHaveProperty("retried");
});

test("A6: a 503 at the deadline or at the request budget is not re-read", () => {
  let now = 0;
  const late = vi.fn(() => {
    now = 120000;
    return { status: 503, body: Buffer.alloc(0) };
  });
  const expired = collectionTransport(() => now, late);
  expect(() => expired.get(repository)).toThrow("collection-incomplete");
  expect(late).toHaveBeenCalledTimes(1);
  expect(expired.report()).toMatchObject({ reason: "deadline", requests: 1 });
  expect(expired.report()).not.toHaveProperty("retried");

  let failing = false;
  const send = vi.fn(() =>
    failing ? { status: 503, body: Buffer.alloc(0) } : { status: 200, body: Buffer.from("{}") },
  );
  const spent = collectionTransport(() => 0, send);
  while (spent.report().requests < 1999) spent.get(repository);
  failing = true;
  expect(() => spent.get(`${repository}/actions/runs/1`)).toThrow("collection-incomplete");
  expect(send).toHaveBeenCalledTimes(2000);
  expect(spent.report()).toMatchObject({
    reason: "request-budget",
    requests: 2000,
    firstFailure: { operation: "metadata", status: 503 },
  });
  expect(spent.report()).not.toHaveProperty("retried");
});

test("A7: a synchronous read that saw no response is re-read once; a timeout or an oversized body is not", () => {
  const send = vi.fn(answers({ failure: "network" }, { status: 200 }));
  const session = collectionTransport(() => 0, send);
  expect(session.get(repository)).toEqual({ value: 1 });
  const report = session.report();
  expect(report).toMatchObject({
    reason: "none",
    requests: 2,
    confirmedRequests: 1,
    unknownRequests: 1,
  });
  expect(report.retried).toEqual([
    {
      phase: "current",
      operation: "metadata",
      endpoint: "repository",
      error: resetChain,
    },
  ]);
  expect(report.firstFailure).toBeUndefined();
  for (const failure of ["timeout", "oversized"]) {
    const once = vi.fn(answers({ failure }));
    const cut = collectionTransport(() => 0, once);
    expect(() => cut.get(repository)).toThrow("collection-incomplete");
    expect(once).toHaveBeenCalledTimes(1);
    expect(cut.report()).toMatchObject({ reason: failure, requests: 1 });
    expect(cut.report()).not.toHaveProperty("retried");
  }
  // A body cut after its status is an answered read: not re-read.
  const cutBody = vi.fn(answers({ status: 503, failure: "network" }));
  const answered = collectionTransport(() => 0, cutBody);
  expect(() => answered.get(repository)).toThrow("collection-incomplete");
  expect(cutBody).toHaveBeenCalledTimes(1);
  expect(answered.report()).not.toHaveProperty("retried");
});

test("A8: a streamed log read answered 503 once is re-read; Retry-After or a second 503 is final", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response("PRIVATE_MARKER", { status: 503 }))
    .mockResolvedValueOnce(new Response("log body"));
  vi.stubGlobal("fetch", fetch);
  const session = collectionTransport(() => 0);
  session.phase("publication");
  const response = await session.fetch(logUrl);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("log body");
  expect(fetch).toHaveBeenCalledTimes(2);
  const report = session.report();
  expect(report).toMatchObject({
    reason: "none",
    requests: 2,
    confirmedRequests: 2,
    counts: { "publication:log-api": 2 },
  });
  expect(report.retried).toEqual([
    {
      phase: "publication",
      operation: "log-api",
      endpoint: "job-log",
      status: 503,
    },
  ]);
  expect(JSON.stringify(report)).not.toMatch(/PRIVATE_MARKER|https:/);

  fetch
    .mockReset()
    .mockImplementation(
      async () => new Response(null, { status: 503, headers: { "retry-after": "5" } }),
    );
  const waiting = collectionTransport(() => 0);
  expect((await waiting.fetch(logUrl)).status).toBe(503);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(waiting.report()).not.toHaveProperty("retried");

  fetch.mockReset().mockImplementation(async () => new Response(null, { status: 503 }));
  const down = collectionTransport(() => 0);
  expect((await down.fetch(logUrl)).status).toBe(503);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(down.report()).toMatchObject({
    reason: "http",
    requests: 2,
    status: 503,
    retried: [{ operation: "log-api", endpoint: "job-log", status: 503 }],
  });
});
