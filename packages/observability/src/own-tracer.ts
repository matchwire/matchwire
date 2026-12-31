import {
  type Context,
  context,
  createContextKey,
  INVALID_SPAN_CONTEXT,
  ROOT_CONTEXT,
  type Span,
  type SpanOptions,
  type Tracer,
  type TracerProvider,
  trace,
} from "@opentelemetry/api";

/**
 * Tracers for the spans this package starts itself. A span started on one
 * shares no trace with anything else in the process: it goes to the provider
 * seated here and to no other, whatever is registered in the OpenTelemetry
 * API, and it takes its parent only from a span one of these tracers started.
 *
 * This module imports the OpenTelemetry API only — never the tracer SDK — so
 * an entry of this package that must keep the exporter bundle out of a
 * consumer's import graph can reach it.
 */

/**
 * Where the running provider is kept: one place per process, under a
 * registered symbol. Each entry of this package is built as its own bundle,
 * and an app may bundle a second copy beside the one its instrument file
 * loads; a module variable would be one per copy.
 */
const PROVIDER_SLOT = Symbol.for("@matchwire/observability.provider");

/**
 * The context key the active span of these tracers is kept under. Not the
 * API's own span key: `trace.getActiveSpan()` keeps answering with whatever
 * span the rest of the process made active.
 */
const OWN_SPAN_KEY = createContextKey("@matchwire/observability.span");

type Slot = { [PROVIDER_SLOT]?: TracerProvider };

/**
 * Put the provider spans are started on in its place, or take it away
 * (`undefined`): whoever builds the provider seats it, and unseats it when it
 * shuts the provider down.
 */
export function seatOwnProvider(provider: TracerProvider | undefined): void {
  (globalThis as Slot)[PROVIDER_SLOT] = provider;
}

/** The span of these tracers that is active in `ctx`, if one is. */
export function getOwnActiveSpan(ctx: Context = context.active()): Span | undefined {
  return ctx.getValue(OWN_SPAN_KEY) as Span | undefined;
}

/**
 * A tracer under the instrumentation scope `scope`, bound to whichever
 * provider is seated when a span starts — so the object can be handed out
 * before tracing starts and stays valid across a shutdown and a later start.
 *
 * With no provider seated, a span is the API's non-recording span and nothing
 * else happens.
 *
 * With one seated, a span's parent is the span of these tracers active in the
 * context it is started in, and nothing else of that context reaches the
 * provider: not the span another provider made active, not a remote span
 * context a request header put there, not baggage. Without such a parent the
 * span starts a trace of its own — a fresh trace id, no parent, an empty trace
 * state, recorded.
 */
export function ownTracer(scope: string): Tracer {
  const start = (name: string, options: SpanOptions, ctx: Context): Span | undefined => {
    const parent = getOwnActiveSpan(ctx);
    return (globalThis as Slot)[PROVIDER_SLOT]
      ?.getTracer(scope)
      .startSpan(name, options, parent ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT);
  };
  return {
    startSpan: (name, options = {}, ctx = context.active()) =>
      start(name, options, ctx) ?? trace.wrapSpanContext(INVALID_SPAN_CONTEXT),
    startActiveSpan<F extends (span: Span) => unknown>(
      name: string,
      ...rest: [F] | [SpanOptions, F] | [SpanOptions, Context, F]
    ): ReturnType<F> {
      const fn = rest.pop() as F;
      const [options = {}, ctx = context.active()] = rest as [SpanOptions?, Context?];
      const span = start(name, options, ctx);
      if (span === undefined) {
        return fn(trace.wrapSpanContext(INVALID_SPAN_CONTEXT)) as ReturnType<F>;
      }
      return context.with(ctx.setValue(OWN_SPAN_KEY, span), () => fn(span)) as ReturnType<F>;
    },
  };
}
