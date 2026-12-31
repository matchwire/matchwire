import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isObservabilityEnabled,
  shutdownObservability,
  startObservability,
} from "./instrumentation";
import { seatOwnProvider } from "./own-tracer";
import { telemetrySettings } from "./telemetry";
import { type ProbePeer, startProbePeer } from "./testing/event-capture";

function stashEnv(keys: string[]) {
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) delete process.env[k];
  });
  afterEach(() => {
    for (const k of keys) {
      const v = saved[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

describe("telemetrySettings", () => {
  stashEnv(["MW_TELEMETRY_RECORD_IO"]);

  it("enables telemetry with the function id and this package's tracer, record-off by default", () => {
    const settings = telemetrySettings("match-rationale");
    expect(settings).toEqual({
      isEnabled: true,
      recordInputs: false,
      recordOutputs: false,
      functionId: "match-rationale",
      tracer: { startSpan: expect.any(Function), startActiveSpan: expect.any(Function) },
    });
    // One tracer for every call, whenever the settings are built.
    expect(telemetrySettings("another").tracer).toBe(settings.tracer);
  });

  it("attaches metadata when provided", () => {
    const { tracer, ...rest } = telemetrySettings("scout", { candidateId: "c1" });
    expect(rest).toEqual({
      isEnabled: true,
      recordInputs: false,
      recordOutputs: false,
      functionId: "scout",
      metadata: { candidateId: "c1" },
    });
    expect(tracer).toBe(telemetrySettings("scout").tracer);
  });

  it("records IO when MW_TELEMETRY_RECORD_IO=true", () => {
    process.env.MW_TELEMETRY_RECORD_IO = "true";
    const config = telemetrySettings("x");
    expect(config.recordInputs).toBe(true);
    expect(config.recordOutputs).toBe(true);
  });

  it.each(["1", "TRUE", "True", "yes", "false", ""])(
    'stays record-off for MW_TELEMETRY_RECORD_IO=%j (only exactly "true" opts in)',
    (value) => {
      process.env.MW_TELEMETRY_RECORD_IO = value;
      const config = telemetrySettings("x");
      expect(config.recordInputs).toBe(false);
      expect(config.recordOutputs).toBe(false);
    },
  );
});

describe("isObservabilityEnabled", () => {
  stashEnv(["LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY"]);

  it("is false without credentials", () => {
    expect(isObservabilityEnabled()).toBe(false);
  });

  it("is false with only one key", () => {
    process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-x";
    expect(isObservabilityEnabled()).toBe(false);
  });

  it("is true with both keys", () => {
    process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-x";
    process.env.LANGFUSE_SECRET_KEY = "sk-lf-x";
    expect(isObservabilityEnabled()).toBe(true);
  });
});

/**
 * Where an AI SDK call's spans go when it is handed `telemetrySettings()`: a
 * real `generateText` over a mock model, beside a tracer provider registered
 * in the API the way another library registers its own.
 */
const callModel = () =>
  generateText({
    model: new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text", text: "probe-output" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
        warnings: [],
      }),
    }),
    prompt: "probe-prompt",
    experimental_telemetry: telemetrySettings("probe-function-mark", {
      probeKey: "probe-metadata-mark",
    }),
  });

describe("telemetrySettings — where an AI SDK call's spans go", () => {
  let registered: InMemorySpanExporter;

  beforeEach(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    registered = new InMemorySpanExporter();
    trace.setGlobalTracerProvider(
      new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: registered })] }),
    );
  });

  afterEach(async () => {
    await shutdownObservability();
    seatOwnProvider(undefined);
    trace.disable();
    context.disable();
    vi.unstubAllEnvs();
  });

  it("starts the call's spans on this package's provider as one trace of their own — the inner span under the outer, the outer under nothing — with the function id and the metadata", async () => {
    const own = new InMemorySpanExporter();
    seatOwnProvider(
      new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: own })] }),
    );

    await trace.getTracer("other").startActiveSpan("request", async (request) => {
      await callModel();
      request.end();
    });

    const byName = (name: string) =>
      own.getFinishedSpans().find((span) => span.name === name) as ReadableSpan;
    const outer = byName("ai.generateText");
    const inner = byName("ai.generateText.doGenerate");
    expect(own.getFinishedSpans()).toHaveLength(2);
    expect(outer.parentSpanContext).toBeUndefined();
    expect(inner.parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
    expect(inner.spanContext().traceId).toBe(outer.spanContext().traceId);
    expect(outer.instrumentationScope.name).toBe("ai");
    expect(outer.attributes).toMatchObject({
      "ai.telemetry.functionId": "probe-function-mark",
      "ai.telemetry.metadata.probeKey": "probe-metadata-mark",
    });
    // The provider registered in the API saw its own span and none of the call's.
    expect(registered.getFinishedSpans().map(({ name }) => name)).toEqual(["request"]);
    expect(outer.spanContext().traceId).not.toBe(
      registered.getFinishedSpans()[0]?.spanContext().traceId,
    );
  });

  describe("around startObservability() and shutdownObservability()", () => {
    let peer: ProbePeer;

    beforeEach(async () => {
      peer = await startProbePeer();
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", peer.origin);
    });

    afterEach(() => peer.close());

    it("before the start and after the shutdown the call starts no span on any provider; between them its spans are sent, function id and metadata on them", async () => {
      await callModel();
      expect(registered.getFinishedSpans()).toEqual([]);

      expect(startObservability()).toBe(true);
      await callModel();
      await shutdownObservability();
      expect(peer.received()).toHaveLength(1);
      expect(peer.received()[0]?.body).toContain("ai.generateText.doGenerate");
      expect(peer.received()[0]?.body).toContain("probe-function-mark");
      expect(peer.received()[0]?.body).toContain("probe-metadata-mark");

      await callModel();
      await shutdownObservability();
      expect(peer.received()).toHaveLength(1);
      expect(registered.getFinishedSpans()).toEqual([]);
    });
  });
});
