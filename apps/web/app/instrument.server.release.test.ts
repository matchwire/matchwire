import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { fileURLToPath } from "node:url";
import { FETCH_REQUEST_CREATED } from "@matchwire/observability/fetch-breadcrumb-scope";
import { LANE_LATENCY_SPAN_NAME } from "@matchwire/observability/lane-latency";
import { SCRUB_FAILED_MESSAGE } from "@matchwire/observability/scrub-hooks";
import {
  captureFetchCallers,
  type EnvelopeItem,
  type EnvelopeSink,
  FETCH_CALLERS,
  type FetchCaller,
  GLOBAL_EXPORT_FLUSH,
  GLOBAL_EXPORT_PREAMBLE,
  LOCAL_NAMES_PREAMBLE,
  PROBE_ORG_ID,
  type ProbePeer,
  startEnvelopeSink,
  startProbeChild,
  startProbePeer,
  THROWING_SCRUB_PREAMBLE,
} from "@matchwire/observability/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Loading `instrument.server.mjs` publishes the root release version to
 * `LANGFUSE_RELEASE` before observability starts, without overriding an
 * operator-provided value. Each case uses a cache-busting import so top-level
 * effects run again.
 */

const { version } = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
) as { version: string };

// What `instrument.server.mjs` imports, loaded here in the collect phase so no
// test body pays the first load of that graph (ADR-0178). The module itself is
// not loaded here: evaluating it writes the environment and starts the SDKs.
await Promise.all([
  import("@matchwire/observability"),
  import("@matchwire/observability/fetch-breadcrumb-scope"),
  import("@matchwire/observability/sentry-sample-rate"),
  import("@matchwire/observability/scrub-hooks"),
  import("@sentry/react-router"),
]);

let caseId = 0;

async function loadInstrument(): Promise<void> {
  caseId += 1;
  await import(/* @vite-ignore */ `../instrument.server.mjs?testcase=${caseId}`);
}

beforeEach(() => {
  // Keep the module's startObservability()/Sentry.init side effects inert and
  // start from a clean release slate; stubEnv records originals so the
  // module's direct process.env write is rolled back too.
  vi.stubEnv("SENTRY_DSN", undefined);
  vi.stubEnv("LANGFUSE_PUBLIC_KEY", undefined);
  vi.stubEnv("LANGFUSE_SECRET_KEY", undefined);
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", undefined);
  vi.stubEnv("LANGFUSE_RELEASE", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("instrument.server.mjs release tagging", () => {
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
 * What the server's events carry, read off the wire. A child process loads
 * `instrument.server.mjs` the way `start` does (`--import`), so the SDK
 * instruments the child's server and not the sink in this process.
 */
const WEB_ROOT = fileURLToPath(new URL("..", import.meta.url));
const MARKS = {
  body: "probe-body-mark",
  header: "probe-header-mark",
  forwarded: "probe-forwarded-mark",
  cookie: "probe-cookie-mark",
  // The query of the URL the server receives, and of the two calls its handler
  // makes on the way — under a key no name-based SDK filter would hide.
  query: "probe-query-mark",
  fetched: "probe-fetched-mark",
  requested: "probe-requested-mark",
  // The path of each further call the handler makes — through node:http given
  // an options object (the shape web-push and the AWS client use), and a
  // redirect followed by hand, the hop and where it lands: the destination's
  // path, which only the rule for a call to another host removes.
  options: "probe-options-mark",
  hop: "probe-hop-mark",
  landed: "probe-landed-mark",
  // URLs the handler writes into a log line: a place with no field name,
  // which only the shape rule reaches — a / word, and an absolute URL with
  // credentials.
  logged: "probe-logged-mark",
  credential: "probe-credential-mark",
  // The argument of a statement that fails: a plain word, which no shape rule
  // reads, so only the cut of the failed statement's text removes it.
  argument: "probe-argument-mark",
  // Address-shaped values where the text patterns reached nothing before: the
  // copy of a logged object a breadcrumb keeps in its data, and nested extra.
  data: "probe-data-mark@example.test",
  extra: "probe-extra-mark@example.test",
  // The secret segment of a path: of the URLs the server receives — an
  // invitation link and each realm's password reset link — and of an
  // invitation link the handler writes into a log line.
  path: "probe-path-mark",
  loggedPath: "probe-logged-path-mark",
  // The name of the host's IndexNow key file — the key itself — in the URLs
  // the server receives and in one the handler writes into a log line.
  keyFile: "probe-keyfile-mark",
};
// The requests whose path carries a secret, each as its method and what
// stands before the secret segment.
const SECRET_REQUESTS = [
  ["GET", "/org/invite/"],
  ["POST", "/org/invite/"],
  ["GET", "/api/auth/reset-password/"],
  ["GET", "/api/org-auth/reset-password/"],
] as const;
// The requests for the IndexNow key file, each as its method and the status
// the server answers it with: served, not there, and a refused mutation.
const KEY_FILE_REQUESTS = [
  ["GET", 200],
  ["HEAD", 200],
  ["GET", 404],
  ["POST", 405],
] as const;
// Sent back on the response. On this server path the SDK copies no response
// header onto an event today; the request rule would not cover one, so both
// runs watch for it.
const RESPONSE_MARK = "probe-response-mark";

// A plain node:http server whose handler drains the body from the stream
// before capturing — the shape the React Router node adapter reads a form in —
// and calls a peer on the way — through fetch, through node:http by URL and by
// an options object, and through a redirect followed by hand — reading each
// answer to its end: the SDK ends a call's span only then, and a
// span that ends after its transaction was sent is not on it. It also runs a
// statement through the application's own database client, whose connection
// string points at the peer — no database — so the statement fails the way
// the client fails it, and reports the error in the order the app's error
// handling does: captured first, logged second — and logged once more wrapped
// in an object, which Node prints with every line indented.
//
// node:http comes in through require, the way express loads it under the app's
// server (server.ts): the SDK instruments a require as it happens, but for an
// import it posts the module's name to its loader thread without waiting for
// the loader to take it, and an import the loader resolves first leaves every
// node:http call of the process unrecorded.
const PROBE_SERVER = `
import { createRequire } from "node:module";
import { getDb } from "@matchwire/db";
import * as Sentry from "@sentry/react-router";
const { createServer, get, request } = createRequire(import.meta.url)("node:http");
if (process.env.PROBE_BARE_INIT) Sentry.init({ dsn: process.env.SENTRY_DSN, tracesSampleRate: 1 });
const peer = process.env.PROBE_PEER + "/peer/path?k=";
const { hostname, port } = new URL(process.env.PROBE_PEER);
const failedStatement = () =>
  getDb()
    .query.persons.findFirst({ where: (person, { eq }) => eq(person.name, "${MARKS.argument}") })
    .then(() => new Error("the statement did not fail"), (error) => error);
const server = createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", async () => {
    await (await fetch(peer + "${MARKS.fetched}")).text();
    await new Promise((done) => get(peer + "${MARKS.requested}", (r) => r.resume().once("end", done)));
    await new Promise((done) =>
      request({ hostname, port, method: "POST", path: "/peer/${MARKS.options}" }, (r) => r.resume().once("end", done)).end(),
    );
    const hop = await fetch(process.env.PROBE_PEER + "/peer/${MARKS.hop}", {
      redirect: "manual",
      headers: { "x-probe-redirect": "/peer/${MARKS.landed}" },
    });
    await hop.text();
    await (await fetch(hop.headers.get("location"))).text();
    console.log(
      "probe saw /seen/path?k=${MARKS.logged} and https://probe:${MARKS.credential}@seen.test/seen/path#${MARKS.logged}",
    );
    console.log("probe opened https://app.test/org/invite/${MARKS.loggedPath} once");
    console.log("probe served https://app.test/${MARKS.keyFile}.txt once");
    const failed = await failedStatement();
    Sentry.captureException(failed);
    console.error(failed);
    console.error("probe save failed", { error: failed });
    console.log("probe logged", { note: "${MARKS.data}" });
    Sentry.captureException(new Error("probe"), { extra: { nested: { note: "${MARKS.extra}" } } });
    const { normalizedRequest } = Sentry.getIsolationScope().getScopeData().sdkProcessingMetadata;
    res.writeHead(Number(req.headers["x-probe-status"] ?? 500), { "x-probe-response": "${RESPONSE_MARK}" });
    res.end(JSON.stringify({ bodyCopied: normalizedRequest.data !== undefined }));
  });
});
server.listen(0, "127.0.0.1", () => console.log("PORT=" + server.address().port));
process.stdin.resume().once("end", async () => {
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

async function captureFormPost(init: "instrument" | "bare") {
  const sink = await startEnvelopeSink();
  const peer = await startProbePeer();
  try {
    const child = await startProbeChild({
      cwd: WEB_ROOT,
      nodeArgs: init === "instrument" ? ["--import", "./instrument.server.mjs"] : [],
      script: PROBE_SERVER,
      env: {
        SENTRY_DSN: sink.dsn,
        PROBE_PEER: peer.origin,
        DATABASE_URL: `${peer.origin.replace("http://", "postgres://probe@")}/probe`,
        ...(init === "bare" ? { PROBE_BARE_INIT: "1" } : {}),
      },
    });
    const url = `http://127.0.0.1:${child.port}/probe/path?k=${MARKS.query}`;
    let bodyCopied: unknown;
    try {
      await fetch(url);
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-probe": MARKS.header,
          "x-forwarded-for": MARKS.forwarded,
          cookie: `probe=${MARKS.cookie}`,
        },
        body: `field=${MARKS.body}`,
      });
      expect(response.headers.get("x-probe-response")).toBe(RESPONSE_MARK);
      ({ bodyCopied } = (await response.json()) as { bodyCopied: unknown });
      for (const [method, head] of SECRET_REQUESTS) {
        await fetch(`http://127.0.0.1:${child.port}${head}${MARKS.path}`, { method });
      }
      for (const [method, status] of KEY_FILE_REQUESTS) {
        const answered = await fetch(`http://127.0.0.1:${child.port}/${MARKS.keyFile}.txt`, {
          method,
          headers: { "x-probe-status": String(status) },
        });
        expect(answered.status).toBe(status);
      }
    } finally {
      await child.finish();
    }
    return {
      wire: sink.raw().join("\n"),
      items: sink.items(),
      bodyCopied,
      peer: peer.origin,
      calls: peer.received(),
    };
  } finally {
    await peer.close();
    await sink.close();
  }
}

// The headers a call to another host would carry the trace in; none of them
// is to leave this server (the `baggage` is the request's own, unverified).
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
  transaction?: string;
  request?: { method?: string; url?: string };
  contexts?: { trace?: { trace_id?: string; data?: Record<string, unknown> } };
  spans?: { op?: string; description?: string; data?: Record<string, unknown> }[];
  breadcrumbs?: {
    message?: string;
    data?: { url?: string; "http.method"?: string; arguments?: unknown[] };
  }[];
  exception?: {
    values?: { type?: string; value?: string; mechanism?: { type?: string; handled?: boolean } }[];
  };
  extra?: Record<string, unknown>;
}
const payloadsOf = (items: EnvelopeItem[], type: string) =>
  items.filter((item) => item.type === type).map((item) => item.payload as WirePayload);

// This file's first child, started here in the collect phase, where no test
// timeout runs: a child is its own process and opens every file of its graph
// itself, whatever this worker has loaded (ADR-0178). The first body below
// inspects the result; a failure is held and raised there, never at collect.
const FIRST_FORM_POST = await captureFormPost("instrument").then(
  (sent) => () => sent,
  (error: unknown) => () => {
    throw error;
  },
);

describe("instrument.server.mjs request-derived event content", () => {
  it("sends error events and transactions that carry no request-derived marker and no secret path segment", () => {
    const { wire, items, bodyCopied, peer, calls } = FIRST_FORM_POST();

    // No call the handler made carried a trace header — and the calls are
    // there: the fetch of every request the server took.
    expect(calls.filter(({ path }) => path.includes(MARKS.fetched))).toHaveLength(
      2 + SECRET_REQUESTS.length + KEY_FILE_REQUESTS.length,
    );
    for (const { headers } of calls) expect(traceHeadersOf(headers)).toEqual([]);

    const events = payloadsOf(items, "event");
    const transactions = payloadsOf(items, "transaction");
    expect(events.length).toBeGreaterThanOrEqual(1);
    // Not vacuous: each method's transaction is there under its own name, with
    // its path — the received side keeps it — and so are the handler's five
    // calls, each as the peer's origin and nothing of its path.
    for (const method of ["GET", "POST"]) {
      const sent = transactions.find(({ transaction }) => transaction === `${method} /probe/path`);
      expect(sent?.request?.url).toMatch(/\/probe\/path$/);
      expect(sent?.contexts?.trace?.data?.["http.target"]).toBe("/probe/path");
      const calls = sent?.spans?.filter(({ op }) => op === "http.client") ?? [];
      expect(calls).toHaveLength(5);
      for (const { description, data } of calls) {
        expect(description?.split(" ")).toEqual([expect.stringMatching(/^(GET|POST)$/), peer]);
        expect(data?.url).toBe(peer);
        expect(Object.keys(data ?? {})).not.toContain("url.path");
        expect(Object.keys(data ?? {})).not.toContain("http.target");
      }
    }
    const crumbs = [...events, ...transactions].flatMap(({ breadcrumbs }) => breadcrumbs ?? []);
    expect(
      events.some(({ breadcrumbs }) =>
        breadcrumbs?.some(({ data }) => data?.url === peer && data["http.method"] !== undefined),
      ),
    ).toBe(true);
    expect(crumbs.filter(({ data }) => data?.url?.startsWith(`${peer}/`))).toEqual([]);
    // Nor are the requests whose path carries a secret: each one's transaction
    // is there, named and addressed by the route's pattern, and so is the log
    // line that held such a link.
    for (const [method, head] of SECRET_REQUESTS) {
      const sent = transactions.find(
        ({ transaction }) => transaction === `${method} ${head}:token`,
      );
      expect(sent?.request?.url?.endsWith(`${head}:token`)).toBe(true);
    }
    expect(
      events.some(({ breadcrumbs }) =>
        breadcrumbs?.some(
          ({ message }) => message === "probe opened https://app.test/org/invite/:token once",
        ),
      ),
    ).toBe(true);
    // Nor is the IndexNow key file's name, whatever the request's answer was:
    // a transaction is there under the route's pattern for the served GET and
    // for the refused POST — the SDK sends none for a 404 nor for a HEAD — and
    // so is the log line that held the file's URL.
    for (const method of ["GET", "POST"]) {
      const sent = transactions.filter(
        ({ transaction }) => transaction === `${method} /:indexNowKey.txt`,
      );
      expect(sent).toHaveLength(1);
      for (const { request } of sent) {
        expect(request?.url?.endsWith("/:indexNowKey.txt")).toBe(true);
      }
    }
    expect(
      events.some(({ breadcrumbs }) =>
        breadcrumbs?.some(
          ({ message }) => message === "probe served https://app.test/:indexNowKey.txt once",
        ),
      ),
    ).toBe(true);
    // Nor is the failed statement: its text is the exception value, whole up
    // to the argument label, and the log line that repeats it sits on a later
    // event of the same request, in the breadcrumb's message and in its data.
    const failedValue = /^Failed query: select .+ from "persons" .+\nparams: \[REDACTED\]$/s;
    const values = events.flatMap(({ exception }) => exception?.values ?? []);
    expect(values.some(({ value }) => failedValue.test(value ?? ""))).toBe(true);
    const logged = crumbs.find(({ message }) => message?.includes("Failed query: select "));
    expect(logged?.message).toMatch(
      /Failed query: select .+ from "persons" .+\nparams: \[REDACTED\]$/s,
    );
    expect(logged?.data?.arguments).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(failedValue),
        stack: expect.stringMatching(/Failed query: select .+\nparams: \[REDACTED\]$/s),
      }),
    ]);
    const nested = crumbs.find(({ message }) => message?.startsWith("probe save failed {"));
    expect(nested?.message).toMatch(
      /Failed query: select .+ from "persons" .+\n +params: \[REDACTED\]$/s,
    );
    // And the places the text patterns newly reach are there, redacted.
    expect(crumbs.map(({ data }) => data?.arguments)).toContainEqual([
      "probe logged",
      { note: "[REDACTED]" },
    ]);
    expect(events.map(({ extra }) => extra)).toContainEqual({ nested: { note: "[REDACTED]" } });
    for (const mark of Object.values(MARKS)) expect(wire).not.toContain(mark);
    expect(wire).not.toContain(RESPONSE_MARK);
    // The entry guard, which the wire cannot show: the SDK holds no copy of the body.
    expect(bodyCopied).toBe(false);
  });

  // Sensitivity control: an init with none of our settings does send every
  // marker it records. If this goes red, an SDK default moved and the test
  // above may be looking at nothing. The node:http calls are the ones it does
  // not record: this init runs after the probe has loaded node:http.
  it("control: a bare init sends every marker", async () => {
    const { wire, bodyCopied, calls } = await captureFormPost("bare");
    const { requested: _unrecorded, options: _unrecordedToo, ...recorded } = MARKS;

    for (const mark of Object.values(recorded)) expect(wire).toContain(mark);
    expect(wire).not.toContain(RESPONSE_MARK);
    expect(bodyCopied).toBe(true);
    // And its fetch of the peer carries the trace along.
    const fetched = calls.find(({ path }) => path.includes(MARKS.fetched));
    expect(fetched?.headers["sentry-trace"]).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-[01]$/);
  });
});

/**
 * What the header of a server's envelope carries when the request it answers
 * brings a trace along — `sentry-trace` and `baggage`, which anyone can
 * write. The SDK copies every `sentry-` key of the baggage into the header's
 * trace record unverified; the init rebuilds the record from its own values
 * and the received values whose shape is closed. Three requests: one whose
 * baggage marks every field (but the organisation's, under the init: below), one
 * shaped the way the browser SDK sends it, one
 * without a trace. The event's own trace context is read alongside: the link
 * to the caller's trace is what must survive.
 */
const SENT_TRACE_ID = "0123456789abcdef0123456789abcdef";
const SENT_SPAN_ID = "fedcba9876543210";
const OWN_ENVIRONMENT = "probe-environment";
// Every field a browser SDK writes into the baggage, a key the SDK does not
// know, a key whose value carries markup, and two closed-shape keys with
// values that do not fit — each as a mark that must not reach the wire.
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
// A key outside the SDK's prefix: never copied, by the SDK's own rule, so it
// is not among the marks the control expects on the wire.
const OTHER_MARK = "probe-other-mark";
const baggageOf = (fields: Record<string, string>) =>
  Object.entries(fields)
    .map(([key, value]) => `sentry-${key}=${value}`)
    .join(",");
const markedBaggage = (marks: Record<string, string>) =>
  `${baggageOf({ ...marks, trace_id: SENT_TRACE_ID })},other=${OTHER_MARK}`;
// What the init is sent: the same marks without the organisation's. The sink's
// DSN names no organisation, and the init continues no trace whose `baggage`
// names one (the block on whose trace the server continues, below) — with the
// mark in it the request would start a trace of the server's own and nothing
// of its `baggage` would be there to rewrite.
const { org_id: _unfitOrganisation, ...CONTINUED_MARKS } = BAGGAGE_MARKS;
// What the browser SDK of the same deployment sends: this init's own release
// and environment, the sink's key, a decision, the two rates, and the name of
// the page in flight.
const legitBaggage = (traceId: string) =>
  baggageOf({
    release: `v${version}`,
    environment: OWN_ENVIRONMENT,
    public_key: "probe",
    sampled: "true",
    sample_rate: "1",
    sample_rand: "0.5",
    transaction: "/route",
    trace_id: traceId,
  });
const LEGIT_TRACE_ID = "fedcba9876543210fedcba9876543210";

// The handler calls the peer once through each transport — fetch and
// node:http — under the path of the request it is answering, and reads each
// answer to its end, before capturing.
const PROBE_TRACED_SERVER = `
import { createRequire } from "node:module";
import * as Sentry from "@sentry/react-router";
const { createServer, get } = createRequire(import.meta.url)("node:http");
if (process.env.PROBE_BARE_INIT) Sentry.init({ dsn: process.env.SENTRY_DSN, tracesSampleRate: 1 });
const peer = process.env.PROBE_PEER + "/out";
const server = createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", async () => {
    await (await fetch(peer + "/fetch" + req.url)).text();
    await new Promise((done) => get(peer + "/http" + req.url, (r) => r.resume().once("end", done)));
    Sentry.captureException(new Error("probe " + req.url));
    res.end("ok");
  });
});
server.listen(0, "127.0.0.1", () => console.log("PORT=" + server.address().port));
process.stdin.resume().once("end", async () => {
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

async function captureTracedRequests(init: "instrument" | "bare") {
  const sink = await startEnvelopeSink();
  const peer = await startProbePeer();
  try {
    const child = await startProbeChild({
      cwd: WEB_ROOT,
      nodeArgs: init === "instrument" ? ["--import", "./instrument.server.mjs"] : [],
      script: PROBE_TRACED_SERVER,
      env: {
        SENTRY_DSN: sink.dsn,
        SENTRY_ENVIRONMENT: OWN_ENVIRONMENT,
        PROBE_PEER: peer.origin,
        ...(init === "bare" ? { PROBE_BARE_INIT: "1" } : {}),
      },
    });
    const origin = `http://127.0.0.1:${child.port}`;
    try {
      await fetch(`${origin}/marked`, {
        headers: {
          "sentry-trace": `${SENT_TRACE_ID}-${SENT_SPAN_ID}-1`,
          baggage: markedBaggage(init === "instrument" ? CONTINUED_MARKS : BAGGAGE_MARKS),
        },
      });
      await fetch(`${origin}/legit`, {
        headers: {
          "sentry-trace": `${LEGIT_TRACE_ID}-${SENT_SPAN_ID}-1`,
          baggage: legitBaggage(LEGIT_TRACE_ID),
        },
      });
      await fetch(`${origin}/plain`);
    } finally {
      await child.finish();
    }
    return { wire: sink.raw().join("\n"), envelopes: sink.envelopes(), calls: peer.received() };
  } finally {
    await peer.close();
    await sink.close();
  }
}
const TRACED_PATHS = ["/marked", "/legit", "/plain"];

interface TracedPayload {
  transaction?: string;
  contexts?: { trace?: { trace_id?: string; parent_span_id?: string } };
}
type TracedEnvelope = ReturnType<EnvelopeSink["envelopes"]>[number];
/** The header's trace record and the payload of the one item of `type` whose transaction is `name`. */
function sentAs(envelopes: TracedEnvelope[], type: string, name: string) {
  const found = envelopes.flatMap(({ header, items }) =>
    items
      .filter((item) => item.type === type && (item.payload as TracedPayload).transaction === name)
      .map((item) => ({
        trace: header.trace as Record<string, unknown>,
        payload: item.payload as TracedPayload,
      })),
  );
  expect(found).toHaveLength(1);
  return found[0] as (typeof found)[number];
}
const OWN_TRACE = { environment: OWN_ENVIRONMENT, release: `v${version}`, public_key: "probe" };
const RATE = expect.stringMatching(/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/);

describe("instrument.server.mjs envelope header trace", () => {
  it("writes its own release, environment and key and the closed-shape values, never the request's baggage", async () => {
    const { wire, envelopes, calls } = await captureTracedRequests("instrument");

    // What left for the other host: each request's two calls, one per
    // transport, and not one of them carrying a trace header — not the
    // request's `baggage`, not this init's own values either.
    expect(calls.map(({ path }) => path).sort()).toEqual(
      TRACED_PATHS.flatMap((path) => [`/out/fetch${path}`, `/out/http${path}`]).sort(),
    );
    for (const { headers } of calls) expect(traceHeadersOf(headers)).toEqual([]);

    for (const kind of ["event", "transaction"]) {
      // The marked request: the three own values, the trace id it sent, and
      // the rand the SDK derives for a trace that brought none — no decision,
      // no rate, as neither fit — while the event stays linked to its trace.
      const marked = sentAs(envelopes, kind, "GET /marked");
      expect(marked.trace).toEqual({ ...OWN_TRACE, trace_id: SENT_TRACE_ID, sample_rand: RATE });
      expect(marked.payload.contexts?.trace?.trace_id).toBe(SENT_TRACE_ID);
      // The browser's shape: the own values, the trace id and the sampling
      // values as sent, and not the page's name.
      const legit = sentAs(envelopes, kind, "GET /legit");
      expect(legit.trace).toEqual({
        ...OWN_TRACE,
        trace_id: LEGIT_TRACE_ID,
        sampled: "true",
        sample_rate: "1",
        sample_rand: "0.5",
      });
      expect(legit.payload.contexts?.trace?.trace_id).toBe(LEGIT_TRACE_ID);
      // A request without a trace: the own values and the SDK's own decision
      // for the trace it starts, and not the route's name.
      const plain = sentAs(envelopes, kind, "GET /plain");
      expect(plain.trace).toEqual({
        ...OWN_TRACE,
        trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        sampled: "true",
        sample_rate: "1",
        sample_rand: RATE,
      });
    }
    // The error events hang off the span the request's header named.
    const errors = envelopes.flatMap(({ items }) => items.filter(({ type }) => type === "event"));
    const linked = errors.map(
      ({ payload }) => (payload as TracedPayload).contexts?.trace?.parent_span_id,
    );
    expect(linked.filter((id) => id === SENT_SPAN_ID)).toHaveLength(2);
    // The session envelope's header holds no trace record at all.
    const sessions = envelopes.filter(({ items }) => items.some(({ type }) => type === "session"));
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    for (const { header } of sessions) expect(header).not.toHaveProperty("trace");
    for (const mark of Object.values(BAGGAGE_MARKS)) expect(wire).not.toContain(mark);
    expect(wire).not.toContain(OTHER_MARK);
  });

  // Sensitivity control: an init with none of our settings writes every
  // `sentry-` field of the baggage into the header, the unknown key and the
  // unfit values included. If this goes red, an SDK default moved and the
  // test above may be looking at nothing.
  it("control: a bare init writes every baggage mark into the header", async () => {
    const { wire, envelopes, calls } = await captureTracedRequests("bare");

    const { trace } = sentAs(envelopes, "event", "GET /marked");
    expect(trace).toEqual({ ...BAGGAGE_MARKS, trace_id: SENT_TRACE_ID, sample_rand: RATE });
    for (const mark of Object.values(BAGGAGE_MARKS)) expect(wire).toContain(mark);
    // The key outside the prefix reaches the wire only in the request block
    // this init copies whole, never in the header.
    expect(JSON.stringify(trace)).not.toContain(OTHER_MARK);
    // And its calls to the other host carry the trace along: the marked
    // request's `baggage` whole, every `sentry-` key as sent, and on a request
    // without a trace this init's own values. The fetch only: node:http was
    // loaded before this init and is not instrumented.
    const callOf = (path: string) => calls.find((call) => call.path === `/out/fetch${path}`);
    const marked = callOf("/marked");
    expect(marked?.headers["sentry-trace"]).toMatch(new RegExp(`^${SENT_TRACE_ID}-`));
    expect(sentryBaggageOf(marked?.headers ?? {})).toEqual({
      ...BAGGAGE_MARKS,
      trace_id: SENT_TRACE_ID,
      sample_rand: RATE,
    });
    expect(marked?.headers.baggage).not.toContain(OTHER_MARK);
    expect(sentryBaggageOf(callOf("/plain")?.headers ?? {})).toEqual({
      environment: OWN_ENVIRONMENT,
      public_key: "probe",
      trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      transaction: "GET /plain",
      sampled: "true",
      sample_rate: "1",
      sample_rand: RATE,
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
import * as Sentry from "@sentry/react-router";
if (process.env.PROBE_DIRECT_INIT) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    tracesSampleRate: 1,
    beforeSend: (event) => scrubSentryEvent(event),
    beforeSendTransaction: (event) => scrubSentryEvent(event),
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
      cwd: WEB_ROOT,
      nodeArgs: [
        ...(scrubThrowsOn === undefined ? [] : ["--import", THROWING_SCRUB_PREAMBLE]),
        ...(init === "instrument" ? ["--import", "./instrument.server.mjs"] : []),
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

describe("instrument.server.mjs when the scrub throws", () => {
  it("sends no event carrying the marker, only the report of constants", async () => {
    const { wire, items } = await captureScrubFailure("instrument");

    const events = payloadsOf(items, "event");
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
    expect(payloadsOf(items, "transaction")).toEqual([]);
    expect(wire).not.toContain(SCRUB_MARK);
  });

  // Sensitivity control: the scrubber wired to the hooks directly, with no
  // guard, lets the SDK send its substitute for the dropped event — which
  // carries the scope's breadcrumbs unscrubbed. If this goes red, the SDK's
  // behaviour moved and the test above may be looking at nothing.
  it("control: the scrubber on beforeSend by itself lets an event carry the marker", async () => {
    const { items } = await captureScrubFailure("direct");

    const events = payloadsOf(items, "event").map((payload) => JSON.stringify(payload));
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
import * as Sentry from "@sentry/react-router";
if (process.env.PROBE_DIRECT_INIT) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    tracesSampleRate: 1,
    beforeSend: (event) => scrubSentryEvent(event),
    beforeSendTransaction: (event) => scrubSentryEvent(event),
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
const substitutesOf = (items: EnvelopeItem[]) =>
  payloadsOf(items, "event").filter(({ exception }) => exception?.values?.some(isInternal));

describe("instrument.server.mjs when the SDK's own event processing throws", () => {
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

  // Sensitivity control: the scrubber on the event hooks by itself, with no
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
 * What the monitoring SDK still does after `shutdownObservability()` has run
 * in the process, in the shape where it holds the OpenTelemetry API's three
 * globals: this init with a DSN and no tracing backend. Two requests overlap —
 * each handler waits for the other to arrive — and the one named slow raises
 * after the other has set its own tag. Read off the wire: a transaction per
 * request, and the error carrying the request and the tag of the request that
 * raised it.
 */
const PROBE_AFTER_SHUTDOWN = `
import { createRequire } from "node:module";
import { shutdownObservability } from "@matchwire/observability";
import * as Sentry from "@sentry/react-router";
const { createServer } = createRequire(import.meta.url)("node:http");
await shutdownObservability();
const arrived = { slow: Promise.withResolvers(), fast: Promise.withResolvers() };
const server = createServer(async (req, res) => {
  const who = req.url.includes("slow") ? "slow" : "fast";
  Sentry.getIsolationScope().setTag("who", who);
  arrived[who].resolve();
  await arrived[who === "slow" ? "fast" : "slow"].promise;
  if (who === "slow") {
    await new Promise((done) => setImmediate(done));
    Sentry.captureException(new Error("raised in slow"));
  }
  res.end("ok");
});
server.listen(0, "127.0.0.1", () => console.log("PORT=" + server.address().port));
process.stdin.resume().once("end", async () => {
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

describe("instrument.server.mjs after shutdownObservability()", () => {
  it("still sends a transaction per overlapping request, and the error with its own request and tag", async () => {
    const sink = await startEnvelopeSink();
    try {
      const child = await startProbeChild({
        cwd: WEB_ROOT,
        nodeArgs: ["--import", "./instrument.server.mjs"],
        script: PROBE_AFTER_SHUTDOWN,
        env: { SENTRY_DSN: sink.dsn },
      });
      const origin = `http://127.0.0.1:${child.port}`;
      try {
        await Promise.all([fetch(`${origin}/slow-request`), fetch(`${origin}/fast-request`)]);
      } finally {
        await child.finish();
      }
      const transactions = payloadsOf(sink.items(), "transaction").map(
        ({ transaction }) => transaction,
      );
      expect(transactions.sort()).toEqual(["GET /fast-request", "GET /slow-request"]);
      const events = payloadsOf(sink.items(), "event");
      expect(events).toHaveLength(1);
      expect(events[0]?.exception?.values?.[0]?.value).toBe("raised in slow");
      expect(events[0]?.request?.url).toMatch(/\/slow-request$/);
      expect(events[0]?.tags?.who).toBe("slow");
    } finally {
      await sink.close();
    }
  });
});

/**
 * What leaves a server that has a trace backend configured beside the DSN —
 * to the monitoring service and to the trace backend, each read off its own
 * wire. The trace backend is a second peer: the exporter posts to it.
 *
 * The child's program is `testing/traced-backend-fixture.mjs`: two requests
 * overlap the way the block above makes them, each also writing a log line of
 * its own, and every other request makes one call to the peer, runs one
 * statement through the application's database client, makes one AI SDK call
 * over a mock model with `telemetrySettings()`, and records one lane latency.
 *
 * The database is a stand-in that speaks enough of the protocol to accept the
 * connection and fail every statement: the client's instrumentation records a
 * statement only once a connection has taken it.
 */
async function startFailingDatabase() {
  const message = (type: string, body: Buffer) => {
    const head = Buffer.alloc(5);
    head.write(type, 0, "latin1");
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const READY = message("Z", Buffer.from("I"));
  const FAILED = message("E", Buffer.from("SERROR\0VERROR\0C42P01\0Mprobe statement failed\0\0"));
  const server = createTcpServer((socket) => {
    let pending = Buffer.alloc(0);
    let started = false;
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      // The startup message has no type byte; every later one has.
      for (;;) {
        const lengthAt = started ? 1 : 0;
        if (pending.length < lengthAt + 4) return;
        const end = lengthAt + pending.readInt32BE(lengthAt);
        if (pending.length < end) return;
        const type = started ? String.fromCharCode(pending[0] as number) : "startup";
        pending = pending.subarray(end);
        if (type === "startup") {
          started = true;
          socket.write(Buffer.concat([message("R", Buffer.alloc(4)), READY]));
        } else if (type === "S" || type === "Q") {
          // The end of a statement, in the extended and the simple protocol.
          socket.write(Buffer.concat([FAILED, READY]));
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return {
    url: `postgres://probe@127.0.0.1:${port}/probe`,
    close: async () => {
      server.close();
      await once(server, "close");
    },
  };
}

const TRACE_MARKS = {
  // Of the request the server receives: the secret segment of its path, its
  // query, a cookie, and a header no allow-list knows.
  path: "probe-traced-path-mark",
  query: "probe-traced-query-mark",
  cookie: "probe-traced-cookie-mark",
  header: "probe-traced-header-mark",
  // Of the call the handler makes: its path and its query.
  called: "probe-traced-called-mark",
  calledQuery: "probe-traced-called-query-mark",
};
// What the AI SDK call is given and must not export: record-off is the default.
const PROMPT_MARK = "probe-traced-prompt-mark";
// The failed statement's text, as the database client's instrumentation records it.
const STATEMENT = 'from "persons"';
const FUNCTION_ID = "probe-traced-function";
const UNSAMPLED_BAGGAGE_MARK = "probe-traced-baggage-mark";

// The child's program is a file of its own (it imports the AI SDK); the child
// is started on this one line, which loads it.
const PROBE_TRACED_BACKEND = `await import(${JSON.stringify(
  new URL("./testing/traced-backend-fixture.mjs", import.meta.url).href,
)});`;

type TraceBackend = "langfuse" | "otlp" | "none";
const TRACE_PATH = { langfuse: "/api/public/otel/v1/traces", otlp: "/v1/traces" };
const backendEnv = (backend: TraceBackend, traces: ProbePeer): Record<string, string> =>
  backend === "otlp"
    ? { OTEL_EXPORTER_OTLP_ENDPOINT: traces.origin }
    : backend === "langfuse"
      ? {
          LANGFUSE_PUBLIC_KEY: "pk-lf-probe",
          LANGFUSE_SECRET_KEY: "sk-lf-probe",
          LANGFUSE_BASE_URL: traces.origin,
        }
      : {};

const UNSAMPLED_TRACE_ID = "0123456789abcdef0123456789abcdef";
const SAMPLED_TRACE_ID = "fedcba9876543210fedcba9876543210";
const PARENT_SPAN_ID = "fedcba9876543210";
/** A trace id the way each export encoding writes it: sixteen bytes, or hex text. */
const encodingsOf = (traceId: string) => [traceId, Buffer.from(traceId, "hex").toString("latin1")];

async function captureWithTraceBackend(options: {
  backend: TraceBackend;
  preamble?: string;
  env?: Record<string, string>;
}) {
  const sink = await startEnvelopeSink();
  const peer = await startProbePeer();
  const traces = await startProbePeer();
  const database = await startFailingDatabase();
  try {
    const child = await startProbeChild({
      cwd: WEB_ROOT,
      nodeArgs: [
        ...(options.preamble === undefined ? [] : ["--import", options.preamble]),
        "--import",
        "./instrument.server.mjs",
      ],
      script: PROBE_TRACED_BACKEND,
      env: {
        SENTRY_DSN: sink.dsn,
        PROBE_PEER: peer.origin,
        PROBE_CALL: `/peer/${TRACE_MARKS.called}?k=${TRACE_MARKS.calledQuery}`,
        PROBE_PROMPT: PROMPT_MARK,
        PROBE_FUNCTION: FUNCTION_ID,
        PROBE_FLUSH: GLOBAL_EXPORT_FLUSH,
        DATABASE_URL: database.url,
        ...backendEnv(options.backend, traces),
        ...options.env,
      },
    });
    const origin = `http://127.0.0.1:${child.port}`;
    try {
      await Promise.all([fetch(`${origin}/slow-request`), fetch(`${origin}/fast-request`)]);
      await fetch(
        `${origin}/api/auth/reset-password/${TRACE_MARKS.path}?k=${TRACE_MARKS.query}&fn=marked`,
        { headers: { cookie: `probe=${TRACE_MARKS.cookie}`, "x-probe": TRACE_MARKS.header } },
      );
      // A caller that says its trace is not sampled, in each header that says
      // so, and one that says it is and names the trace's values itself.
      await fetch(`${origin}/llm?fn=unsampled-sentry`, {
        headers: {
          "sentry-trace": `${UNSAMPLED_TRACE_ID}-${PARENT_SPAN_ID}-0`,
          baggage: `sentry-trace_id=${UNSAMPLED_TRACE_ID},sentry-sampled=false,sentry-environment=${UNSAMPLED_BAGGAGE_MARK}`,
        },
      });
      await fetch(`${origin}/llm?fn=unsampled-w3c`, {
        headers: { traceparent: `00-${UNSAMPLED_TRACE_ID}-${PARENT_SPAN_ID}-00` },
      });
      await fetch(`${origin}/llm?fn=sampled-sentry`, {
        headers: {
          "sentry-trace": `${SAMPLED_TRACE_ID}-${PARENT_SPAN_ID}-1`,
          baggage: `sentry-trace_id=${SAMPLED_TRACE_ID},sentry-sampled=true,sentry-environment=${UNSAMPLED_BAGGAGE_MARK}`,
        },
      });
    } finally {
      await child.finish();
    }
    const exports = traces.received().filter(({ method }) => method === "POST");
    return {
      sentryWire: sink.raw().join("\n"),
      events: payloadsOf(sink.items(), "event"),
      transactions: payloadsOf(sink.items(), "transaction"),
      exportPaths: [...new Set(exports.map(({ path }) => path))],
      // Everything the trace backend was sent, as one text.
      exported: exports.map(({ body }) => body).join("\n"),
    };
  } finally {
    await database.close();
    await traces.close();
    await peer.close();
    await sink.close();
  }
}
const FUNCTIONS = ["marked", "unsampled-sentry", "unsampled-w3c", "sampled-sentry"];

describe("instrument.server.mjs with a trace backend beside the DSN", () => {
  describe.each(["langfuse", "otlp"] as const)("%s branch", (backend) => {
    it("sends a transaction per request and each error with its own request, tag and log line, and exports the AI SDK calls, the lane record and nothing of a request", async () => {
      const { sentryWire, events, transactions, exportPaths, exported } =
        await captureWithTraceBackend({ backend });

      // The monitoring service: a transaction for each overlapping request, and
      // the error holding what its own request set and nothing of the other's.
      const names = transactions.map(({ transaction }) => transaction);
      expect(names).toEqual(expect.arrayContaining(["GET /fast-request", "GET /slow-request"]));
      expect(events).toHaveLength(1);
      expect(events[0]?.exception?.values?.[0]?.value).toBe("raised in slow");
      expect(events[0]?.request?.url).toMatch(/\/slow-request$/);
      expect(events[0]?.tags?.who).toBe("slow");
      const logged = events[0]?.breadcrumbs?.map(({ message }) => message) ?? [];
      expect(logged.filter((line) => line?.startsWith("probe-crumb-"))).toEqual([
        "probe-crumb-slow",
      ]);
      // The marked request's transaction is there too, with the handler's call
      // and its statement on it — the SDK's own spans stay with the SDK.
      const marked = transactions.find(
        ({ transaction }) => transaction === "GET /api/auth/reset-password/:token",
      );
      expect(marked?.spans?.filter(({ op }) => op === "http.client")).toHaveLength(1);
      expect(marked?.spans?.some(({ description }) => description?.includes(STATEMENT))).toBe(true);
      // And none of the AI SDK's or the lane's.
      expect(sentryWire).not.toContain(FUNCTION_ID);
      expect(sentryWire).not.toContain(LANE_LATENCY_SPAN_NAME);
      for (const mark of Object.values(TRACE_MARKS)) expect(sentryWire).not.toContain(mark);

      // The trace backend: every AI SDK call — whatever the request's headers
      // said about sampling — and the lane's span, on either branch.
      expect(exportPaths).toEqual([TRACE_PATH[backend]]);
      for (const name of FUNCTIONS) expect(exported).toContain(`${FUNCTION_ID}-${name}`);
      expect(exported).toContain(LANE_LATENCY_SPAN_NAME);
      // Nothing of a request: not its path, query, cookie or header, not the
      // call it made or the statement it ran, not the trace its headers named.
      for (const mark of Object.values(TRACE_MARKS)) expect(exported).not.toContain(mark);
      expect(exported).not.toContain(STATEMENT);
      expect(exported).not.toContain(PROMPT_MARK);
      expect(exported).not.toContain(UNSAMPLED_BAGGAGE_MARK);
      for (const traceId of [UNSAMPLED_TRACE_ID, SAMPLED_TRACE_ID]) {
        for (const encoded of encodingsOf(traceId)) expect(exported).not.toContain(encoded);
      }
    });
  });

  // Sensitivity control: with a tracer provider carrying the same export
  // processor registered in the OpenTelemetry API ahead of the init, the SDK's
  // own spans are exported, the request's marks on them. If this goes red, the
  // SDK stopped writing them and the test above may be looking at nothing.
  it("control: a provider registered in the API ahead of the init exports the request's marks", async () => {
    const { exported } = await captureWithTraceBackend({
      backend: "otlp",
      preamble: GLOBAL_EXPORT_PREAMBLE,
    });

    for (const mark of Object.values(TRACE_MARKS)) expect(exported).toContain(mark);
    expect(exported).toContain(STATEMENT);
    expect(exported).toContain(Buffer.from(SAMPLED_TRACE_ID, "hex").toString("latin1"));
  });

  it("with SENTRY_TRACES_SAMPLE_RATE=0 sends no transaction of its own and still exports every AI SDK call", async () => {
    const { transactions, events, exported } = await captureWithTraceBackend({
      backend: "otlp",
      env: { SENTRY_TRACES_SAMPLE_RATE: "0" },
    });

    // The one transaction left is the SDK continuing a trace its caller's
    // header called sampled: neither the sink's DSN nor that caller's
    // `baggage` names an organisation, and a trace between two that name none
    // is continued. No request without that header is sampled.
    expect(
      transactions.map(({ transaction, contexts }) => [transaction, contexts?.trace?.trace_id]),
    ).toEqual([["GET /llm", SAMPLED_TRACE_ID]]);
    expect(events).toHaveLength(1);
    for (const name of FUNCTIONS) expect(exported).toContain(`${FUNCTION_ID}-${name}`);
    expect(exported).toContain(LANE_LATENCY_SPAN_NAME);
  });

  it("with no trace backend sends the AI SDK call and the lane record nowhere: the transactions arrive without them", async () => {
    const { sentryWire, transactions, exportPaths } = await captureWithTraceBackend({
      backend: "none",
    });

    const marked = transactions.find(
      ({ transaction }) => transaction === "GET /api/auth/reset-password/:token",
    );
    expect(marked?.spans?.filter(({ op }) => op === "http.client")).toHaveLength(1);
    expect(sentryWire).not.toContain(FUNCTION_ID);
    expect(sentryWire).not.toContain(LANE_LATENCY_SPAN_NAME);
    expect(exportPaths).toEqual([]);
  });
});

/**
 * Whose trace the server continues (ADR-0020), off the wire. The DSN's host
 * carries an organisation id — a made-up name the child resolves to the sink
 * by itself (`LOCAL_NAMES_PREAMBLE`) — and each request has a path of its own,
 * so a transaction's name says which request it is. The handler answers with
 * the trace data the server would write into a page's `<meta>`.
 */
const PROBE_CONTINUATION_SERVER = `
import { createRequire } from "node:module";
import * as Sentry from "@sentry/react-router";
if (process.env.PROBE_BARE_INIT) Sentry.init({ dsn: process.env.SENTRY_DSN, tracesSampleRate: 0 });
const { createServer } = createRequire(import.meta.url)("node:http");
const server = createServer((req, res) => {
  req.resume().once("end", () => res.end(JSON.stringify(Sentry.getTraceData())));
});
server.listen(0, "127.0.0.1", () => console.log("PORT=" + server.address().port));
process.stdin.resume().once("end", async () => {
  await Sentry.flush(10_000);
  process.exit(0);
});
`;

const OTHER_ORG_ID = "7654321";
const CALLER_TRACE_ID = "0123456789abcdef0123456789abcdef";
const CALLER_SPAN_ID = "fedcba9876543210";
/** A caller's two headers: its decision, and the organisation its `baggage` names — none, or no `baggage` at all. */
const callerHeaders = (
  sampled: "0" | "1",
  organisation: string | "unnamed" | "no-baggage",
): Record<string, string> => ({
  "sentry-trace": `${CALLER_TRACE_ID}-${CALLER_SPAN_ID}-${sampled}`,
  ...(organisation === "no-baggage"
    ? {}
    : {
        baggage: baggageOf({
          trace_id: CALLER_TRACE_ID,
          sampled: sampled === "1" ? "true" : "false",
          sample_rate: sampled,
          // A draw that would pass any rate above zero, were the caller's used.
          sample_rand: "0",
          ...(organisation === "unnamed" ? {} : { org_id: organisation }),
        }),
      }),
});

/**
 * Send each request in order — `headers` may read the answers so far, each the
 * trace data the server gave — and return, by transaction name, the trace id
 * of every transaction that arrived and the trace record in the header of the
 * envelope it came in.
 */
async function captureContinuation(options: {
  dsn: "organisation" | "plain";
  init?: "instrument" | "bare";
  rate?: string;
  requests: [
    path: string,
    headers: (answers: Record<string, string>[]) => Record<string, string>,
  ][];
}) {
  const sink = await startEnvelopeSink();
  try {
    const child = await startProbeChild({
      cwd: WEB_ROOT,
      nodeArgs: [
        "--import",
        LOCAL_NAMES_PREAMBLE,
        ...(options.init === "bare" ? [] : ["--import", "./instrument.server.mjs"]),
      ],
      script: PROBE_CONTINUATION_SERVER,
      env: {
        SENTRY_DSN: options.dsn === "organisation" ? sink.orgDsn : sink.dsn,
        ...(options.rate === undefined ? {} : { SENTRY_TRACES_SAMPLE_RATE: options.rate }),
        ...(options.init === "bare" ? { PROBE_BARE_INIT: "1" } : {}),
      },
    });
    const answers: Record<string, string>[] = [];
    try {
      for (const [path, headers] of options.requests) {
        const response = await fetch(`http://127.0.0.1:${child.port}${path}`, {
          headers: headers(answers),
        });
        answers.push((await response.json()) as Record<string, string>);
      }
    } finally {
      await child.finish();
    }
    const sent = sink
      .envelopes()
      .flatMap(({ header, items }) =>
        payloadsOf(items, "transaction").map(
          (payload) => [payload.transaction ?? "", { header, payload }] as const,
        ),
      );
    // A name per request: two transactions under one name would hide each other below.
    expect(new Set(sent.map(([name]) => name)).size).toBe(sent.length);
    return {
      answers,
      transactions: Object.fromEntries(
        sent.map(([name, { payload }]) => [name, payload.contexts?.trace?.trace_id]),
      ),
      records: Object.fromEntries(
        sent.map(([name, { header }]) => [name, header.trace as Record<string, unknown>]),
      ),
    };
  } finally {
    await sink.close();
  }
}
const OWN_TRACE_ID = expect.stringMatching(/^(?!0123456789abcdef)[0-9a-f]{32}$/);

describe("instrument.server.mjs whose trace the server continues", () => {
  it("with SENTRY_TRACES_SAMPLE_RATE=0 sends the transaction of a caller that names its own organisation and of no other", async () => {
    const { transactions, records } = await captureContinuation({
      dsn: "organisation",
      rate: "0",
      requests: [
        ["/no-header", () => ({})],
        ["/no-baggage", () => callerHeaders("1", "no-baggage")],
        ["/unnamed", () => callerHeaders("1", "unnamed")],
        ["/other", () => callerHeaders("1", OTHER_ORG_ID)],
        ["/own-unsampled", () => callerHeaders("0", PROBE_ORG_ID)],
        ["/own", () => callerHeaders("1", PROBE_ORG_ID)],
      ],
    });

    expect(transactions).toEqual({ "GET /own": CALLER_TRACE_ID });
    // The continued trace travels under the caller's closed-shape values: its
    // decision, its draw, and the organisation id, which fits the shape.
    expect(records["GET /own"]).toMatchObject({
      trace_id: CALLER_TRACE_ID,
      org_id: PROBE_ORG_ID,
      sampled: "true",
      sample_rand: "0",
    });
  });

  it("at the default rate starts a trace of its own for a caller that names another organisation or none, and continues its own organisation's, the page's included", async () => {
    const { answers, transactions, records } = await captureContinuation({
      dsn: "organisation",
      requests: [
        // A caller's "not sampled" is not taken either: the server decides.
        ["/unnamed-unsampled", () => callerHeaders("0", "unnamed")],
        ["/other", () => callerHeaders("1", OTHER_ORG_ID)],
        ["/own-unsampled", () => callerHeaders("0", PROBE_ORG_ID)],
        // A document request, and the page's own request after it: the trace
        // data the server gave the page, sent back as the page sends it.
        ["/document", () => ({})],
        [
          "/from-page",
          ([, , , page]) => ({
            "sentry-trace": page?.["sentry-trace"] ?? "",
            baggage: page?.baggage ?? "",
          }),
        ],
      ],
    });

    // What the page was given names the organisation and a decision.
    const page = answers[3];
    expect(page?.["sentry-trace"]).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-1$/);
    expect(sentryBaggageOf({ baggage: page?.baggage })).toMatchObject({ org_id: PROBE_ORG_ID });
    const pageTraceId = page?.["sentry-trace"]?.slice(0, 32);
    expect(transactions).toEqual({
      "GET /unnamed-unsampled": OWN_TRACE_ID,
      "GET /other": OWN_TRACE_ID,
      "GET /document": pageTraceId,
      "GET /from-page": pageTraceId,
    });
    expect(pageTraceId).toEqual(OWN_TRACE_ID);
    // Nor is the draw of a caller it does not continue: both sent 0, the draw
    // the first test above shows a continued trace keeps.
    for (const name of ["GET /unnamed-unsampled", "GET /other"]) {
      expect(records[name]?.sample_rand).toEqual(RATE);
      expect(records[name]?.sample_rand).not.toBe("0");
    }
  });

  it("under a DSN that names no organisation continues a caller that names none, and not one that names any", async () => {
    const { transactions } = await captureContinuation({
      dsn: "plain",
      rate: "0",
      requests: [
        ["/named", () => callerHeaders("1", PROBE_ORG_ID)],
        ["/unnamed", () => callerHeaders("1", "unnamed")],
      ],
    });

    expect(transactions).toEqual({ "GET /unnamed": CALLER_TRACE_ID });
  });

  // Sensitivity control: the SDK's own init at rate 0, without the option,
  // continues a sampled trace whose caller sent no `baggage`. If this goes
  // red, an SDK default moved and the first test above may be looking at
  // nothing.
  it("control: a bare init at rate 0 sends the transaction of a caller that sent no baggage", async () => {
    const { transactions } = await captureContinuation({
      dsn: "organisation",
      init: "bare",
      requests: [
        ["/no-header", () => ({})],
        ["/no-baggage", () => callerHeaders("1", "no-baggage")],
      ],
    });

    expect(transactions).toEqual({ "GET /no-baggage": CALLER_TRACE_ID });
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

describe("instrument.server.mjs fetch records", () => {
  it("puts each caller's one record on its own event, scheme and host only, over one shared connection", async () => {
    const { origin, connections, records } = await captureFetchCallers({
      cwd: WEB_ROOT,
      nodeArgs: ["--import", "./instrument.server.mjs"],
      sdk: "@sentry/react-router",
    });

    // The premise: every call after the first arrived on the first's connection.
    expect(Object.keys(connections).sort()).toEqual(Object.values(FETCH_CALLERS).sort());
    expect(new Set(Object.values(connections)).size).toBe(1);
    for (const [who, method] of Object.entries(FETCH_CALLERS)) {
      expect(records[who as FetchCaller], who).toEqual([{ url: origin, method }]);
    }
  });

  // Sensitivity control: the SDK's own init with no `beforeBreadcrumb` leaves the record where the SDK puts
  // it — b's on a's event. If this goes red the SDK, Node or undici changed
  // where the record lands: when b's event carries its own record here, the
  // init's hook is no longer needed.
  it("control: without the hook, the opener's event carries the later caller's record and that caller's none", async () => {
    const { connections, records } = await captureFetchCallers({
      cwd: WEB_ROOT,
      sdk: "@sentry/react-router",
      init: "Sentry.init({ dsn: process.env.SENTRY_DSN, tracesSampleRate: 1 });",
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
      cwd: WEB_ROOT,
      nodeArgs: ["--import", "./instrument.server.mjs"],
      script: SUBSCRIBERS_PROBE,
      env: {},
    });
    await child.finish();

    expect(child.port).toBe(0);
  });
});
