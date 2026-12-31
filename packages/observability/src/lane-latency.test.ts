import { trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import {
  LANE_LATENCY_LANE_ATTRIBUTE,
  LANE_LATENCY_MS_ATTRIBUTE,
  LANE_LATENCY_SPAN_NAME,
  recordLaneLatency,
} from "./lane-latency";
import { seatOwnProvider } from "./own-tracer";

/**
 * The reaction-lane latency seam (ADR-0199): one span per call on this
 * package's own provider, PII-free attributes, and a structural no-op while
 * tracing is not running — the property every write seam leans on.
 */

const EVENT_AT = new Date("2026-08-01T00:00:00.000Z");
const OUTCOME_AT = new Date("2026-08-01T00:00:12.345Z");

const hrTimeToMs = (time: [number, number]): number => time[0] * 1000 + time[1] / 1e6;

const inMemoryProvider = (exporter: InMemorySpanExporter) =>
  new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

/** Seat a fresh provider, backed by an in-memory exporter, where a started tracing keeps its own. */
function seatInMemoryProvider(): InMemorySpanExporter {
  const exporter = new InMemorySpanExporter();
  seatOwnProvider(inMemoryProvider(exporter));
  return exporter;
}

/** Register a provider in the OpenTelemetry API, the way another library registers its own. */
function registerInMemoryProvider(): InMemorySpanExporter {
  const exporter = new InMemorySpanExporter();
  expect(trace.setGlobalTracerProvider(inMemoryProvider(exporter))).toBe(true);
  return exporter;
}

afterEach(() => {
  // Each test states its own seating and registration.
  seatOwnProvider(undefined);
  trace.disable();
});

describe("recordLaneLatency", () => {
  it("emits one span — startTime=eventAt, endTime=outcomeAt, lane + elapsed-ms attributes", () => {
    const exporter = seatInMemoryProvider();
    recordLaneLatency("slot_proposal_to_response", { eventAt: EVENT_AT, outcomeAt: OUTCOME_AT });

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0];
    if (span === undefined) throw new Error("span missing");
    expect(span.name).toBe(LANE_LATENCY_SPAN_NAME);
    expect(span.instrumentationScope.name).toBe("@matchwire/observability/lane-latency");
    expect(hrTimeToMs(span.startTime)).toBe(EVENT_AT.getTime());
    expect(hrTimeToMs(span.endTime)).toBe(OUTCOME_AT.getTime());
    expect(span.attributes[LANE_LATENCY_LANE_ATTRIBUTE]).toBe("slot_proposal_to_response");
    expect(span.attributes[LANE_LATENCY_MS_ATTRIBUTE]).toBe(
      OUTCOME_AT.getTime() - EVENT_AT.getTime(),
    );
  });

  it("carries the lane vocabulary and the number and NOTHING else — no identifiers, no free text", () => {
    const exporter = seatInMemoryProvider();
    recordLaneLatency("application_to_fit_judgement", { eventAt: EVENT_AT, outcomeAt: OUTCOME_AT });
    recordLaneLatency("onboarding_to_first_assessment", {
      eventAt: EVENT_AT,
      outcomeAt: OUTCOME_AT,
    });

    for (const span of exporter.getFinishedSpans()) {
      expect(Object.keys(span.attributes).sort()).toEqual([
        LANE_LATENCY_MS_ATTRIBUTE,
        LANE_LATENCY_LANE_ATTRIBUTE,
      ]);
      expect(typeof span.attributes[LANE_LATENCY_LANE_ATTRIBUTE]).toBe("string");
      expect(typeof span.attributes[LANE_LATENCY_MS_ATTRIBUTE]).toBe("number");
    }
  });

  it("clamps clock skew (outcomeAt < eventAt) to 0 elapsed ms and does not throw", () => {
    const exporter = seatInMemoryProvider();
    recordLaneLatency("onboarding_to_first_assessment", {
      eventAt: OUTCOME_AT,
      outcomeAt: EVENT_AT,
    });

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes[LANE_LATENCY_MS_ATTRIBUTE]).toBe(0);
  });

  it("is a structural no-op while tracing is not running — nothing throws, and a provider registered in the API receives nothing", () => {
    const registered = registerInMemoryProvider();
    expect(() =>
      recordLaneLatency("application_to_fit_judgement", {
        eventAt: EVENT_AT,
        outcomeAt: OUTCOME_AT,
      }),
    ).not.toThrow();
    expect(registered.getFinishedSpans()).toEqual([]);
  });

  it("goes to this package's provider alone when another one is registered in the API", () => {
    const registered = registerInMemoryProvider();
    const exporter = seatInMemoryProvider();
    recordLaneLatency("application_to_fit_judgement", { eventAt: EVENT_AT, outcomeAt: OUTCOME_AT });

    expect(exporter.getFinishedSpans()).toHaveLength(1);
    expect(registered.getFinishedSpans()).toEqual([]);
  });
});
