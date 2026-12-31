import { base64Encode, getEnv, LANGFUSE_SDK_VERSION } from "@langfuse/core";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { context, createContextKey, ROOT_CONTEXT } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { OTLPTraceExporter as OTLPHttpTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, type SpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { ExportNotice, failureReason, noticingExporter } from "./export-notice";
import { seatOwnProvider } from "./own-tracer";
import { RedactingSpanProcessor } from "./redaction";

let processor: SpanProcessor | undefined;
let provider: TracerProvider | undefined;
// The running provider's export notice; muted when that provider is shut down.
let notice: ExportNotice | undefined;
// The most recent shutdown, while it still waits on the backend: a call that
// finds nothing running joins it instead of answering for spans it never saw.
let closing: Promise<ShutdownOutcome> | undefined;

/**
 * How `shutdownObservability()` ended for the spans buffered when it was
 * called: `flushed` — the backend took them, or none was buffered; `dropped` —
 * the backend refused them and no export is running any more; `abandoned` —
 * the deadline passed with an export still running, which this package cannot
 * cancel and which may keep the event loop until the exporter's own timeout.
 */
export type ShutdownOutcome = "flushed" | "dropped" | "abandoned";

/** How long `shutdownObservability()` waits on the backend, flush and shutdown together. */
export const SHUTDOWN_DEADLINE_MS = 2000;

const DEADLINE = Symbol("deadline");

const SEAT_PROBE_KEY = createContextKey("@matchwire/observability.context-manager-probe");

/**
 * Whether a context manager is registered in the OpenTelemetry API: under one,
 * a value set for a call is the active context's inside that call; under the
 * API's own stand-in it is not.
 */
function hasContextManager(): boolean {
  return context.with(
    ROOT_CONTEXT.setValue(SEAT_PROBE_KEY, true),
    () => context.active().getValue(SEAT_PROBE_KEY) === true,
  );
}

/**
 * True when a tracing backend is configured: a generic OTLP endpoint
 * (`OTEL_EXPORTER_OTLP_ENDPOINT` — Arize Phoenix or any OTel backend) or Langfuse
 * credentials.
 */
export function isObservabilityEnabled(): boolean {
  return Boolean(
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT ||
      (process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY),
  );
}

/**
 * The exporter `LangfuseSpanProcessor` builds for itself when it is given
 * none — the same URL, authorization, SDK headers and timeout, read from the
 * same environment variables with the same fallbacks — built here so the
 * export notice can wrap it: the processor's own exporter and batch processor
 * are private, and its `exporter` option is the one seam. The contrast test
 * in `instrumentation.test.ts` holds this copy to the processor's own on the
 * wire, so a change upstream reddens it here.
 */
function langfuseExporter(): OTLPHttpTraceExporter {
  const publicKey = getEnv("LANGFUSE_PUBLIC_KEY");
  const secretKey = getEnv("LANGFUSE_SECRET_KEY");
  const baseUrl =
    getEnv("LANGFUSE_BASE_URL") ?? getEnv("LANGFUSE_BASEURL") ?? "https://cloud.langfuse.com";
  const timeoutSeconds = Number(getEnv("LANGFUSE_TIMEOUT") ?? 5);
  return new OTLPHttpTraceExporter({
    url: `${baseUrl}/api/public/otel/v1/traces`,
    headers: {
      Authorization: `Basic ${base64Encode(`${publicKey}:${secretKey}`)}`,
      "x-langfuse-sdk-name": "javascript",
      "x-langfuse-sdk-version": LANGFUSE_SDK_VERSION,
      "x-langfuse-public-key": publicKey ?? "<missing>",
    },
    timeoutMillis: timeoutSeconds * 1000,
  });
}

/**
 * Build the export processor: the backend branch (OTLP when
 * `OTEL_EXPORTER_OTLP_ENDPOINT` is set, otherwise Langfuse) wrapped in
 * {@link RedactingSpanProcessor} so content-bearing attributes and an error's
 * text are scrubbed before leaving the process unless
 * `MW_TELEMETRY_RECORD_IO=true`.
 * Exported as a factory so the wrapping is testable per branch.
 *
 * Both branches export every span they are handed. The Langfuse processor's
 * own default keeps only the spans it takes for an LLM call's, which is there
 * to hold other libraries' spans back; this provider carries none, and that
 * default would drop `recordLaneLatency()`'s.
 *
 * Either branch's exporter is wrapped by `notice` ({@link ExportNotice}),
 * which writes one line when exports start failing and one when they deliver
 * again; a caller that builds a provider of its own may leave it to the
 * default, a notice nothing mutes.
 */
export function createSpanProcessor(notice = new ExportNotice()): RedactingSpanProcessor {
  const delegate = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    ? new BatchSpanProcessor({ exporter: noticingExporter(new OTLPTraceExporter(), notice) })
    : new LangfuseSpanProcessor({
        shouldExportSpan: () => true,
        exporter: noticingExporter(langfuseExporter(), notice),
      });
  return new RedactingSpanProcessor(delegate);
}

/**
 * Start tracing: build the tracer provider that carries the export processor
 * and keep it inside this package, so the spans this package starts — the AI
 * SDK's, through `telemetrySettings()`, and `recordLaneLatency()`'s — are
 * exported, all of them on either backend. The backend is a swappable seam
 * (ADR-0020): a generic OTLP exporter when `OTEL_EXPORTER_OTLP_ENDPOINT` is
 * set (Phoenix or any OTLP backend), otherwise the Langfuse processor. No-op
 * returning `false` when neither is configured, so dev and CI are untouched.
 * Idempotent — call from the app's instrumentation entrypoint.
 *
 * The Langfuse branch picks up `LANGFUSE_RELEASE` for release tagging
 * (`@langfuse/otel`'s env fallback for the `release` option). The apps'
 * instrument files set it to `v<root package.json version>` — the same string
 * as the Sentry release — via `??=` before this runs, so an explicitly set env
 * var wins. Derivation lives in-app; do not set `LANGFUSE_RELEASE` in infra
 * (see the package README).
 *
 * The provider is not registered in the OpenTelemetry API, and neither is a
 * propagator: a span another library starts on the API's tracer never reaches
 * this package's exporter, whoever holds those two seats and whenever they
 * took them. What this package needs of the API is a context manager — what
 * keeps a span active across an `await` — so when none is registered this
 * call registers an `AsyncLocalStorage` one, and when one is, it is used as it
 * stands.
 *
 * `true` means spans this package starts reach the configured backend.
 *
 * While the process runs, the exporter's results are watched: when an export
 * fails after the provider has been delivering, one `console.warn` line says
 * so — `[observability] span export is failing: <reason>`, the reason from
 * the closed vocabulary `shutdownObservability()` uses (`http <status>`, a
 * Node error code, `unknown`) — and when an export then succeeds, one more
 * line says how many spans the failed exports were handed between the two:
 * `[observability] span export recovered after dropping <n> spans`. Failures
 * in between write nothing, whatever their reason, and a provider whose
 * exports all deliver writes nothing. Nothing of the backend's address,
 * headers, keys or answer is read for either line.
 */
export function startObservability(): boolean {
  if (provider) return true;
  if (!isObservabilityEnabled()) return false;

  notice = new ExportNotice();
  processor = createSpanProcessor(notice);
  provider = new TracerProvider({ spanProcessors: [processor] });
  if (!hasContextManager()) {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  }
  seatOwnProvider(provider);
  return true;
}

/**
 * The one line this package writes about spans it could not deliver at
 * shutdown. A console that throws must not turn the shutdown into a rejection.
 */
function reportUndelivered(reason: string): void {
  try {
    console.warn(`[observability] spans buffered at shutdown were not delivered: ${reason}`);
  } catch {}
}

/** Run one step to its end: `undefined` when it succeeded, the failure's reason when it threw or rejected. */
async function settled(step: () => Promise<void>): Promise<string | undefined> {
  try {
    await step();
    return undefined;
  } catch (error) {
    return failureReason(error);
  }
}

async function close(
  running: { processor: SpanProcessor; provider: TracerProvider },
  deadlineMs: number,
): Promise<ShutdownOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof DEADLINE>((resolve) => {
    timer = setTimeout(resolve, deadlineMs, DEADLINE);
  });
  const flush = await Promise.race([settled(() => running.processor.forceFlush()), deadline]);
  // Shut the provider down whatever the flush did: after a refusal the batch
  // is gone and this ends quickly; after the deadline it closes the processor
  // to spans still ending, behind an export nobody waits for any more — that
  // export's late failure lands in `settled()` and is not reported twice.
  const shutdown = settled(() => running.provider.shutdown());
  const end = flush === DEADLINE ? DEADLINE : await Promise.race([shutdown, deadline]);
  clearTimeout(timer);

  if (flush === DEADLINE || end === DEADLINE) {
    reportUndelivered("deadline");
    return "abandoned";
  }
  const reason = flush ?? end;
  if (reason === undefined) return "flushed";
  reportUndelivered(reason);
  return "dropped";
}

/**
 * `shutdownObservability()` with the deadline as an argument, for this
 * package's own tests; not exported from the package.
 */
export function shutdownWithin(deadlineMs: number): Promise<ShutdownOutcome> {
  if (!processor || !provider) return closing ?? Promise.resolve("flushed");
  const running = { processor, provider };
  processor = undefined;
  provider = undefined;
  // From here the shutdown line is the one report: the flush below and the
  // late result of an export already running are not written as a notice.
  notice?.mute();
  notice = undefined;
  seatOwnProvider(undefined);
  const outcome = close(running, deadlineMs).finally(() => {
    if (closing === outcome) closing = undefined;
  });
  closing = outcome;
  return outcome;
}

/**
 * Flush buffered spans and shut the provider down. Call it when the process
 * ends. It never rejects and never throws, and it resolves within
 * `SHUTDOWN_DEADLINE_MS` of the call: what the trace backend does must not
 * decide how a process ends. A process where nothing started resolves
 * `flushed` at once.
 *
 * When spans buffered at the call were not delivered, or the deadline passed
 * with an export still running, it says so once, through `console.warn`, in
 * one line that ends in a reason from a closed vocabulary — `deadline`,
 * `http <status>`, a Node error code, or `unknown` — and never in the
 * backend's URL, a header, a key, or anything the backend answered. The
 * {@link ShutdownOutcome} tells the caller the rest: after `abandoned` an
 * export is still running and can keep the process alive for as long as the
 * exporter retries, so a caller that wants to end now ends the process
 * itself; after `flushed` and `dropped` nothing of this package holds it.
 *
 * Tracing stops with the call, not with its result: a span started after it
 * is not recorded, until `startObservability()` runs again and builds a new
 * provider — which it does after every outcome. A call that finds tracing
 * running shuts that provider down; a call that finds none running while the
 * most recent shutdown is still waiting resolves with that shutdown's outcome,
 * and flushes and reports nothing of its own. An export the batch timer had
 * already handed to the exporter when the call came is waited for inside the
 * deadline: still running then, it is abandoned like any other, and ended
 * earlier, its own failure is the running process's and not reported here.
 * The running process's export notice (see `startObservability()`) is muted
 * at the call: the shutdown's own flush and the late result of an export
 * still running then are reported by this line or by nothing, never twice.
 * The context manager stays registered: the API clears that seat whoever
 * holds it, never only this module's registration.
 */
export function shutdownObservability(): Promise<ShutdownOutcome> {
  return shutdownWithin(SHUTDOWN_DEADLINE_MS);
}
