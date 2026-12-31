/**
 * The preamble a wire test passes to a probe child as `--import`, before the
 * init under test: registers, in the OpenTelemetry API, a tracer provider that
 * carries this package's export processor — the registration
 * `startObservability()` does not make. Under it every span a library starts
 * on the API's tracer goes to the configured trace backend, which is what the
 * test beside it shows does not happen without it. Its path is
 * `GLOBAL_EXPORT_PREAMBLE` on the `@matchwire/observability/testing` subpath,
 * and the probe flushes the provider through `GLOBAL_EXPORT_FLUSH` before it
 * exits.
 */
import { trace } from "@opentelemetry/api";
import { TracerProvider } from "@opentelemetry/sdk-trace";
import { createSpanProcessor, isObservabilityEnabled } from "../instrumentation";
import { GLOBAL_EXPORT_FLUSH } from "./global-export-flush";

if (isObservabilityEnabled()) {
  const provider = new TracerProvider({ spanProcessors: [createSpanProcessor()] });
  trace.setGlobalTracerProvider(provider);
  (globalThis as Record<symbol, unknown>)[Symbol.for(GLOBAL_EXPORT_FLUSH)] = () =>
    provider.forceFlush();
}
