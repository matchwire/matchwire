import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownTracer, seatOwnProvider } from "./own-tracer";
import {
  onProviderRefusal,
  PROVIDER_FAILURE_ATTRIBUTE,
  PROVIDER_FAILURE_PATTERN,
  PROVIDER_REFUSAL_INTERVAL_MS,
  type ProviderRefusal,
  recordProviderFailure,
  reportProviderRefusal,
} from "./provider-failure";

/**
 * The word a failed model call's attempt carries: written on the span of this
 * package's tracers that is active where the call is made, and only when it
 * is a word of the closed vocabulary.
 */

// Stands for a provider's wording; it has no key's shape.
const WORDING_MARK = "provider-wording-mark";

const TRACER = ownTracer("provider-failure-test");

function seatInMemoryProvider(): InMemorySpanExporter {
  const exporter = new InMemorySpanExporter();
  seatOwnProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));
  return exporter;
}

/** The attributes of the one span that was active while `write` ran. */
function attributesWrittenBy(write: () => void) {
  const exporter = seatInMemoryProvider();
  TRACER.startActiveSpan("attempt", (span) => {
    write();
    span.end();
  });
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(1);
  return spans[0]?.attributes;
}

beforeEach(() => {
  // What `startObservability()` registers: without a context manager no span is ever active.
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});

afterEach(() => {
  seatOwnProvider(undefined);
  context.disable();
});

describe("recordProviderFailure", () => {
  it.each([
    "provider_401",
    "provider_529",
    "provider_302",
    "provider_100",
    "provider_unreachable",
    "degraded_response",
  ])("writes %s on the active span of this package's tracers", (word) => {
    expect(attributesWrittenBy(() => recordProviderFailure(word))).toEqual({
      [PROVIDER_FAILURE_ATTRIBUTE]: word,
    });
  });

  it.each([
    ["a provider's wording", `refused: ${WORDING_MARK}`],
    ["a word followed by wording", `provider_401 ${WORDING_MARK}`],
    ["wording followed by a word", `${WORDING_MARK}\nprovider_401`],
    ["an empty string", ""],
    ["a status above the HTTP range", "provider_999"],
    ["a success status", "provider_200"],
    ["a two-digit status", "provider_40"],
    ["a four-digit status", "provider_4010"],
  ])("writes nothing for %s", (_label, value) => {
    expect(attributesWrittenBy(() => recordProviderFailure(value))).toEqual({});
  });

  it("writes only a word of the vocabulary, whatever string it is handed", () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        const attributes = attributesWrittenBy(() => recordProviderFailure(value));
        const written = attributes?.[PROVIDER_FAILURE_ATTRIBUTE];
        expect(
          written === undefined || (written === value && PROVIDER_FAILURE_PATTERN.test(value)),
        ).toBe(true);
      }),
    );
  });

  it("does nothing, and does not throw, with no span active", () => {
    // Tracing not running.
    expect(() => recordProviderFailure("provider_401")).not.toThrow();
    // Tracing running, and the call made outside any span of these tracers.
    const exporter = seatInMemoryProvider();
    expect(() => recordProviderFailure("provider_401")).not.toThrow();
    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it("does not throw when the span refuses the attribute or the value is not a string", () => {
    seatOwnProvider({
      getTracer: () => ({
        startSpan: () =>
          new Proxy(
            {},
            {
              get: () => () => {
                throw new Error(WORDING_MARK);
              },
            },
          ) as never,
        startActiveSpan: (() => undefined) as never,
      }),
    });
    TRACER.startActiveSpan("attempt", () => {
      expect(() => recordProviderFailure("provider_401")).not.toThrow();
    });
    expect(() => recordProviderFailure(undefined as unknown as string)).not.toThrow();
  });
});

describe("reportProviderRefusal", () => {
  let clock = 0;
  let heard: ProviderRefusal[] = [];
  let remove: () => void = () => {};

  beforeEach(() => {
    clock = 0;
    heard = [];
    remove = onProviderRefusal((refusal) => heard.push(refusal), { now: () => clock });
  });

  afterEach(() => remove());

  it("hands the seated listener the word and the role, once", () => {
    reportProviderRefusal("provider_401", "reasoning");

    expect(heard).toEqual([{ word: "provider_401", role: "reasoning", suppressed: 0 }]);
  });

  it.each([
    ["a provider's wording", `refused: ${WORDING_MARK}`, "reasoning"],
    ["a word followed by wording", `provider_401 ${WORDING_MARK}`, "reasoning"],
    ["an empty word", "", "reasoning"],
    ["a status above the HTTP range", "provider_999", "reasoning"],
    ["a role outside the two", "provider_401", WORDING_MARK],
    ["a role ADR-0018 does not name", "provider_401", "chat"],
    ["a role followed by wording", "provider_401", `fast ${WORDING_MARK}`],
    ["a word that is not a string", undefined, "reasoning"],
  ])("hands nothing for %s", (_label, word, role) => {
    reportProviderRefusal(word as string, role);

    expect(heard).toEqual([]);
  });

  it("does nothing, and does not throw, with no listener seated", () => {
    remove();
    expect(() => reportProviderRefusal("provider_401", "reasoning")).not.toThrow();
    expect(heard).toEqual([]);
  });

  it("does not throw when the listener throws", () => {
    onProviderRefusal(() => {
      throw new Error(WORDING_MARK);
    });
    expect(() => reportProviderRefusal("provider_401", "reasoning")).not.toThrow();
  });

  it("hands a word once an hour and counts the ones held back onto the next", () => {
    reportProviderRefusal("provider_401", "fast");
    clock = PROVIDER_REFUSAL_INTERVAL_MS - 1;
    reportProviderRefusal("provider_401", "fast");
    reportProviderRefusal("provider_401", "reasoning");
    // Another word has an hour of its own.
    reportProviderRefusal("provider_400", "fast");
    clock = PROVIDER_REFUSAL_INTERVAL_MS;
    reportProviderRefusal("provider_401", "reasoning");
    reportProviderRefusal("provider_401", "fast");

    expect(heard).toEqual([
      { word: "provider_401", role: "fast", suppressed: 0 },
      { word: "provider_400", role: "fast", suppressed: 0 },
      { word: "provider_401", role: "reasoning", suppressed: 2 },
    ]);
  });

  it("hands the word again once the clock has gone back", () => {
    clock = PROVIDER_REFUSAL_INTERVAL_MS;
    reportProviderRefusal("provider_401", "reasoning");
    clock = 0;
    reportProviderRefusal("provider_401", "reasoning");

    expect(heard.map(({ suppressed }) => suppressed)).toEqual([0, 0]);
  });

  it("reaches the listener a second copy of this module seated", async () => {
    vi.resetModules();
    const second = await import("./provider-failure");
    second.reportProviderRefusal("provider_403", "fast");

    expect(heard).toEqual([{ word: "provider_403", role: "fast", suppressed: 0 }]);
  });
});
