import {
  type Context,
  context,
  createContextKey,
  createTraceState,
  propagation,
  ROOT_CONTEXT,
  type Span,
  TraceFlags,
  trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getOwnActiveSpan, ownTracer, seatOwnProvider } from "./own-tracer";

/**
 * The parent rule of this package's tracers: a span takes its parent from a
 * span these tracers started, and nothing else of the context it is started
 * in — read off the spans a provider seated here receives, beside a second
 * provider registered in the API the way another library registers its own.
 */

const tracer = ownTracer("probe-scope");
const tick = () => new Promise((resolve) => setImmediate(resolve));
const read = (span: Span) => span as unknown as ReadableSpan;

let own: InMemorySpanExporter;
let foreign: InMemorySpanExporter;
// Every context the seated provider was handed at a span start.
let handed: Context[];

function seatOwn(): void {
  own = new InMemorySpanExporter();
  handed = [];
  seatOwnProvider(
    new TracerProvider({
      spanProcessors: [
        new SimpleSpanProcessor({ exporter: own }),
        {
          onStart: (_span, parentContext) => void handed.push(parentContext),
          onEnd: () => {},
          forceFlush: async () => {},
          shutdown: async () => {},
        },
      ],
    }),
  );
}

beforeEach(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  foreign = new InMemorySpanExporter();
  trace.setGlobalTracerProvider(
    new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: foreign })] }),
  );
  seatOwn();
});

afterEach(() => {
  seatOwnProvider(undefined);
  trace.disable();
  context.disable();
});

const names = (exporter: InMemorySpanExporter) =>
  exporter.getFinishedSpans().map(({ name }) => name);

describe("ownTracer — where a span goes", () => {
  it("starts a recording span on the seated provider, under the tracer's scope, and on no other", () => {
    const span = tracer.startSpan("mine");
    expect(span.isRecording()).toBe(true);
    span.end();
    expect(names(own)).toEqual(["mine"]);
    expect(own.getFinishedSpans()[0]?.instrumentationScope.name).toBe("probe-scope");
    expect(names(foreign)).toEqual([]);
  });

  it("starts nothing while no provider is seated: a non-recording span, the callback run as it is, no active span", () => {
    seatOwnProvider(undefined);
    const span = tracer.startSpan("unseated");
    expect(span.isRecording()).toBe(false);
    expect(trace.isSpanContextValid(span.spanContext())).toBe(false);
    const outside = context.active();
    const returned = tracer.startActiveSpan("unseated", (active) => {
      expect(active.isRecording()).toBe(false);
      expect(getOwnActiveSpan()).toBeUndefined();
      expect(context.active()).toBe(outside);
      return "returned";
    });
    expect(returned).toBe("returned");
    expect(names(own)).toEqual([]);
    expect(names(foreign)).toEqual([]);
  });

  it("is one seat and one active span for every copy of this module in the process — each built entry carries its own", async () => {
    vi.resetModules();
    const copy = await import("./own-tracer");
    expect(copy.ownTracer).not.toBe(ownTracer);

    // Seated through one copy, started through the other, and back.
    const span = copy.ownTracer("probe-scope").startSpan("through the copy");
    expect(span.isRecording()).toBe(true);
    span.end();
    expect(names(own)).toEqual(["through the copy"]);
    tracer.startActiveSpan("outer", (outer) => {
      expect(copy.getOwnActiveSpan()).toBe(outer);
      const inner = copy.ownTracer("probe-scope").startSpan("inner");
      expect(read(inner).parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
    });
    copy.seatOwnProvider(undefined);
    expect(tracer.startSpan("unseated through the copy").isRecording()).toBe(false);
  });

  it("is bound to the provider seated at each span start, not at the tracer's creation", () => {
    tracer.startSpan("first").end();
    const first = own;
    seatOwn();
    tracer.startSpan("second").end();
    expect(names(first)).toEqual(["first"]);
    expect(names(own)).toEqual(["second"]);
  });
});

describe("ownTracer — the parent rule", () => {
  it("under another provider's active span: a trace of its own, no parent, an empty trace state", () => {
    trace.getTracer("other").startActiveSpan("request", (request) => {
      const span = tracer.startSpan("mine");
      expect(span.spanContext().traceId).not.toBe(request.spanContext().traceId);
      expect(read(span).parentSpanContext).toBeUndefined();
      expect(span.spanContext().traceState).toBeUndefined();
      span.end();
      request.end();
    });
    expect(names(own)).toEqual(["mine"]);
    expect(names(foreign)).toEqual(["request"]);
  });

  it("under a remote span context that is not sampled and carries a trace state: recorded, exported, and none of its trace id, span id or state", () => {
    const remote = {
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "fedcba9876543210",
      traceFlags: TraceFlags.NONE,
      isRemote: true,
      traceState: createTraceState("vendor=probe-state-mark"),
    };
    context.with(trace.setSpanContext(ROOT_CONTEXT, remote), () => {
      const span = tracer.startSpan("mine");
      expect(span.isRecording()).toBe(true);
      expect(span.spanContext().traceFlags & TraceFlags.SAMPLED).toBe(TraceFlags.SAMPLED);
      expect(span.spanContext().traceId).not.toBe(remote.traceId);
      expect(read(span).parentSpanContext).toBeUndefined();
      expect(span.spanContext().traceState).toBeUndefined();
      span.end();
    });
    expect(names(own)).toEqual(["mine"]);
  });

  it("holds for any span context the surrounding code made active", () => {
    const hex = (length: number) =>
      fc
        .array(fc.constantFrom(..."0123456789abcdef"), { minLength: length, maxLength: length })
        .map((digits) => digits.join(""))
        .filter((id) => /[1-9a-f]/.test(id));
    fc.assert(
      fc.property(
        hex(32),
        hex(16),
        fc.constantFrom(TraceFlags.NONE, TraceFlags.SAMPLED),
        fc.boolean(),
        fc.option(fc.constantFrom("a=1", "sentry.url=probe", "k=v,l=w"), { nil: undefined }),
        (traceId, spanId, traceFlags, isRemote, state) => {
          const ambient = {
            traceId,
            spanId,
            traceFlags,
            isRemote,
            ...(state === undefined ? {} : { traceState: createTraceState(state) }),
          };
          context.with(trace.setSpanContext(ROOT_CONTEXT, ambient), () => {
            const span = tracer.startSpan("mine");
            expect(span.isRecording()).toBe(true);
            expect(span.spanContext().traceId).not.toBe(traceId);
            expect(read(span).parentSpanContext).toBeUndefined();
            expect(span.spanContext().traceState).toBeUndefined();
            span.end();
          });
        },
      ),
    );
  });

  it("hands the provider nothing else of the active context: no baggage, no value another library keeps there", () => {
    const THEIRS = createContextKey("another library's value");
    const ambient = propagation.setBaggage(
      ROOT_CONTEXT.setValue(THEIRS, "probe-context-mark"),
      propagation.createBaggage({ langfuse_user_id: { value: "probe-baggage-mark" } }),
    );
    context.with(ambient, () => {
      tracer.startActiveSpan("outer", (outer) => {
        tracer.startSpan("inner").end();
        outer.end();
      });
    });
    expect(handed).toHaveLength(2);
    for (const parentContext of handed) {
      expect(propagation.getBaggage(parentContext)).toBeUndefined();
      expect(parentContext.getValue(THEIRS)).toBeUndefined();
    }
  });

  it("nests under a span this tracer made active — across an await, and under another scope's tracer too — and not once that span's callback has returned", async () => {
    const sibling = ownTracer("sibling-scope");
    await tracer.startActiveSpan("outer", async (outer) => {
      await tick();
      expect(getOwnActiveSpan()).toBe(outer);
      const inner = tracer.startSpan("inner");
      expect(read(inner).parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
      expect(inner.spanContext().traceId).toBe(outer.spanContext().traceId);
      inner.end();
      const beside = sibling.startSpan("beside");
      expect(read(beside).parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
      beside.end();
      outer.end();
    });
    expect(getOwnActiveSpan()).toBeUndefined();
    const after = tracer.startSpan("after");
    expect(read(after).parentSpanContext).toBeUndefined();
    after.end();
  });

  it("takes the parent from a context passed in, and none when the options ask for a root", () => {
    tracer.startActiveSpan("outer", (outer) => {
      const carried = context.active();
      context.with(ROOT_CONTEXT, () => {
        expect(read(tracer.startSpan("orphan")).parentSpanContext).toBeUndefined();
        const child = tracer.startSpan("child", {}, carried);
        expect(read(child).parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
        tracer.startActiveSpan("active child", { attributes: { k: "v" } }, carried, (active) => {
          expect(read(active).parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
          expect(read(active).attributes).toEqual({ k: "v" });
          expect(getOwnActiveSpan()).toBe(active);
        });
      });
      const root = tracer.startSpan("root", { root: true });
      expect(read(root).parentSpanContext).toBeUndefined();
      expect(root.spanContext().traceId).not.toBe(outer.spanContext().traceId);
      tracer.startActiveSpan("with options", { attributes: { k: "w" } }, (active) => {
        expect(read(active).parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
        expect(read(active).attributes).toEqual({ k: "w" });
      });
    });
  });
});

describe("ownTracer — what the rest of the process sees", () => {
  it("leaves the API's active span alone: inside its own active span, the active span is still the surrounding one, and a span another library starts there hangs under that one", async () => {
    const other = trace.getTracer("other");
    await other.startActiveSpan("request", async (request) => {
      await tracer.startActiveSpan("mine", async (mine) => {
        await tick();
        expect(trace.getActiveSpan()).toBe(request);
        const call = other.startSpan("outgoing call");
        expect(read(call).parentSpanContext?.spanId).toBe(request.spanContext().spanId);
        expect(call.spanContext().traceId).not.toBe(mine.spanContext().traceId);
        call.end();
        mine.end();
      });
      request.end();
    });
    expect(names(foreign)).toEqual(["outgoing call", "request"]);
    expect(names(own)).toEqual(["mine"]);
  });

  it("with no span active around it, leaves none active", () => {
    tracer.startActiveSpan("mine", () => {
      expect(trace.getActiveSpan()).toBeUndefined();
    });
  });

  it("returns what the callback returns, and lets what it throws through", async () => {
    expect(tracer.startActiveSpan("sync", () => 7)).toBe(7);
    await expect(tracer.startActiveSpan("async", async () => "done")).resolves.toBe("done");
    expect(() =>
      tracer.startActiveSpan("throws", () => {
        throw new Error("probe");
      }),
    ).toThrow("probe");
  });
});
