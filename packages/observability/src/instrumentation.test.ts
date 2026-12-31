import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { type AddressInfo, createServer as createTcpServer, type Socket } from "node:net";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import {
  context,
  createContextKey,
  diag,
  propagation,
  ROOT_CONTEXT,
  trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { APICallError, generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  SHUTDOWN_DEADLINE_MS,
  shutdownObservability,
  shutdownWithin,
  startObservability,
} from "./instrumentation";
import { LANE_LATENCY_SPAN_NAME, recordLaneLatency } from "./lane-latency";
import { ownTracer, seatOwnProvider } from "./own-tracer";
import { PROVIDER_FAILURE_ATTRIBUTE, recordProviderFailure } from "./provider-failure";
import { REDACTED_ERROR_VALUE, RedactingSpanProcessor } from "./redaction";
import { telemetrySettings } from "./telemetry";

/**
 * What `startObservability()` registers in the OpenTelemetry API — a context
 * manager when none is there, and nothing else — and what leaves the process,
 * read from the API's globals and from the wire. Every export goes to a server
 * this file starts on 127.0.0.1; no other socket is opened.
 */

const BACKEND_ENV = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_BASE_URL",
];

type Received = {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
  bytes: number;
  body: Buffer;
};

let sink: Server;
let origin: string;
let received: Received[];
let warn: MockInstance<typeof console.warn>;
// Every registration the API refused, as the line it reports the refusal in.
let refused: string[];

beforeEach(async () => {
  for (const key of BACKEND_ENV) vi.stubEnv(key, undefined);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  refused = [];
  const note = (message: unknown) => {
    if (String(message).includes("Attempted duplicate registration")) refused.push(String(message));
  };
  diag.setLogger(
    { error: note, warn: note, info: () => {}, debug: () => {}, verbose: () => {} },
    { suppressOverrideMessage: true },
  );
  received = [];
  sink = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      received.push({
        method: request.method,
        path: request.url,
        headers: request.headers,
        bytes: body.length,
        body,
      });
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.useRealTimers();
  await shutdownObservability();
  // The API keeps a registered global until it is disabled; each test states
  // its own registration.
  trace.disable();
  context.disable();
  propagation.disable();
  diag.disable();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  sink.closeAllConnections();
  await new Promise<void>((resolve) => sink.close(() => resolve()));
});

function useOtlpBranch(): void {
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", origin);
}

const tracePosts = (path: string) =>
  received.filter((request) => request.method === "POST" && request.path === path);

/** A span on this package's tracer, the one `telemetrySettings()` hands the AI SDK. */
const startOwnSpan = (name: string) => telemetrySettings("probe").tracer.startSpan(name);

const CARRIED = createContextKey("carried");
/** Whether the registered context manager carries a value across an `await`. */
const carriesAcrossAwait = () =>
  context.with(ROOT_CONTEXT.setValue(CARRIED, "carried"), async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return context.active().getValue(CARRIED) === "carried";
  });

/** Another library's registration of all three globals, each one recognisable. */
function seatThreeGlobals() {
  const exporter = new InMemorySpanExporter();
  trace.setGlobalTracerProvider(
    new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }),
  );
  const entered = { count: 0 };
  class SeatedContextManager extends AsyncLocalStorageContextManager {
    override with: AsyncLocalStorageContextManager["with"] = (...args) => {
      entered.count += 1;
      return super.with(...args);
    };
  }
  context.setGlobalContextManager(new SeatedContextManager().enable());
  propagation.setGlobalPropagator({
    inject: () => {},
    extract: (carried) => carried,
    fields: () => ["x-seated"],
  });
  return { exporter, entered };
}

describe("startObservability — what it registers", () => {
  it("returns false, quietly, and registers and starts nothing when no backend is configured", async () => {
    expect(startObservability()).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(startOwnSpan("unconfigured").isRecording()).toBe(false);
    expect(await carriesAcrossAwait()).toBe(false);
    expect(trace.setGlobalTracerProvider(new TracerProvider())).toBe(true);
    expect(propagation.fields()).toEqual([]);
  });

  it("leaves the tracer provider and propagator seats free: the API's tracer records nothing, and another library registers both afterwards", () => {
    useOtlpBranch();
    expect(startObservability()).toBe(true);
    expect(warn).not.toHaveBeenCalled();

    expect(trace.getTracer("probe").startSpan("on the API's tracer").isRecording()).toBe(false);
    expect(propagation.fields()).toEqual([]);
    const carrier: Record<string, string> = {};
    telemetrySettings("probe").tracer.startActiveSpan("outgoing", (span) => {
      propagation.inject(context.active(), carrier);
      span.end();
    });
    expect(carrier).toEqual({});
    expect(trace.setGlobalTracerProvider(new TracerProvider())).toBe(true);
    expect(
      propagation.setGlobalPropagator({
        inject: () => {},
        extract: (carried) => carried,
        fields: () => ["x-late"],
      }),
    ).toBe(true);
    expect(refused).toEqual([]);
  });

  it("starts its own spans recording, on the SDK's default sampler and not the environment's: OTEL_TRACES_SAMPLER=always_off still records", () => {
    useOtlpBranch();
    vi.stubEnv("OTEL_TRACES_SAMPLER", "always_off");
    startObservability();
    const span = startOwnSpan("sampled");
    expect(span.isRecording()).toBe(true);
    span.end();
  });

  it("registers a context manager when none is: a value survives an await, and a later registration is refused", async () => {
    useOtlpBranch();
    expect(await carriesAcrossAwait()).toBe(false);
    startObservability();
    expect(await carriesAcrossAwait()).toBe(true);
    expect(refused).toEqual([]);
    expect(context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())).toBe(
      false,
    );
    // And that refusal is one this file hears about.
    expect(refused).toEqual([expect.stringContaining("API: context")]);
  });

  it("starts beside three globals another library registered: true and no line, no registration attempted, the seated three keep answering, and only its own span is sent", async () => {
    useOtlpBranch();
    const { exporter, entered } = seatThreeGlobals();

    expect(startObservability()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(refused).toEqual([]);

    trace.getTracer("probe").startSpan("to the seated provider").end();
    startOwnSpan("to this package's provider").end();
    expect(exporter.getFinishedSpans().map(({ name }) => name)).toEqual(["to the seated provider"]);
    const before = entered.count;
    expect(await carriesAcrossAwait()).toBe(true);
    expect(entered.count).toBe(before + 1);
    expect(propagation.fields()).toEqual(["x-seated"]);
    await shutdownObservability();
    expect(tracePosts("/v1/traces")).toHaveLength(1);
  });

  it("is idempotent: a second call returns true and keeps the processor the first one built", async () => {
    useOtlpBranch();
    expect(startObservability()).toBe(true);
    startOwnSpan("before the second call").end();
    expect(startObservability()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    // The span sits in the first call's batch; a rebuilt processor would be
    // the one flushed here, and it would hold nothing.
    await shutdownObservability();
    expect(tracePosts("/v1/traces")).toHaveLength(1);
  });
});

describe("shutdownObservability — what it ends and what it leaves", () => {
  it("ends tracing: a span started after it is not recorded and nothing more is sent", async () => {
    useOtlpBranch();
    startObservability();
    startOwnSpan("first run").end();
    await shutdownObservability();
    expect(tracePosts("/v1/traces")).toHaveLength(1);

    const span = startOwnSpan("after the shutdown");
    expect(span.isRecording()).toBe(false);
    span.end();
    await shutdownObservability();
    expect(tracePosts("/v1/traces")).toHaveLength(1);
  });

  it("lets tracing start again: start, span, shutdown, start, span — each run's span is sent", async () => {
    useOtlpBranch();
    expect(startObservability()).toBe(true);
    startOwnSpan("first run").end();
    await shutdownObservability();
    expect(tracePosts("/v1/traces")).toHaveLength(1);

    expect(startObservability()).toBe(true);
    const span = startOwnSpan("second run");
    expect(span.isRecording()).toBe(true);
    span.end();
    await shutdownObservability();
    expect(tracePosts("/v1/traces")).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
    expect(refused).toEqual([]);
  });

  it("leaves the context manager it registered, and the two seats it never took", async () => {
    useOtlpBranch();
    expect(startObservability()).toBe(true);
    await shutdownObservability();

    expect(await carriesAcrossAwait()).toBe(true);
    expect(propagation.fields()).toEqual([]);
    expect(trace.setGlobalTracerProvider(new TracerProvider())).toBe(true);
  });

  it("leaves three globals another library registered, with a backend configured and without one", async () => {
    const { exporter, entered } = seatThreeGlobals();
    expect(startObservability()).toBe(false);
    await shutdownObservability();
    useOtlpBranch();
    expect(startObservability()).toBe(true);
    await shutdownObservability();

    expect(warn).not.toHaveBeenCalled();
    trace.getTracer("probe").startSpan("to the seated provider").end();
    expect(exporter.getFinishedSpans()).toHaveLength(1);
    const before = entered.count;
    expect(await carriesAcrossAwait()).toBe(true);
    expect(entered.count).toBe(before + 1);
    expect(propagation.fields()).toEqual(["x-seated"]);
    expect(received).toEqual([]);
  });

  it("is a no-op in a process where nothing started: flushed, and nothing written", async () => {
    await expect(shutdownObservability()).resolves.toBe("flushed");
    expect(warn).not.toHaveBeenCalled();
    expect(await carriesAcrossAwait()).toBe(false);
  });
});

describe("shutdownObservability — when the backend does not take the spans", () => {
  const undelivered = (reason: string) =>
    `[observability] spans buffered at shutdown were not delivered: ${reason}`;
  const ANSWER_MARK = "mark-in-the-answer";

  /** A backend of this test's own, closed when the test ends. */
  const backends: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of backends.splice(0)) await close();
  });

  /** Answers every request 400, with a body that carries a mark. */
  async function refusingBackend(): Promise<string> {
    const server = createServer((request, response) => {
      request.resume().on("end", () => {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: ANSWER_MARK }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    backends.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** Accepts every connection and never answers. */
  async function silentBackend(): Promise<string> {
    const accepted: Socket[] = [];
    const server = createTcpServer((socket) => {
      accepted.push(socket);
      socket.on("error", () => {});
      socket.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    backends.push(async () => {
      for (const socket of accepted) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** Tracing starts again and delivers: the next run's span is one POST to the living backend. */
  async function expectFreshStartDelivers(): Promise<void> {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", origin);
    expect(startObservability()).toBe(true);
    const span = startOwnSpan("next run");
    expect(span.isRecording()).toBe(true);
    span.end();
    await expect(shutdownObservability()).resolves.toBe("flushed");
    expect(tracePosts("/v1/traces")).toHaveLength(1);
  }

  it("waits SHUTDOWN_DEADLINE_MS — two seconds — and not a millisecond less, then resolves abandoned with the one line", async () => {
    expect(SHUTDOWN_DEADLINE_MS).toBe(2000);
    useOtlpBranch();
    startObservability();
    vi.spyOn(RedactingSpanProcessor.prototype, "forceFlush").mockReturnValue(new Promise(() => {}));
    const shutdown = vi.spyOn(RedactingSpanProcessor.prototype, "shutdown").mockResolvedValue();
    vi.useFakeTimers();

    let outcome: string | undefined;
    void shutdownObservability().then((resolved) => {
      outcome = resolved;
    });
    await vi.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS - 1);
    expect(outcome).toBeUndefined();
    expect(shutdown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe("abandoned");
    expect(warn).toHaveBeenCalledExactlyOnceWith(undelivered("deadline"));
    // The processor is closed behind the export nobody waits for any more.
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it("leaves no timer behind when the flush ends before the deadline", async () => {
    useOtlpBranch();
    startObservability();
    vi.useFakeTimers();
    await expect(shutdownObservability()).resolves.toBe("flushed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("abandons a backend that never answers: the one line, then silence when the exporter gives up; tracing starts again", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", await silentBackend());
    vi.stubEnv("OTEL_EXPORTER_OTLP_TIMEOUT", "300");
    startObservability();
    startOwnSpan("never delivered").end();
    const flush = vi.spyOn(RedactingSpanProcessor.prototype, "forceFlush");

    const closing = shutdownWithin(50);
    expect(startOwnSpan("started before the call resolved").isRecording()).toBe(false);
    await expect(closing).resolves.toBe("abandoned");
    expect(warn).toHaveBeenCalledExactlyOnceWith(undelivered("deadline"));

    // The export it stopped waiting for fails later, on the exporter's own
    // timeout, and that failure is nobody's to report.
    await expect(flush.mock.results[0]?.value).rejects.toBeDefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(warn).toHaveBeenCalledOnce();
    await expectFreshStartDelivers();
  });

  it("drops what the backend refuses: the status in the one line and nothing of the answer, the processor shut down once; tracing starts again", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", await refusingBackend());
    startObservability();
    startOwnSpan("refused").end();
    const shutdown = vi.spyOn(RedactingSpanProcessor.prototype, "shutdown");

    const closing = shutdownObservability();
    expect(startOwnSpan("started before the call resolved").isRecording()).toBe(false);
    await expect(closing).resolves.toBe("dropped");
    expect(warn).toHaveBeenCalledExactlyOnceWith(undelivered("http 400"));
    expect(shutdown).toHaveBeenCalledOnce();
    await expectFreshStartDelivers();
  });

  it("answers two overlapping calls with one outcome: one flush, one line", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", await refusingBackend());
    startObservability();
    startOwnSpan("refused").end();
    const flush = vi.spyOn(RedactingSpanProcessor.prototype, "forceFlush");

    const first = shutdownObservability();
    const second = shutdownObservability();
    expect(await Promise.all([first, second])).toEqual(["dropped", "dropped"]);
    expect(flush).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    // Once it has resolved, the next call answers for itself again.
    await expect(shutdownObservability()).resolves.toBe("flushed");
    expect(warn).toHaveBeenCalledOnce();
  });

  const SECRET =
    "connect ECONNREFUSED 10.1.2.3:4318 https://backend.example/v1/traces?token=secret";
  const throwingCode = Object.defineProperty(new Error(SECRET), "code", {
    get: () => {
      throw new Error(SECRET);
    },
  });
  /** An exporter's error as it arrives: the address and the answer on it, beside the `code` under test. */
  const exportError = (code?: unknown) =>
    Object.assign(
      new Error(SECRET),
      { data: SECRET, address: "10.1.2.3", port: 4318 },
      code === undefined ? {} : { code },
    );
  it("shuts down a provider started while an earlier shutdown is still waiting, and a call after that joins the later shutdown", async () => {
    useOtlpBranch();
    startObservability();
    let refuse: (error: unknown) => void = () => {};
    const flush = vi
      .spyOn(RedactingSpanProcessor.prototype, "forceFlush")
      .mockReturnValueOnce(new Promise(() => {}))
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          refuse = reject;
        }),
      );
    const earlier = shutdownWithin(50);

    expect(startObservability()).toBe(true);
    const later = shutdownObservability();
    expect(flush).toHaveBeenCalledTimes(2);
    await expect(earlier).resolves.toBe("abandoned");
    // The earlier one is over; the one still waiting is the later one.
    const joined = shutdownObservability();
    refuse(exportError(400));
    expect(await Promise.all([later, joined])).toEqual(["dropped", "dropped"]);
    expect(warn.mock.calls).toEqual([[undelivered("deadline")], [undelivered("http 400")]]);
  });

  it("counts one deadline from the call, for the flush and the provider's shutdown together", async () => {
    useOtlpBranch();
    startObservability();
    vi.useFakeTimers();
    vi.spyOn(RedactingSpanProcessor.prototype, "forceFlush").mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, SHUTDOWN_DEADLINE_MS - 1)),
    );
    vi.spyOn(RedactingSpanProcessor.prototype, "shutdown").mockReturnValue(new Promise(() => {}));

    let outcome: string | undefined;
    void shutdownObservability().then((resolved) => {
      outcome = resolved;
    });
    await vi.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS - 1);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe("abandoned");
    expect(warn.mock.calls).toEqual([[undelivered("deadline")]]);
  });

  it("still resolves when the line cannot be written", async () => {
    useOtlpBranch();
    startObservability();
    vi.spyOn(RedactingSpanProcessor.prototype, "forceFlush").mockRejectedValue(exportError(400));
    warn.mockImplementation(() => {
      throw new Error("the console is gone");
    });

    await expect(shutdownObservability()).resolves.toBe("dropped");
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([
    ["an HTTP status", exportError(400), "http 400"],
    ["the lowest status", exportError(100), "http 100"],
    ["the highest status", exportError(599), "http 599"],
    ["a number below the statuses", exportError(99), "unknown"],
    ["a number above the statuses", exportError(600), "unknown"],
    ["a fraction", exportError(400.5), "unknown"],
    ["a status written as a string", exportError("400"), "unknown"],
    ["a Node error code", exportError("ECONNREFUSED"), "ECONNREFUSED"],
    ["a Node error code with an underscore", exportError("ERR_INVALID_URL"), "ERR_INVALID_URL"],
    ["a lower-case code", exportError("econnrefused"), "unknown"],
    ["an upper-case code that does not start with E", exportError("CONNREFUSED"), "unknown"],
    ["the letter E alone", exportError("E"), "unknown"],
    ["a code that goes on into a sentence", exportError(`E ${SECRET}`), "unknown"],
    ["a code shaped like a host and port", exportError("EHOST.EXAMPLE:4318"), "unknown"],
    ["a sentence for a code", exportError(SECRET), "unknown"],
    ["an error without a code", exportError(), "unknown"],
    ["an error whose code throws when read", throwingCode, "unknown"],
    ["a string", SECRET, "unknown"],
    ["undefined", undefined, "unknown"],
    ["null", null, "unknown"],
  ])(
    "names a failed flush — %s — as %j and writes nothing else of it",
    async (_label, thrown, reason) => {
      useOtlpBranch();
      startObservability();
      vi.spyOn(RedactingSpanProcessor.prototype, "forceFlush").mockRejectedValue(thrown);

      await expect(shutdownObservability()).resolves.toBe("dropped");
      expect(warn.mock.calls).toEqual([[undelivered(reason)]]);
    },
  );

  it("drops, and still resolves, when the flush throws instead of rejecting", async () => {
    useOtlpBranch();
    startObservability();
    vi.spyOn(RedactingSpanProcessor.prototype, "forceFlush").mockImplementation(() => {
      throw Object.assign(new Error(SECRET), { code: "EPIPE" });
    });
    const shutdown = vi.spyOn(RedactingSpanProcessor.prototype, "shutdown");

    await expect(shutdownObservability()).resolves.toBe("dropped");
    expect(warn.mock.calls).toEqual([[undelivered("EPIPE")]]);
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it("drops when the provider's shutdown fails after a flush that succeeded, and swallows a shutdown failure after a failed flush", async () => {
    useOtlpBranch();
    startObservability();
    const shutdown = vi
      .spyOn(RedactingSpanProcessor.prototype, "shutdown")
      .mockRejectedValue(Object.assign(new Error(SECRET), { code: 503 }));
    await expect(shutdownObservability()).resolves.toBe("dropped");
    expect(warn.mock.calls).toEqual([[undelivered("http 503")]]);

    startObservability();
    vi.spyOn(RedactingSpanProcessor.prototype, "forceFlush").mockRejectedValue(
      Object.assign(new Error(SECRET), { code: "ECONNRESET" }),
    );
    await expect(shutdownObservability()).resolves.toBe("dropped");
    expect(warn.mock.calls).toEqual([[undelivered("http 503")], [undelivered("ECONNRESET")]]);
    expect(shutdown).toHaveBeenCalledTimes(2);
  });
});

describe("startObservability — what leaves the process", () => {
  const LANGFUSE_TRACES = "/api/public/otel/v1/traces";
  const AI_SPAN = "ai.generateText";
  const LANE = "slot_proposal_to_response";
  const LATENCY_MS = 1234;
  const OUTCOME_AT = new Date("2026-08-01T00:00:12.345Z");
  const EVENT_AT = new Date(OUTCOME_AT.getTime() - LATENCY_MS);

  function useLangfuseBranch(): void {
    vi.stubEnv("LANGFUSE_PUBLIC_KEY", "pk-lf-test");
    vi.stubEnv("LANGFUSE_SECRET_KEY", "sk-lf-test");
    vi.stubEnv("LANGFUSE_BASE_URL", origin);
  }

  /** One span of each kind this package starts: the AI SDK tracer's, and a lane record. */
  function startOneOfEachKind(): void {
    // The AI SDK's outer span carries no `gen_ai.*` attribute.
    startOwnSpan(AI_SPAN).end();
    recordLaneLatency(LANE, { eventAt: EVENT_AT, outcomeAt: OUTCOME_AT });
  }

  type OtlpJson = {
    resourceSpans: Array<{
      scopeSpans: Array<{
        spans: Array<{
          name: string;
          attributes: Array<{ key: string; value: Record<string, unknown> }>;
        }>;
      }>;
    }>;
  };
  /** The spans of one export as the Langfuse branch writes it (OTLP as JSON): name and attributes. */
  const spansOf = (post: Received | undefined) =>
    (JSON.parse(post?.body.toString("utf8") ?? "{}") as Partial<OtlpJson>).resourceSpans?.flatMap(
      ({ scopeSpans }) =>
        scopeSpans.flatMap(({ spans }) =>
          spans.map(({ name, attributes }) => ({
            name,
            attributes: Object.fromEntries(
              attributes.map(({ key, value }) => [key, Object.values(value)[0]]),
            ),
          })),
        ),
    ) ?? [];
  const namesOf = (post: Received | undefined) =>
    spansOf(post)
      .map(({ name }) => name)
      .sort();

  it("OTLP branch: one ended span is one POST /v1/traces at shutdown", async () => {
    useOtlpBranch();
    startObservability();
    startOwnSpan("exported").end();
    expect(received).toEqual([]);
    await expect(shutdownObservability()).resolves.toBe("flushed");
    expect(warn).not.toHaveBeenCalled();
    expect(received.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "POST", path: "/v1/traces" },
    ]);
    expect(received[0]?.bytes).toBeGreaterThan(0);
  });

  it("Langfuse branch: an AI SDK span and a lane record are one POST /api/public/otel/v1/traces at shutdown, holding exactly those two", async () => {
    useLangfuseBranch();
    expect(startObservability()).toBe(true);
    startOneOfEachKind();
    await expect(shutdownObservability()).resolves.toBe("flushed");
    expect(warn).not.toHaveBeenCalled();
    expect(received.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "POST", path: LANGFUSE_TRACES },
    ]);
    expect(namesOf(received[0])).toEqual([AI_SPAN, LANE_LATENCY_SPAN_NAME]);
  });

  it("OTLP branch: the same two are one POST /v1/traces, and nothing of the Langfuse processor is on them", async () => {
    useOtlpBranch();
    startObservability();
    startOneOfEachKind();
    await expect(shutdownObservability()).resolves.toBe("flushed");
    expect(received.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "POST", path: "/v1/traces" },
    ]);
    // This branch writes protobuf: a name is read as the bytes it is.
    const wire = received[0]?.body.toString("latin1");
    expect(wire).toContain(AI_SPAN);
    expect(wire).toContain(LANE_LATENCY_SPAN_NAME);
    expect(wire).toContain(LANE);
    expect(wire).not.toContain("langfuse.");
  });

  it("Langfuse branch: a span this package starts on a scope neither of those two carries is exported as well", async () => {
    useLangfuseBranch();
    startObservability();
    // A scope that shares no name, prefix or attribute with the two above.
    ownTracer("a-scope-nothing-names").startSpan("a third kind").end();
    await expect(shutdownObservability()).resolves.toBe("flushed");
    expect(namesOf(received[0])).toEqual(["a third kind"]);
  });

  it("Langfuse branch: the lane record carries its two attributes and the three the Langfuse processor adds to it, and no other", async () => {
    useLangfuseBranch();
    vi.stubEnv("LANGFUSE_TRACING_ENVIRONMENT", "probe-environment");
    vi.stubEnv("LANGFUSE_RELEASE", "v0.0.0-probe");
    startObservability();
    startOneOfEachKind();
    await shutdownObservability();

    const lane = spansOf(received[0]).filter(({ name }) => name === LANE_LATENCY_SPAN_NAME);
    expect(lane.map(({ attributes }) => attributes)).toEqual([
      {
        "langfuse.environment": "probe-environment",
        "langfuse.internal.is_app_root": true,
        "langfuse.release": "v0.0.0-probe",
        "mw.latency_ms": LATENCY_MS,
        "mw.reaction_lane": LANE,
      },
    ]);
  });

  // A model call a provider refuses, through the AI SDK itself: the SDK writes
  // the error on the call's outer span and on the attempt's. The mark stands
  // for the provider's wording and has no key's shape.
  const WORDING_MARK = "provider-wording-mark";
  const ERROR_TYPE = "AI_APICallError";
  const refusedCall = () =>
    generateText({
      model: new MockLanguageModelV3({
        doGenerate: async () => {
          throw new APICallError({
            message: `refused: ${WORDING_MARK}`,
            url: "http://127.0.0.1/",
            requestBodyValues: {},
            statusCode: 401,
            isRetryable: false,
          });
        },
      }),
      prompt: "probe-prompt",
      experimental_telemetry: telemetrySettings("probe"),
    });

  type OtlpErrorJson = {
    resourceSpans: Array<{
      scopeSpans: Array<{
        spans: Array<{
          name: string;
          status?: { code?: number; message?: string };
          events?: Array<{
            name: string;
            attributes: Array<{ key: string; value: Record<string, unknown> }>;
          }>;
        }>;
      }>;
    }>;
  };
  /** What each span of one Langfuse-branch export says of an error: status, and its events. */
  const errorsOf = (post: Received | undefined) =>
    (
      (JSON.parse(post?.body.toString("utf8") ?? "{}") as Partial<OtlpErrorJson>).resourceSpans ??
      []
    )
      .flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans))
      .map(({ name, status, events }) => ({
        name,
        status,
        events: (events ?? []).map((event) => ({
          name: event.name,
          attributes: Object.fromEntries(
            event.attributes.map(({ key, value }) => [key, Object.values(value)[0]]),
          ),
        })),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

  it("Langfuse branch: a refused model call's two spans say the error's type and that they failed, and nothing of its text", async () => {
    vi.stubEnv("MW_TELEMETRY_RECORD_IO", undefined);
    useLangfuseBranch();
    startObservability();
    await expect(refusedCall()).rejects.toThrow(WORDING_MARK);
    await expect(shutdownObservability()).resolves.toBe("flushed");

    expect(received).toHaveLength(1);
    expect(received[0]?.body.toString("utf8")).not.toContain(WORDING_MARK);
    const failed = {
      // OTLP's STATUS_CODE_ERROR.
      status: { code: 2, message: ERROR_TYPE },
      events: [
        {
          name: "exception",
          attributes: {
            "exception.type": ERROR_TYPE,
            "exception.message": REDACTED_ERROR_VALUE,
            "exception.stacktrace": REDACTED_ERROR_VALUE,
          },
        },
      ],
    };
    expect(errorsOf(received[0])).toEqual([
      { name: "ai.generateText", ...failed },
      { name: "ai.generateText.doGenerate", ...failed },
    ]);
  });

  it("OTLP branch: a refused model call's export holds the error's type and nothing of its text", async () => {
    vi.stubEnv("MW_TELEMETRY_RECORD_IO", undefined);
    useOtlpBranch();
    startObservability();
    await expect(refusedCall()).rejects.toThrow(WORDING_MARK);
    await expect(shutdownObservability()).resolves.toBe("flushed");

    expect(received).toHaveLength(1);
    // This branch writes protobuf: a string is read as the bytes it is.
    const wire = received[0]?.body.toString("latin1");
    expect(wire).not.toContain(WORDING_MARK);
    expect(wire).toContain(ERROR_TYPE);
    expect(wire).toContain(REDACTED_ERROR_VALUE);
  });

  // The same refused call, made the way the model seam makes it: the attempt
  // names what the provider answered before it throws.
  const FAILURE_WORD = "provider_401";
  const refusedCallNamingItsFailure = () =>
    generateText({
      model: new MockLanguageModelV3({
        doGenerate: async () => {
          recordProviderFailure(FAILURE_WORD);
          throw new APICallError({
            message: `refused: ${WORDING_MARK}`,
            url: "http://127.0.0.1/",
            requestBodyValues: {},
            statusCode: 401,
            isRetryable: false,
          });
        },
      }),
      prompt: "probe-prompt",
      experimental_telemetry: telemetrySettings("probe"),
    });

  it("Langfuse branch: a refused model call's attempt span carries the provider-failure word, its outer span does not, and nothing of the error's text leaves", async () => {
    vi.stubEnv("MW_TELEMETRY_RECORD_IO", undefined);
    useLangfuseBranch();
    startObservability();
    await expect(refusedCallNamingItsFailure()).rejects.toThrow(WORDING_MARK);
    await expect(shutdownObservability()).resolves.toBe("flushed");

    expect(received).toHaveLength(1);
    expect(received[0]?.body.toString("utf8")).not.toContain(WORDING_MARK);
    expect(
      spansOf(received[0])
        .map(({ name, attributes }) => [name, attributes[PROVIDER_FAILURE_ATTRIBUTE]])
        .sort(),
    ).toEqual([
      ["ai.generateText", undefined],
      ["ai.generateText.doGenerate", FAILURE_WORD],
    ]);
  });

  it("OTLP branch: a refused model call's export holds the provider-failure attribute and its word, and nothing of the error's text", async () => {
    vi.stubEnv("MW_TELEMETRY_RECORD_IO", undefined);
    useOtlpBranch();
    startObservability();
    await expect(refusedCallNamingItsFailure()).rejects.toThrow(WORDING_MARK);
    await expect(shutdownObservability()).resolves.toBe("flushed");

    expect(received).toHaveLength(1);
    const wire = received[0]?.body.toString("latin1");
    expect(wire).not.toContain(WORDING_MARK);
    expect(wire).toContain(PROVIDER_FAILURE_ATTRIBUTE);
    expect(wire).toContain(FAILURE_WORD);
  });

  // Sensitivity control: with content recording on, the same call's text is
  // on the wire. If this goes red, the AI SDK stopped writing an error's text
  // on its spans and the tests above that find none may be passing over nothing.
  it.each([
    ["Langfuse", useLangfuseBranch],
    ["OTLP", useOtlpBranch],
  ])(
    "control: %s branch, MW_TELEMETRY_RECORD_IO=true — the refused call's text is exported",
    async (_, useBranch) => {
      vi.stubEnv("MW_TELEMETRY_RECORD_IO", "true");
      useBranch();
      startObservability();
      await expect(refusedCall()).rejects.toThrow(WORDING_MARK);
      await expect(shutdownObservability()).resolves.toBe("flushed");

      expect(received).toHaveLength(1);
      expect(received[0]?.body.toString("latin1")).toContain(WORDING_MARK);
    },
  );

  // Sensitivity control: the Langfuse processor as it comes, wrapped and
  // seated the way `startObservability()` seats this package's, keeps the AI
  // SDK span and drops the lane record. If this goes red, the upstream default
  // changed and the Langfuse tests above may be passing over nothing.
  it("control: a Langfuse processor built with no option exports the AI SDK span and not the lane record", async () => {
    useLangfuseBranch();
    const bare = new TracerProvider({
      spanProcessors: [new RedactingSpanProcessor(new LangfuseSpanProcessor())],
    });
    seatOwnProvider(bare);
    try {
      startOneOfEachKind();
      await bare.forceFlush();
    } finally {
      seatOwnProvider(undefined);
      await bare.shutdown();
    }
    expect(received.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "POST", path: LANGFUSE_TRACES },
    ]);
    expect(namesOf(received[0])).toEqual([AI_SPAN]);
  });

  // Contrast: the exporter this package builds for the Langfuse processor —
  // so the export notice can wrap it — puts on the wire what the processor's
  // own would. If this goes red, `@langfuse/otel` changed its exporter and
  // `langfuseExporter()` in instrumentation.ts has to follow.
  it("contrast: this package's Langfuse exporter sends what the processor's own does — method, path, header names, Authorization and the x-langfuse-* values", async () => {
    useLangfuseBranch();
    vi.stubEnv("LANGFUSE_TIMEOUT", "7");
    const bare = new TracerProvider({
      spanProcessors: [
        new RedactingSpanProcessor(new LangfuseSpanProcessor({ shouldExportSpan: () => true })),
      ],
    });
    seatOwnProvider(bare);
    try {
      startOwnSpan("through the processor's own exporter").end();
      await bare.forceFlush();
    } finally {
      seatOwnProvider(undefined);
      await bare.shutdown();
    }
    expect(startObservability()).toBe(true);
    startOwnSpan("through this package's exporter").end();
    await expect(shutdownObservability()).resolves.toBe("flushed");

    const onTheWire = ({ method, path, headers }: Received) => ({
      method,
      path,
      names: Object.keys(headers).sort(),
      authorization: headers.authorization,
      langfuse: Object.fromEntries(
        Object.entries(headers).filter(([name]) => name.startsWith("x-langfuse-")),
      ),
    });
    expect(received).toHaveLength(2);
    const [theirs, ours] = received.map(onTheWire);
    expect(ours).toEqual(theirs);
    expect(theirs?.authorization).toBe(
      `Basic ${Buffer.from("pk-lf-test:sk-lf-test").toString("base64")}`,
    );
    expect(Object.keys(theirs?.langfuse ?? {}).sort()).toEqual([
      "x-langfuse-public-key",
      "x-langfuse-sdk-name",
      "x-langfuse-sdk-version",
    ]);
    expect(theirs?.langfuse["x-langfuse-public-key"]).toBe("pk-lf-test");
    expect(warn).not.toHaveBeenCalled();
  });
});
