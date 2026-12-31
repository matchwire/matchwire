import { ownTracer } from "./own-tracer";

/**
 * Reaction-lane latency observation (ADR-0199): the event-driven lanes
 * have no cron monitor by construction (ADR-0198), so the health of the
 * reaction design is measured as the elapsed time from the triggering event
 * to its written outcome, per lane, at the outcome's own write seam.
 *
 * Consumer-safe by construction: this module (the
 * `@matchwire/observability/lane-latency` subpath, the `./scrub` posture)
 * reaches ONLY `@opentelemetry/api` — never the Node tracer SDK — so a
 * consumer's import graph stays free of the exporter bundle. The span goes
 * to the provider `startObservability` built, on this package's own tracer;
 * while tracing is not running the call is a structural no-op — no
 * environment check, no exception.
 */

/** The three reaction lanes — a closed vocabulary, never identifiers or free text. */
export type ReactionLane =
  | "application_to_fit_judgement"
  | "slot_proposal_to_response"
  | "onboarding_to_first_assessment";

/** The one span name every lane-latency record carries. */
export const LANE_LATENCY_SPAN_NAME = "mw.reaction_lane_latency";

/** Span attribute: which {@link ReactionLane} the record belongs to. */
export const LANE_LATENCY_LANE_ATTRIBUTE = "mw.reaction_lane";

/** Span attribute: elapsed milliseconds, clamped to ≥ 0 (clock skew never records negative). */
export const LANE_LATENCY_MS_ATTRIBUTE = "mw.latency_ms";

// Bound to the running provider at each span start: a consumer imports this
// module before tracing starts, and that order is irrelevant.
const LANE_LATENCY_TRACER = ownTracer("@matchwire/observability/lane-latency");

/**
 * Record one event→outcome elapsed time as a span on this package's tracer:
 * `startTime = eventAt`, `endTime = outcomeAt`, and exactly two attributes —
 * the lane word and the clamped elapsed milliseconds. Nothing else is put on
 * the span here: no person/job/slot identifiers and no free text, so the
 * record is PII-free without leaning on the RedactingSpanProcessor. (The
 * Langfuse processor adds its own environment, release and root marks.)
 *
 * `outcomeAt` is a required argument on purpose: every write seam already
 * holds its own `now`, and a hidden clock read here would let the observation
 * disagree with the row it describes.
 */
export function recordLaneLatency(
  lane: ReactionLane,
  times: { eventAt: Date; outcomeAt: Date },
): void {
  const latencyMs = Math.max(0, times.outcomeAt.getTime() - times.eventAt.getTime());
  const span = LANE_LATENCY_TRACER.startSpan(LANE_LATENCY_SPAN_NAME, {
    startTime: times.eventAt,
    attributes: {
      [LANE_LATENCY_LANE_ATTRIBUTE]: lane,
      [LANE_LATENCY_MS_ATTRIBUTE]: latencyMs,
    },
  });
  span.end(times.outcomeAt);
}
