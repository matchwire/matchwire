/**
 * matchwire observability — an OpenTelemetry seam for LLM tracing. AI SDK
 * telemetry → OTel `gen_ai.*` spans → Langfuse (default) or any OTLP backend
 * (`OTEL_EXPORTER_OTLP_ENDPOINT`, e.g. Phoenix). See docs/decisions/0020.
 */
export {
  type ShutdownOutcome,
  startObservability,
  shutdownObservability,
} from "./instrumentation";
export { telemetrySettings } from "./telemetry";
// PII scrubbing for Sentry (`scrubText` / `scrubSentryEvent`) lives on the
// browser-safe `@matchwire/observability/scrub` subpath — import it from there
// so client bundles never touch the OTel/Node code in this entry.
