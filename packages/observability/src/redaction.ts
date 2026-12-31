import type { Attributes, Context, SpanStatus } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import { isTelemetryRecordIOEnabled } from "./telemetry";

/**
 * Content-bearing AI SDK and OTel GenAI span attributes. Each entry
 * matches the exact key and any dotted descendant (`ai.prompt` also covers
 * `ai.prompt.messages`). Kept as one exported constant so the redaction tests
 * and future attribute-name churn converge on a single list.
 */
export const CONTENT_ATTRIBUTES = [
  "ai.prompt",
  "ai.response.text",
  "ai.response.object",
  "ai.response.toolCalls",
  "ai.toolCall.args",
  "ai.toolCall.result",
  "gen_ai.prompt",
  "gen_ai.completion",
] as const;

/** Fixed replacement marker — makes redaction visible in the trace backend. */
export const REDACTED_VALUE = "[REDACTED:CONTENT]";

function isContentAttribute(key: string): boolean {
  return CONTENT_ATTRIBUTES.some((entry) => key === entry || key.startsWith(`${entry}.`));
}

/** Fixed replacement marker for error text — reads apart from redacted content. */
export const REDACTED_ERROR_VALUE = "[REDACTED:ERROR]";

const EXCEPTION_EVENT = "exception";
const EXCEPTION_TYPE = "exception.type";
/** An identifier: what an error's type name is, and a sentence is not. */
const TYPE_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

function typeNameOf(attributes: Attributes | undefined): string | undefined {
  const value = attributes?.[EXCEPTION_TYPE];
  return typeof value === "string" && TYPE_NAME.test(value) ? value : undefined;
}

/**
 * Leaves an error's type name on the span and nothing else of the error. An
 * `exception` event keeps `exception.type` when it is an identifier; every
 * other attribute of the event — message, stack trace, whatever is added
 * later — becomes the marker, by an allowlist of one. A status message
 * becomes the last exception event's kept type name, or the marker. The
 * status code is not touched.
 */
function redactErrorText(span: ReadableSpan): void {
  let typeName: string | undefined;
  for (const event of Array.isArray(span.events) ? span.events : []) {
    if (event?.name !== EXCEPTION_EVENT) continue;
    typeName = typeNameOf(event.attributes);
    if (!event.attributes) continue;
    // A new object, not a write into the old one: the old one may be frozen.
    const kept = typeName;
    event.attributes = Object.fromEntries(
      Object.keys(event.attributes).map((key) => [
        key,
        key === EXCEPTION_TYPE && kept !== undefined ? kept : REDACTED_ERROR_VALUE,
      ]),
    );
  }
  const status: SpanStatus | undefined = span.status;
  if (status?.message !== undefined) {
    (span as { status: SpanStatus }).status = {
      code: status.code,
      message: typeName ?? REDACTED_ERROR_VALUE,
    };
  }
}

/**
 * SpanProcessor wrapper that redacts content before delegating: the
 * content-bearing attributes, and the text of an error — an `exception`
 * event's message and stack trace and the status message, which carry a
 * provider's own wording and whatever it quotes. This is the export-pipe
 * backstop behind the record-off default in `telemetrySettings()`:
 * hand-written `experimental_telemetry` objects can bypass that default, and
 * no AI SDK setting keeps an error's text off its span, but every exported
 * span passes through here. When `MW_TELEMETRY_RECORD_IO=true` (checked per
 * span, at export) the span passes through untouched. Non-content attributes
 * (functionId, metadata, model ids, token usage), an error's type name, the
 * status code and events under any other name are never modified.
 */
export class RedactingSpanProcessor implements SpanProcessor {
  constructor(readonly delegate: SpanProcessor) {}

  onStart(span: Span, parentContext: Context): void {
    this.delegate.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    if (!isTelemetryRecordIOEnabled()) {
      for (const key of Object.keys(span.attributes)) {
        if (isContentAttribute(key)) span.attributes[key] = REDACTED_VALUE;
      }
      redactErrorText(span);
    }
    this.delegate.onEnd(span);
  }

  forceFlush(): Promise<void> {
    return this.delegate.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.delegate.shutdown();
  }
}
