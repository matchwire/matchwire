import { readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { fileURLToPath } from "node:url";
import { FETCH_REQUEST_CREATED } from "@matchwire/observability/fetch-breadcrumb-scope";
import { LANE_LATENCY_SPAN_NAME } from "@matchwire/observability/lane-latency";
import { SCRUB_FAILED_MESSAGE } from "@matchwire/observability/scrub-hooks";
import {
  captureFetchCallers,
  type EnvelopeSink,
  FETCH_CALLERS,
  type FetchCaller,
  startEnvelopeSink,
  startProbeChild,
  startProbePeer,
  THROWING_SCRUB_PREAMBLE,
} from "@matchwire/observability/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Loading instrument.mjs derives
 * `v<root version>` — the same string Sentry.init receives — and publishes it
 * to LANGFUSE_RELEASE for the LangfuseSpanProcessor's env fallback, without
 * overriding an explicitly set value.
 *
 * Each case imports the module with a fresh cache-busting query so the
 * top-level side effects re-run.
 */

const { version } = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
) as { version: string };

// What `instrument.mjs` imports, loaded here in the collect phase so no test
// body pays the first load of that graph (ADR-0178). The module itself is not
// loaded here: evaluating it writes the environment and starts Sentry.
await Promise.all([import("@matchwire/observability/scrub-hooks"), import("@sentry/node")]);

let caseId = 0;

async function loadInstrument(): Promise<void> {
  caseId += 1;
  await import(/* @vite-ignore */ `../instrument.mjs?testcase=${caseId}`);
}

beforeEach(() => {
  // Keep Sentry inert and start from a clean release slate; stubEnv records
  // originals so the module's direct process.env write is rolled back too.
  vi.stubEnv("SENTRY_DSN", undefined);
  vi.stubEnv("LANGFUSE_RELEASE", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("instrument.mjs release tagging", () => {
  // Each case's cache-busting dynamic import re-evaluates `instrument.mjs`
  // alone; the Sentry module graph it imports stays loaded in the process
  // (it is loaded once at the top of this file).
  it("sets LANGFUSE_RELEASE to v<root version> when unset (even without SENTRY_DSN)", async () => {
    await loadInstrument();
    expect(process.env.LANGFUSE_RELEASE).toBe(`v${version}`);
  });

  it("preserves an explicitly set LANGFUSE_RELEASE", async () => {
    vi.stubEnv("LANGFUSE_RELEASE", "v0.0.0-operator-set");
    await loadInstrument();
    expect(process.env.LANGFUSE_RELEASE).toBe("v0.0.0-operator-set");
  });
});

/**
 * What the backend's events carry, read off the wire. A child process loads
 * `instrument.mjs` the way the `CMD` of `apps/backend/Dockerfile` and the
 * start command in `railway/worker.json` do (`--import`), so the SDK
 * instruments the child's server and not the sink in this process.
 */
const BACKEND_ROOT = fileURLToPath(new URL("..", import.meta.url));
const MARKS = {
  body: "probe-body-mark",
  header: "probe-header-mark",
  cookie: "probe-cookie-mark",
  // The query of every URL the server receives, and of the calls it makes —
  // under a key no name-based SDK filter would hide.
  query: "probe-query-mark",
  called: "probe-called-mark",
  // The path of each call the server makes — through fetch, through node:http
  // given an options object (the shape web-push and the AWS client use), and
  // a redirect followed by hand, the hop and where it lands: the destination's
  // path, which only the rule for a call to another host removes.
  fetched: "probe-fetched-mark",
  options: "probe-options-mark",
  hop: "probe-hop-mark",
  landed: "probe-landed-mark",
  // URLs written into a log line: a place with no field name, which only the
  // shape rule reaches — a / word, and an absolute URL with credentials.
  logged: "probe-logged-mark",
  credential: "probe-credential-mark",
  // The argument of a statement that fails: a plain word, which no shape rule
  // reads, so only the cut of the failed statement's text removes it.
  argument: "probe-argument-mark",
  // An address-shaped value in the copy of a logged object a breadcrumb keeps
  // in its data.
  data: "probe-data-mark@example.test",
  // The secret segment of a path, in an invitation link written into a log
  // line: the web app's link, which a job that mails it would log.
  path: "probe-path-mark",
};

// The API's shape: a JSON parser, a route that captures by itself, a route
// that fails into the SDK's error handler — and, on the way out, a capture
// outside any request, where a worker's job runs. Each of the three calls a
// peer first — through fetch, through node:http given an
// options object, and through a redirect followed by hand (node:http comes in
// through require, the way express loads it; this init's breadcrumbs come off
// Node's diagnostics channel, which does not depend on the load order). What the last two report is a statement run
// through the application's own database client, whose connection string
// points at the peer — no database — so it fails the way the client fails it;
// the job's failure is logged first, in the job runner's own wording.
const PROBE_SERVER = `
import { createRequire } from "node:module";
import { getDb } from "@matchwire/db";
import * as Sentry from "@sentry/node";
import express from "express";
if (process.env.PROBE_BARE_INIT) Sentry.init({ dsn: process.env.SENTRY_DSN, skipOpenTelemetrySetup: true });
const { request } = createRequire(import.meta.url)("node:http");
const { hostname, port } = new URL(process.env.PROBE_PEER);
const failedStatement = () =>
  getDb()
    .query.persons.findFirst({ where: (person, { eq }) => eq(person.name, "${MARKS.argument}") })
    .then(() => new Error("the statement did not fail"), (error) => error);
const callPeer = async () => {
  console.log(
    "probe calls /seen/path?k=${MARKS.logged} and https://probe:${MARKS.credential}@seen.test/seen/path#${MARKS.logged}",
  );
  console.log("probe mailed https://app.test/org/invite/${MARKS.path} once");
  await fetch(process.env.PROBE_PEER + "/peer/${MARKS.fetched}?k=${MARKS.called}");
  await new Promise((done) =>
    request({ hostname, port, method: "POST", path: "/peer/${MARKS.options}" }, (r) => r.resume().once("end", done)).end(),
  );
  const hop = await fetch(process.env.PROBE_PEER + "/peer/${MARKS.hop}", {
    redirect: "manual",
    headers: { "x-probe-redirect": "/peer/${MARKS.landed}" },
  });
  await fetch(hop.headers.get("location"));
};
const app = express();
app.use(express.json());
app.get("/capture", async (_req, res) => {
  await callPeer();
  Sentry.captureException(new Error("probe capture"));
  res.sendStatus(202);
});
app.get("/throw", async (_req, _res, next) => {
  await callPeer();
  next(await failedStatement());
});
Sentry.setupExpressErrorHandler(app);
const server = app.listen(0, "127.0.0.1", () => console.log("PORT=" + server.address().port));
process.stdin.resume().once("end", async () => {
  await callPeer();
  const failed = await failedStatement();
  console.error(
    "[%s] %s: %s",
    "probe-worker",
    "ERROR",
    "Failed task 1 (probe_task, 1.00ms, attempt 1 of 25) with error '" + failed.message + "':\\n  " + failed.stack,
    { note: "${MARKS.data}" },
  );
  Sentry.captureException(failed);
  Sentry.captureException(new Error("probe outside a request"));
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

async function captureRequestSequence(init: "instrument" | "bare") {
  const sink = await startEnvelopeSink();
  const peer = await startProbePeer();
  try {
    const child = await startProbeChild({
      cwd: BACKEND_ROOT,
      nodeArgs: init === "instrument" ? ["--import", "./instrument.mjs"] : [],
      script: PROBE_SERVER,
      env: {
        SENTRY_DSN: sink.dsn,
        PROBE_PEER: peer.origin,
        DATABASE_URL: `${peer.origin.replace("http://", "postgres://probe@")}/probe`,
        ...(init === "bare" ? { PROBE_BARE_INIT: "1" } : {}),
      },
    });
    const origin = `http://127.0.0.1:${child.port}`;
    const query = `?k=${MARKS.query}`;
    // A header no allow-list knows and a cookie, on every request; the body on
    // the first, which no route answers.
    const marked = { "x-probe": MARKS.header, cookie: `probe=${MARKS.cookie}` };
    try {
      await fetch(`${origin}/no-such-route${query}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...marked },
        body: JSON.stringify({ field: MARKS.body }),
      });
      await fetch(`${origin}/capture${query}`, { headers: marked });
      await fetch(`${origin}/throw${query}`, { headers: marked });
    } finally {
      await child.finish();
    }
    return {
      wire: sink.raw().join("\n"),
      items: sink.items(),
      peer: peer.origin,
      calls: peer.received(),
    };
  } finally {
    await peer.close();
    await sink.close();
  }
}

// The headers a call to another host would carry the trace in; none of them
// is to leave this process (the `baggage` is the request's own, unverified).
const TRACE_HEADERS = ["sentry-trace", "baggage", "traceparent"];
const traceHeadersOf = (headers: IncomingHttpHeaders) =>
  Object.keys(headers).filter((name) => TRACE_HEADERS.includes(name));
/** The `sentry-` entries of a call's `baggage` header, by key without the prefix, values decoded. */
const sentryBaggageOf = ({ baggage }: IncomingHttpHeaders) =>
  Object.fromEntries(
    (Array.isArray(baggage) ? baggage.join(",") : (baggage ?? ""))
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.startsWith("sentry-"))
      .map((entry) => {
        const at = entry.indexOf("=");
        return [entry.slice("sentry-".length, at), decodeURIComponent(entry.slice(at + 1))];
      }),
  );

interface WirePayload {
  message?: string;
  tags?: Record<string, string>;
  release?: string;
  request?: {
    method?: string;
    url?: string;
    headers?: Record<string, string>;
    query_string?: unknown;
    cookies?: unknown;
    data?: unknown;
  };
  breadcrumbs?: {
    message?: string;
    data?: { url?: string; "http.method"?: string; arguments?: unknown[] };
  }[];
  exception?: {
    values?: { type?: string; value?: string; mechanism?: { type?: string; handled?: boolean } }[];
  };
  extra?: Record<string, unknown>;
}

/** The request headers the scrubber's allow-list keeps (ADR-0020). */
const KEPT_HEADERS = [
  "accept",
  "accept-language",
  "content-length",
  "content-type",
  "host",
  "user-agent",
];
const firstValueOf = ({ exception }: WirePayload) => exception?.values?.[0]?.value;

// This file's first child, started here in the collect phase, where no test
// timeout runs: a child is its own process and opens every file of its graph
// itself, whatever this worker has loaded (ADR-0178). The first body below
// inspects the result; a failure is held and raised there, never at collect.
const FIRST_REQUEST_SEQUENCE = await captureRequestSequence("instrument").then(
  (sent) => () => sent,
  (error: unknown) => () => {
    throw error;
  },
);

describe("instrument.mjs request-derived event content", () => {
  it("sends each request's event with its own request reduced to the allow-list, a job's with none, and no request-derived marker", () => {
    const { wire, items, peer, calls: peerCalls } = FIRST_REQUEST_SEQUENCE();

    // No call this process made carried a trace header — and the calls are
    // there: the fetch of each route and of the job's report.
    expect(peerCalls.filter(({ path }) => path.includes(MARKS.fetched))).toHaveLength(3);
    for (const { headers } of peerCalls) expect(traceHeadersOf(headers)).toEqual([]);

    const events = items
      .filter(({ type }) => type === "event")
      .map(({ payload }) => payload as WirePayload);
    expect(events.length).toBeGreaterThanOrEqual(4);
    // The two routes' events each carry the request that raised them — the
    // method, the URL as scheme, host and path, and header names off the
    // list — and nothing the request carried besides: no query, no cookie, no
    // header outside the list, no body.
    const requested = events.filter(({ request }) => request !== undefined);
    expect(
      requested.map(({ request }) => request?.url?.replace(/^http:\/\/[^/]+/, "")).sort(),
    ).toEqual(["/capture", "/throw"]);
    for (const { request } of requested) {
      expect(request?.method).toBe("GET");
      expect(request?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/(capture|throw)$/);
      expect(Object.keys(request?.headers ?? {})).not.toHaveLength(0);
      for (const name of Object.keys(request?.headers ?? {})) expect(KEPT_HEADERS).toContain(name);
      expect(request).not.toHaveProperty("query_string");
      expect(request).not.toHaveProperty("cookies");
      expect(request).not.toHaveProperty("data");
    }
    // The job's reports, raised outside any request, carry no request at all —
    // not the first request's, which a process-wide scope would have kept.
    const outside = events
      .filter(({ request }) => request === undefined)
      .flatMap(({ exception }) => exception?.values?.map(({ value }) => value) ?? []);
    expect(outside).toContain("probe outside a request");
    expect(outside).toContainEqual(expect.stringMatching(/^Failed query: /));
    // Not vacuous: the calls to the peer are on the events — the fetch, the
    // node:http request, the redirect's hop and its landing — each as the
    // peer's origin and nothing of its path, and none with a path.
    const crumbs = events.flatMap(({ breadcrumbs }) => breadcrumbs ?? []);
    const calls = crumbs.filter(
      ({ data }) => data?.url === peer && data["http.method"] !== undefined,
    );
    expect(calls.length).toBeGreaterThanOrEqual(4);
    expect(crumbs.filter(({ data }) => data?.url?.startsWith(`${peer}/`))).toEqual([]);
    // And so is the log line that held a link with a secret in its path, the
    // link reading as its route's pattern.
    expect(
      crumbs.some(
        ({ message }) => message === "probe mailed https://app.test/org/invite/:token once",
      ),
    ).toBe(true);
    // Nor is the failed statement: the route's and the job's are both there,
    // each whole up to the argument label, and so is the job's log line — in
    // the breadcrumb's message and, piece by piece, in its data.
    const failedValue = /^Failed query: select .+ from "persons" .+\nparams: \[REDACTED\]$/s;
    const values = events.flatMap(({ exception }) => exception?.values ?? []);
    expect(values.filter(({ value }) => failedValue.test(value ?? ""))).toHaveLength(2);
    const logged = crumbs.find(({ message }) => message?.includes("Failed task 1 "));
    expect(logged?.message).toMatch(
      /^\[probe-worker\] ERROR: Failed task 1 .+ with error 'Failed query: select .+\nparams: \[REDACTED\]$/s,
    );
    expect(logged?.data?.arguments).toEqual([
      "[%s] %s: %s",
      "probe-worker",
      "ERROR",
      expect.stringMatching(/^Failed task 1 .+ 'Failed query: select .+\nparams: \[REDACTED\]$/s),
      { note: "[REDACTED]" },
    ]);
    for (const mark of Object.values(MARKS)) expect(wire).not.toContain(mark);
  });

  // Sensitivity control: the same init without our settings — no context
  // manager seated — attaches the FIRST request to the events later requests
  // and the job raise. If this goes red, an SDK default moved and the test
  // above may be looking at nothing.
  it("control: a bare init carries the first request's markers on later events", async () => {
    const { items, calls: peerCalls } = await captureRequestSequence("bare");

    const outside = items
      .filter(({ type }) => type === "event")
      .map(({ payload }) => JSON.stringify(payload))
      .find((payload) => payload.includes("probe outside a request"));
    for (const mark of Object.values(MARKS)) expect(outside).toContain(mark);
    // And its fetch of the peer carries this init's own values in the
    // `baggage` — with no context manager there is no request trace to
    // continue, and the values still go to the other host.
    const fetched = peerCalls.find(({ path }) => path.includes(MARKS.fetched));
    expect(fetched?.headers["sentry-trace"]).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}(-[01])?$/);
    expect(sentryBaggageOf(fetched?.headers ?? {})).toMatchObject({ public_key: "probe" });
  });
});

/**
 * What the header of the backend's envelopes carries when the request brings a
 * trace along — `sentry-trace` and `baggage`, which anyone can write — in the
 * shape production runs: the context manager `instrument.mjs` seats carries
 * the request's trace to the handler, and with it the SDK's copy of every
 * `sentry-` key of the baggage into the header's trace record, whether or not
 * `startObservability()` (src/server.ts, src/worker.ts) finds a trace backend
 * configured. In the OTLP form the exporter points at the peer.
 */
const SENT_TRACE_ID = "0123456789abcdef0123456789abcdef";
const SENT_SPAN_ID = "fedcba9876543210";
const OWN_ENVIRONMENT = "probe-environment";
const BAGGAGE_MARKS = {
  environment: "probe-environment-mark",
  release: "probe-release-mark",
  transaction: "probe-transaction-mark",
  user_segment: "probe-segment-mark",
  public_key: "probe-key-mark",
  org_id: "probe-org-mark",
  sample_rate: "probe-rate-mark",
  sampled: "probe-sampled-mark",
  bogus: "probe-bogus-mark",
  quote_key: '"><b>probe-quote-mark',
};
const MARKED_BAGGAGE = Object.entries({ ...BAGGAGE_MARKS, trace_id: SENT_TRACE_ID })
  .map(([key, value]) => `sentry-${key}=${value}`)
  .join(",");

// Each route calls the peer once through each transport — fetch and node:http
// — under its own path, reading each answer to its end, before it reports.
const PROBE_TRACED_SERVER = `
import { createRequire } from "node:module";
import { startObservability } from "@matchwire/observability";
import * as Sentry from "@sentry/node";
import express from "express";
if (process.env.PROBE_BARE_INIT) Sentry.init({ dsn: process.env.SENTRY_DSN, skipOpenTelemetrySetup: true });
startObservability();
const { get } = createRequire(import.meta.url)("node:http");
const peer = process.env.PROBE_PEER + "/out";
const callPeer = async (path) => {
  await (await fetch(peer + "/fetch" + path)).text();
  await new Promise((done) => get(peer + "/http" + path, (r) => r.resume().once("end", done)));
};
const app = express();
app.get("/capture", async (req, res) => {
  await callPeer(req.path);
  Sentry.captureException(new Error("probe capture"));
  res.sendStatus(202);
});
app.get("/throw", async (req, _res, next) => {
  await callPeer(req.path);
  next(new Error("probe throw"));
});
Sentry.setupExpressErrorHandler(app);
const server = app.listen(0, "127.0.0.1", () => console.log("PORT=" + server.address().port));
process.stdin.resume().once("end", async () => {
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

async function captureTracedRequests(init: "instrument" | "bare", backend: "none" | "otlp") {
  const sink = await startEnvelopeSink();
  const peer = await startProbePeer();
  try {
    const child = await startProbeChild({
      cwd: BACKEND_ROOT,
      nodeArgs: init === "instrument" ? ["--import", "./instrument.mjs"] : [],
      script: PROBE_TRACED_SERVER,
      env: {
        SENTRY_DSN: sink.dsn,
        SENTRY_ENVIRONMENT: OWN_ENVIRONMENT,
        PROBE_PEER: peer.origin,
        ...(backend === "otlp" ? { OTEL_EXPORTER_OTLP_ENDPOINT: peer.origin } : {}),
        ...(init === "bare" ? { PROBE_BARE_INIT: "1" } : {}),
      },
    });
    const origin = `http://127.0.0.1:${child.port}`;
    const headers = {
      "sentry-trace": `${SENT_TRACE_ID}-${SENT_SPAN_ID}-1`,
      baggage: MARKED_BAGGAGE,
    };
    try {
      await fetch(`${origin}/capture`, { headers });
      await fetch(`${origin}/throw`, { headers });
    } finally {
      await child.finish();
    }
    return { wire: sink.raw().join("\n"), envelopes: sink.envelopes(), received: peer.received() };
  } finally {
    await peer.close();
    await sink.close();
  }
}
// The peer is the exporter's endpoint too: its own posts, under the OTLP
// traces path, are not the handler's calls.
const EXPORTER_PATH = "/v1/traces";
const TRACED_PATHS = ["/capture", "/throw"];

interface TracedPayload {
  exception?: { values?: { value?: string }[] };
  contexts?: { trace?: { trace_id?: string; parent_span_id?: string } };
}
/** The error events, each with the trace record of the header it travelled under. */
function errorsOf(envelopes: ReturnType<EnvelopeSink["envelopes"]>) {
  return envelopes.flatMap(({ header, items }) =>
    items
      .filter(({ type }) => type === "event")
      .map((item) => ({
        trace: header.trace as Record<string, unknown>,
        payload: item.payload as TracedPayload,
      })),
  );
}
const RATE = expect.stringMatching(/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/);

describe("instrument.mjs envelope header trace", () => {
  it.each(["none", "otlp"] as const)(
    "with trace backend %s: writes its own release, environment and key and the closed-shape values, never the request's baggage",
    async (backend) => {
      const { wire, envelopes, received } = await captureTracedRequests("instrument", backend);

      // What left for the other host: each route's two calls, one per
      // transport, and not one of them — nor one of the exporter's own posts
      // — carrying a trace header.
      const calls = received.filter(({ path }) => !path.startsWith(EXPORTER_PATH));
      expect(calls.map(({ path }) => path).sort()).toEqual(
        TRACED_PATHS.flatMap((path) => [`/out/fetch${path}`, `/out/http${path}`]).sort(),
      );
      for (const { headers } of received) expect(traceHeadersOf(headers)).toEqual([]);

      const errors = errorsOf(envelopes);
      // Both routes' errors, the one captured by hand and the one the error
      // handler took, each linked to the span the request's header named.
      expect(errors.map(({ payload }) => payload.exception?.values?.[0]?.value).sort()).toEqual([
        "probe capture",
        "probe throw",
      ]);
      for (const { trace, payload } of errors) {
        expect(trace).toEqual({
          environment: OWN_ENVIRONMENT,
          release: `v${version}`,
          public_key: "probe",
          trace_id: SENT_TRACE_ID,
          sample_rand: RATE,
        });
        expect(payload.contexts?.trace?.trace_id).toBe(SENT_TRACE_ID);
        expect(payload.contexts?.trace?.parent_span_id).toBe(SENT_SPAN_ID);
      }
      for (const mark of Object.values(BAGGAGE_MARKS)) expect(wire).not.toContain(mark);
    },
  );

  // Sensitivity control: the same init without our settings, under the
  // context manager `startObservability()` seats when a trace backend is
  // configured and no one sat first, writes every `sentry-` field of the
  // baggage into the header. If this goes red, an SDK default moved and the
  // test above may be looking at nothing.
  it("control: a bare init writes every baggage mark into the header", async () => {
    const { envelopes, received } = await captureTracedRequests("bare", "otlp");

    const errors = errorsOf(envelopes);
    expect(errors).toHaveLength(2);
    for (const { trace } of errors) {
      expect(trace).toEqual({ ...BAGGAGE_MARKS, trace_id: SENT_TRACE_ID, sample_rand: RATE });
    }
    // And its fetch of the other host carries the request's `baggage` whole,
    // every `sentry-` key as sent. The fetch only: node:http was loaded
    // before this init and is not instrumented.
    const fetched = received.find(({ path }) => path === "/out/fetch/capture");
    expect(fetched?.headers["sentry-trace"]).toMatch(new RegExp(`^${SENT_TRACE_ID}-`));
    expect(sentryBaggageOf(fetched?.headers ?? {})).toEqual({
      ...BAGGAGE_MARKS,
      trace_id: SENT_TRACE_ID,
      sample_rand: RATE,
    });
  });
});

/**
 * What two requests handled at once leave, in the shape production runs: the
 * context manager `instrument.mjs` seats forks each request's scope, so the
 * error one raises carries its own tag and its own log line, the trace of its
 * own `sentry-trace` header, and nothing of the other's — with no trace
 * backend, with Langfuse and with an OTLP endpoint alike, since the seat does
 * not depend on `startObservability()` finding one. The same child starts
 * nested spans on the package's tracer and records a lane latency, so the
 * trace backend's wire shows what leaves: those spans and nothing of a request
 * or an HTTP span, this init starting no transaction. Two reports raised
 * outside any request, where a worker's jobs run, carry no request's tag; what
 * keeps one job's event apart from another's is the worker's own fork, held
 * by `worker-job-scope.integration.test.ts`.
 */
const OVERLAP_MARKS = {
  // Of the request the server receives: the path, its query, a cookie and a
  // header no allow-list knows — on the request that starts the spans.
  path: "probe-overlap-path-mark",
  query: "probe-overlap-query-mark",
  cookie: "probe-overlap-cookie-mark",
  header: "probe-overlap-header-mark",
  // Of each request's `baggage`: a key the SDK would copy into the header.
  baggage: "probe-overlap-baggage-mark",
};
const OVERLAP_SPANS = { outer: "probe-overlap-span-outer", inner: "probe-overlap-span-inner" };
const OVERLAP_TRACES = {
  slow: { traceId: "1111111111111111aaaaaaaaaaaaaaaa", spanId: "1111aaaa1111aaaa" },
  fast: { traceId: "2222222222222222bbbbbbbbbbbbbbbb", spanId: "2222bbbb2222bbbb" },
};
// The two handlers wait for each other: the slow one sets its tag and writes
// its line, the fast one does the same once the slow one has, and the slow one
// raises one turn after both have — so with no isolation the fast request is
// always the last writer of the shared scope, whichever arrived first. The
// span request starts a span on the package's tracer, awaits inside it,
// starts a child, and records a lane. Two jobs overlap the same way once
// stdin ends.
const PROBE_OVERLAP_SERVER = `
import { createRequire } from "node:module";
import { shutdownObservability, startObservability, telemetrySettings } from "@matchwire/observability";
import { recordLaneLatency } from "@matchwire/observability/lane-latency";
import * as Sentry from "@sentry/node";
if (process.env.PROBE_BARE_INIT) Sentry.init({ dsn: process.env.SENTRY_DSN, skipOpenTelemetrySetup: true });
startObservability();
const { createServer } = createRequire(import.meta.url)("node:http");
const arrived = { slow: Promise.withResolvers(), fast: Promise.withResolvers() };
const tracer = telemetrySettings("probe-overlap").tracer;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://probe");
  if (url.pathname.endsWith("-request")) {
    const who = url.pathname.includes("slow") ? "slow" : "fast";
    if (who === "fast") await arrived.slow.promise;
    Sentry.getIsolationScope().setTag("who", who);
    console.log("probe-crumb-" + who);
    arrived[who].resolve();
    if (who === "slow") {
      await arrived.fast.promise;
      await new Promise((done) => setImmediate(done));
      Sentry.captureException(new Error("raised in slow"));
    }
    res.end("ok");
    return;
  }
  await tracer.startActiveSpan("${OVERLAP_SPANS.outer}", async (outer) => {
    await new Promise((done) => setImmediate(done));
    tracer.startActiveSpan("${OVERLAP_SPANS.inner}", (inner) => inner.end());
    outer.end();
  });
  recordLaneLatency("slot_proposal_to_response", {
    eventAt: new Date(Date.now() - 1234),
    outcomeAt: new Date(),
  });
  res.end("ok");
});
server.listen(0, "127.0.0.1", () => console.log("PORT=" + server.address().port));
const job = async (n) => {
  console.log("probe-crumb-job-" + n);
  await new Promise((done) => setImmediate(done));
  Sentry.captureException(new Error("raised in job " + n));
};
process.stdin.resume().once("end", async () => {
  await Promise.all([job(1), job(2)]);
  await Sentry.flush(10_000);
  await shutdownObservability();
  process.exit(0);
});
`;

type OverlapBackend = "none" | "langfuse" | "otlp";
const OVERLAP_TRACE_PATH = { langfuse: "/api/public/otel/v1/traces", otlp: "/v1/traces" };
const overlapBackendEnv = (backend: OverlapBackend, traces: string): Record<string, string> =>
  backend === "otlp"
    ? { OTEL_EXPORTER_OTLP_ENDPOINT: traces }
    : backend === "langfuse"
      ? {
          LANGFUSE_PUBLIC_KEY: "pk-lf-probe",
          LANGFUSE_SECRET_KEY: "sk-lf-probe",
          LANGFUSE_BASE_URL: traces,
        }
      : {};
const traceHeadersFor = (who: keyof typeof OVERLAP_TRACES) => ({
  "sentry-trace": `${OVERLAP_TRACES[who].traceId}-${OVERLAP_TRACES[who].spanId}-1`,
  baggage: `sentry-trace_id=${OVERLAP_TRACES[who].traceId},sentry-environment=${OVERLAP_MARKS.baggage},sentry-release=${OVERLAP_MARKS.baggage}`,
});

interface OverlapPayload extends WirePayload {
  contexts?: { trace?: { trace_id?: string; parent_span_id?: string } };
}

async function captureOverlappingRequests(init: "instrument" | "bare", backend: OverlapBackend) {
  const sink = await startEnvelopeSink();
  const traces = await startProbePeer();
  try {
    const child = await startProbeChild({
      cwd: BACKEND_ROOT,
      nodeArgs: init === "instrument" ? ["--import", "./instrument.mjs"] : [],
      script: PROBE_OVERLAP_SERVER,
      env: {
        SENTRY_DSN: sink.dsn,
        SENTRY_ENVIRONMENT: OWN_ENVIRONMENT,
        ...overlapBackendEnv(backend, traces.origin),
        ...(init === "bare" ? { PROBE_BARE_INIT: "1" } : {}),
      },
    });
    const origin = `http://127.0.0.1:${child.port}`;
    try {
      await Promise.all([
        fetch(`${origin}/slow-request`, { headers: traceHeadersFor("slow") }),
        fetch(`${origin}/fast-request`, { headers: traceHeadersFor("fast") }),
      ]);
      await fetch(`${origin}/span/${OVERLAP_MARKS.path}?k=${OVERLAP_MARKS.query}`, {
        headers: { cookie: `probe=${OVERLAP_MARKS.cookie}`, "x-probe": OVERLAP_MARKS.header },
      });
    } finally {
      await child.finish();
    }
    const exports = traces.received().filter(({ method }) => method === "POST");
    const envelopes = sink.envelopes();
    return {
      wire: sink.raw().join("\n"),
      events: envelopes.flatMap(({ header, items }) =>
        items
          .filter(({ type }) => type === "event")
          .map((item) => ({
            trace: header.trace as Record<string, unknown>,
            payload: item.payload as OverlapPayload,
          })),
      ),
      transactions: sink.items().filter(({ type }) => type === "transaction"),
      exportPaths: [...new Set(exports.map(({ path }) => path))],
      exported: exports.map(({ body }) => body).join("\n"),
    };
  } finally {
    await traces.close();
    await sink.close();
  }
}
const crumbsOf = ({ breadcrumbs }: WirePayload) =>
  (breadcrumbs ?? [])
    .map(({ message }) => message)
    .filter((line) => line?.startsWith("probe-crumb-"));

describe("instrument.mjs with two requests in flight", () => {
  describe.each(["none", "langfuse", "otlp"] as const)("trace backend %s", (backend) => {
    it("keeps each request's tag, log line and trace on its own event, a job's event free of them, and starts no transaction", async () => {
      const { wire, events, transactions, exportPaths, exported } =
        await captureOverlappingRequests("instrument", backend);

      // The slow request's error: its tag, its one line, the trace its own
      // header named — and the envelope header's record rebuilt from this
      // init's values, nothing of either request's baggage.
      const slow = events.find(({ payload }) => firstValueOf(payload) === "raised in slow");
      expect(slow?.payload.tags?.who).toBe("slow");
      expect(crumbsOf(slow?.payload ?? {})).toEqual(["probe-crumb-slow"]);
      expect(slow?.payload.request?.url).toMatch(/\/slow-request$/);
      expect(slow?.payload.contexts?.trace?.trace_id).toBe(OVERLAP_TRACES.slow.traceId);
      expect(slow?.payload.contexts?.trace?.parent_span_id).toBe(OVERLAP_TRACES.slow.spanId);
      expect(slow?.trace).toEqual({
        environment: OWN_ENVIRONMENT,
        release: `v${version}`,
        public_key: "probe",
        trace_id: OVERLAP_TRACES.slow.traceId,
        sample_rand: RATE,
      });
      // The jobs' reports: no request's tag and no request.
      const jobs = events.filter(({ payload }) =>
        firstValueOf(payload)?.startsWith("raised in job"),
      );
      expect(jobs).toHaveLength(2);
      for (const { payload } of jobs) {
        expect(payload.tags ?? {}).not.toHaveProperty("who");
        expect(payload).not.toHaveProperty("request");
      }
      expect(transactions).toEqual([]);
      expect(wire).not.toContain(OVERLAP_MARKS.baggage);

      // The trace backend: the spans the child started on the package's tracer
      // and the lane record, and nothing of a request — not its path, query,
      // cookie or header, and no HTTP span. With no backend, nothing at all.
      if (backend === "none") {
        expect(exportPaths).toEqual([]);
        return;
      }
      expect(exportPaths).toEqual([OVERLAP_TRACE_PATH[backend]]);
      for (const name of Object.values(OVERLAP_SPANS)) expect(exported).toContain(name);
      expect(exported).toContain(LANE_LATENCY_SPAN_NAME);
      for (const mark of Object.values(OVERLAP_MARKS)) expect(exported).not.toContain(mark);
      expect(exported).not.toContain("http.");
      expect(exported).not.toContain("/span");
    });

    // Sensitivity control: a bare init, which seats no context manager, lets
    // the slow request's error carry the fast one's tag and both lines. If this
    // goes red, an SDK default moved and the test above may be looking at
    // nothing.
    it("control: a bare init puts the other request's tag and line on the error", async () => {
      const { events } = await captureOverlappingRequests("bare", backend);

      const slow = events.find(({ payload }) => firstValueOf(payload) === "raised in slow");
      expect(slow?.payload.tags?.who).toBe("fast");
      expect(crumbsOf(slow?.payload ?? {}).sort()).toEqual([
        "probe-crumb-fast",
        "probe-crumb-slow",
      ]);
    });
  });
});

/**
 * What leaves when the scrub itself throws. The preamble swaps the built
 * scrubber for one that throws on the mark (a loader hook — the scrubber has no
 * input left that makes it throw). The child puts the mark where the SDK's own
 * substitute event would carry it — a logged line, which becomes a breadcrumb,
 * and extra — and captures an error.
 */
const SCRUB_MARK = "probe-scrub-fail-mark";
const PROBE_SCRUB_FAILURE = `
import { createServer } from "node:http";
import { scrubSentryEvent } from "@matchwire/observability/scrub";
import * as Sentry from "@sentry/node";
if (process.env.PROBE_DIRECT_INIT) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    skipOpenTelemetrySetup: true,
    beforeSend: (event) => scrubSentryEvent(event),
  });
}
const server = createServer((_req, res) => res.end("ok"));
server.listen(0, "127.0.0.1", () => console.log("PORT=" + server.address().port));
process.stdin.resume().once("end", async () => {
  console.log("probe noted ${SCRUB_MARK}");
  Sentry.captureException(new Error("probe scrub failure"), { extra: { note: "${SCRUB_MARK}" } });
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

async function captureFailure(
  init: "instrument" | "direct",
  script: string,
  // With a mark, the preamble swaps the built scrubber for one that throws on it.
  scrubThrowsOn?: string,
) {
  const sink = await startEnvelopeSink();
  try {
    const child = await startProbeChild({
      cwd: BACKEND_ROOT,
      nodeArgs: [
        ...(scrubThrowsOn === undefined ? [] : ["--import", THROWING_SCRUB_PREAMBLE]),
        ...(init === "instrument" ? ["--import", "./instrument.mjs"] : []),
      ],
      script,
      env: {
        SENTRY_DSN: sink.dsn,
        ...(scrubThrowsOn === undefined ? {} : { PROBE_SCRUB_THROW_MARK: scrubThrowsOn }),
        ...(init === "direct" ? { PROBE_DIRECT_INIT: "1" } : {}),
      },
    });
    await child.finish();
    return { wire: sink.raw().join("\n"), items: sink.items() };
  } finally {
    await sink.close();
  }
}
const captureScrubFailure = (init: "instrument" | "direct") =>
  captureFailure(init, PROBE_SCRUB_FAILURE, SCRUB_MARK);

describe("instrument.mjs when the scrub throws", () => {
  it("sends no event carrying the marker, only the report of constants", async () => {
    const { wire, items } = await captureScrubFailure("instrument");

    const events = items
      .filter(({ type }) => type === "event")
      .map(({ payload }) => payload as WirePayload);
    const reports = events.filter(({ message }) => message === SCRUB_FAILED_MESSAGE);
    expect(reports.length).toBeGreaterThanOrEqual(1);
    for (const report of reports) {
      expect(report.tags).toEqual({
        scrub_hook: expect.stringMatching(/^(beforeSend|beforeSendTransaction|beforeEnvelope)$/),
        scrub_error: "RangeError",
      });
      expect(report.release).toBe(`v${version}`);
      expect(report).not.toHaveProperty("breadcrumbs");
      expect(report).not.toHaveProperty("extra");
    }
    // Nothing but the reports left: the SDK's substitute event is not there.
    expect(events).toEqual(reports);
    expect(wire).not.toContain(SCRUB_MARK);
  });

  // Sensitivity control: the scrubber wired to `beforeSend` directly, with no
  // guard, lets the SDK send its substitute for the dropped event — which
  // carries the scope's breadcrumbs unscrubbed. If this goes red, the SDK's
  // behaviour moved and the test above may be looking at nothing.
  it("control: the scrubber on beforeSend by itself lets an event carry the marker", async () => {
    const { items } = await captureScrubFailure("direct");

    const events = items
      .filter(({ type }) => type === "event")
      .map(({ payload }) => JSON.stringify(payload));
    expect(events.some((event) => event.includes(SCRUB_MARK))).toBe(true);
  });
});

/**
 * What leaves when the SDK's own processing of an event throws, outside the
 * hooks: an event processor that throws on the captured event. The SDK sends
 * the thrown value as a substitute event that skips `beforeSend`; the mark —
 * address-shaped, which the scrub replaces wherever it reads — sits in a
 * logged line (a breadcrumb), in the scope's extra and in the thrown value's
 * message: the substitute carries the scope's data, not the capture's own.
 */
const INTERNAL_MARK = "probe-internal-mark@example.test";
const PROBE_PROCESSOR_FAILURE = `
import { createServer } from "node:http";
import { scrubSentryEvent } from "@matchwire/observability/scrub";
import * as Sentry from "@sentry/node";
if (process.env.PROBE_DIRECT_INIT) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    skipOpenTelemetrySetup: true,
    beforeSend: (event) => scrubSentryEvent(event),
  });
}
Sentry.addEventProcessor((event) => {
  if (event.type === undefined && JSON.stringify(event).includes("${INTERNAL_MARK}")) {
    throw new TypeError("probe processor failed on ${INTERNAL_MARK}");
  }
  return event;
});
const server = createServer((_req, res) => res.end("ok"));
server.listen(0, "127.0.0.1", () => console.log("PORT=" + server.address().port));
process.stdin.resume().once("end", async () => {
  console.log("probe noted ${INTERNAL_MARK}");
  Sentry.setExtra("note", "${INTERNAL_MARK}");
  Sentry.captureException(new Error("probe processor failure"));
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

const isInternal = ({ mechanism }: { mechanism?: { type?: string; handled?: boolean } }) =>
  mechanism?.type === "internal" && mechanism.handled === false;
const substitutesOf = (items: ReturnType<EnvelopeSink["items"]>) =>
  items
    .filter(({ type }) => type === "event")
    .map(({ payload }) => payload as WirePayload)
    .filter(({ exception }) => exception?.values?.some(isInternal));

describe("instrument.mjs when the SDK's own event processing throws", () => {
  it("sends the SDK's substitute event scrubbed as every event is", async () => {
    const { wire, items } = await captureFailure("instrument", PROBE_PROCESSOR_FAILURE);

    const substitutes = substitutesOf(items);
    expect(substitutes.length).toBeGreaterThanOrEqual(1);
    for (const event of substitutes) {
      expect(event.exception?.values?.find(isInternal)).toMatchObject({
        type: "TypeError",
        value: "probe processor failed on [REDACTED]",
      });
      expect(event.breadcrumbs?.map(({ message }) => message)).toContain("probe noted [REDACTED]");
      expect(event.extra?.note).toBe("[REDACTED]");
    }
    expect(wire).not.toContain("probe-internal-mark");
  });

  // Sensitivity control: the scrubber on `beforeSend` by itself, with no
  // envelope exit, lets the substitute event carry the mark out. If this goes
  // red, the SDK's behaviour moved and the test above may be looking at nothing.
  it("control: the scrubber on beforeSend by itself lets the substitute event carry the marker", async () => {
    const { items } = await captureFailure("direct", PROBE_PROCESSOR_FAILURE);

    const substitutes = substitutesOf(items);
    expect(substitutes.length).toBeGreaterThanOrEqual(1);
    expect(substitutes.some((event) => JSON.stringify(event).includes(INTERNAL_MARK))).toBe(true);
  });
});

/**
 * Whose event carries the record of a `fetch` call made over a connection
 * another caller opened (ADR-0020). `captureFetchCallers` runs the callers —
 * requests a, b and c and one call outside any request, each calling one peer
 * once with a method of its own — and the peer says which connection each
 * call arrived on. The SDK adds the record as the response arrives, on the
 * scope of whoever opened the connection; the init's `beforeBreadcrumb` puts
 * it on the scope of the one that made the call.
 */
const SUBSCRIBERS_PROBE = `
import { channel } from "node:diagnostics_channel";
console.log("PORT=" + Number(channel("${FETCH_REQUEST_CREATED}").hasSubscribers));
process.stdin.resume().once("end", () => process.exit(0));
`;

describe("instrument.mjs fetch records", () => {
  it("puts each caller's one record on its own event, scheme and host only, over one shared connection", async () => {
    const { origin, connections, records } = await captureFetchCallers({
      cwd: BACKEND_ROOT,
      nodeArgs: ["--import", "./instrument.mjs"],
      sdk: "@sentry/node",
    });

    // The premise: every call after the first arrived on the first's connection.
    expect(Object.keys(connections).sort()).toEqual(Object.values(FETCH_CALLERS).sort());
    expect(new Set(Object.values(connections)).size).toBe(1);
    for (const [who, method] of Object.entries(FETCH_CALLERS)) {
      expect(records[who as FetchCaller], who).toEqual([{ url: origin, method }]);
    }
  });

  // Sensitivity control: an init with the context manager seated and no `beforeBreadcrumb` leaves the record where the SDK puts
  // it — b's on a's event. If this goes red the SDK, Node or undici changed
  // where the record lands: when b's event carries its own record here, the
  // init's hook is no longer needed.
  it("control: without the hook, the opener's event carries the later caller's record and that caller's none", async () => {
    const { connections, records } = await captureFetchCallers({
      cwd: BACKEND_ROOT,
      sdk: "@sentry/node",
      init: [
        'import { context } from "@opentelemetry/api";',
        "Sentry.init({ dsn: process.env.SENTRY_DSN, skipOpenTelemetrySetup: true });",
        "context.setGlobalContextManager(new Sentry.SentryContextManager().enable());",
      ].join("\n"),
    });

    expect(connections[FETCH_CALLERS.b]).toBe(connections[FETCH_CALLERS.a]);
    expect(records.b).toEqual([]);
    expect(records.a?.map(({ method }) => method)).toEqual([FETCH_CALLERS.a, FETCH_CALLERS.b]);
  });

  // Without a DSN the init makes no client, so nothing is there to route:
  // the channel the hook listens on has no subscriber. The child prints the
  // channel's flag where the harness reads a port.
  it("leaves request creation without a subscriber when no DSN is set", async () => {
    const child = await startProbeChild({
      cwd: BACKEND_ROOT,
      nodeArgs: ["--import", "./instrument.mjs"],
      script: SUBSCRIBERS_PROBE,
      env: {},
    });
    await child.finish();

    expect(child.port).toBe(0);
  });
});
