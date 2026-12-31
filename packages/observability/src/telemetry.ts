import type { Tracer } from "@opentelemetry/api";
import { ownTracer } from "./own-tracer";

/** AI SDK `experimental_telemetry` settings (structurally compatible). */
export interface TelemetryConfig {
  isEnabled: boolean;
  recordInputs: boolean;
  recordOutputs: boolean;
  functionId?: string;
  metadata?: Record<string, string | number | boolean>;
  tracer: Tracer;
}

/**
 * The tracer every AI SDK call starts its spans on. The scope name is the one
 * the AI SDK gives its own tracer — by that name the Langfuse processor takes
 * a span's prompt attributes for the AI SDK's; whether a span is exported does
 * not depend on it.
 */
const AI_SDK_TRACER = ownTracer("ai");

/**
 * True only when `MW_TELEMETRY_RECORD_IO` is exactly `"true"` — the single
 * opt-in for recording prompt/output content on LLM spans. Default
 * OFF: third-party trace backends (Langfuse Cloud, ADR-0020 Live activation)
 * sit outside consent/`erasePerson` reach, so resume text and other PII must
 * not land there. `.env.example` sets it for local dev (self-host compose
 * Langfuse — no third-party egress).
 */
export function isTelemetryRecordIOEnabled(): boolean {
  return process.env.MW_TELEMETRY_RECORD_IO === "true";
}

/**
 * Build the `experimental_telemetry` object for an AI SDK call. `functionId`
 * names the operation in Langfuse and `metadata` is attached to the trace.
 *
 * `tracer` is this package's own: the call's spans go to the provider
 * {@link startObservability} built and to no other, as a trace of their own —
 * never under the span of a request in flight, never on a provider another
 * library registered. Until tracing has started, and after it was shut down,
 * the tracer starts nothing. A seam that receives this object passes it on
 * whole; rebuilt field by field it loses the tracer.
 *
 * `recordInputs` / `recordOutputs` are always set explicitly (the AI SDK
 * defaults them to true when omitted): false unless
 * `MW_TELEMETRY_RECORD_IO=true` (see {@link isTelemetryRecordIOEnabled}), so
 * prompt/output content stays off exported spans by default.
 */
export function telemetrySettings(
  functionId: string,
  metadata?: Record<string, string | number | boolean>,
): TelemetryConfig {
  const recordIO = isTelemetryRecordIOEnabled();
  const base = {
    isEnabled: true,
    recordInputs: recordIO,
    recordOutputs: recordIO,
    functionId,
    tracer: AI_SDK_TRACER,
  };
  return metadata ? { ...base, metadata } : base;
}
