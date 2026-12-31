import { LangfuseSpanProcessor } from "@langfuse/otel";
import { type Attributes, type SpanStatus, SpanStatusCode } from "@opentelemetry/api";
import {
  BatchSpanProcessor,
  type ReadableSpan,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSpanProcessor } from "./instrumentation";
import {
  CONTENT_ATTRIBUTES,
  REDACTED_ERROR_VALUE,
  REDACTED_VALUE,
  RedactingSpanProcessor,
} from "./redaction";

const ENV_KEYS = ["MW_TELEMETRY_RECORD_IO", "OTEL_EXPORTER_OTLP_ENDPOINT"];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    const v = saved[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

class FakeDelegate implements SpanProcessor {
  ended: ReadableSpan[] = [];
  onStart(): void {}
  onEnd(span: ReadableSpan): void {
    this.ended.push(span);
  }
  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

function fakeSpan(attributes: Attributes): ReadableSpan {
  return { attributes } as ReadableSpan;
}

function endedAttributes(delegate: FakeDelegate): Attributes {
  const span = delegate.ended[0];
  if (!span) throw new Error("delegate received no span");
  return span.attributes;
}

describe("RedactingSpanProcessor", () => {
  const contentAttributes: Attributes = {
    "ai.prompt.messages": '[{"role":"user","content":"resume text"}]',
    "gen_ai.completion": "generated text",
    "ai.toolCall.args": '{"query":"secret"}',
  };
  const passthroughAttributes: Attributes = {
    "ai.telemetry.functionId": "rewrite-field",
    "gen_ai.request.model": "claude-sonnet-4-5",
    "gen_ai.usage.input_tokens": 123,
    "ai.usage.completionTokens": 45,
  };

  it("redacts denylisted attributes and passes non-content attributes through", () => {
    const delegate = new FakeDelegate();
    const processor = new RedactingSpanProcessor(delegate);

    processor.onEnd(fakeSpan({ ...contentAttributes, ...passthroughAttributes }));

    expect(delegate.ended).toHaveLength(1);
    const attrs = endedAttributes(delegate);
    for (const key of Object.keys(contentAttributes)) {
      expect(attrs[key], key).toBe(REDACTED_VALUE);
    }
    for (const [key, value] of Object.entries(passthroughAttributes)) {
      expect(attrs[key], key).toBe(value);
    }
  });

  it("redacts every denylist entry and its dotted descendants", () => {
    const delegate = new FakeDelegate();
    const processor = new RedactingSpanProcessor(delegate);
    // Written out, not read off the module: a key dropped from the denylist must fail here, not
    // shrink the input with it. The list is pinned to the module once, below.
    const denylist = [
      "ai.prompt",
      "ai.response.text",
      "ai.response.object",
      "ai.response.toolCalls",
      "ai.toolCall.args",
      "ai.toolCall.result",
      "gen_ai.prompt",
      "gen_ai.completion",
    ];
    expect(CONTENT_ATTRIBUTES).toEqual(denylist);
    const attributes = Object.fromEntries(
      denylist.flatMap((key) => [
        [key, "content"],
        [`${key}.0.content`, "content"],
      ]),
    );

    processor.onEnd(fakeSpan(attributes));

    for (const key of Object.keys(attributes)) {
      expect(endedAttributes(delegate)[key], key).toBe(REDACTED_VALUE);
    }
  });

  it("does not redact lookalike prefixes outside the denylist", () => {
    const delegate = new FakeDelegate();
    const processor = new RedactingSpanProcessor(delegate);

    processor.onEnd(fakeSpan({ "ai.promptTokens": 10, "gen_ai.completion_tokens": 5 }));

    expect(endedAttributes(delegate)["ai.promptTokens"]).toBe(10);
    expect(endedAttributes(delegate)["gen_ai.completion_tokens"]).toBe(5);
  });

  it("passes attributes through untouched when MW_TELEMETRY_RECORD_IO=true", () => {
    process.env.MW_TELEMETRY_RECORD_IO = "true";
    const delegate = new FakeDelegate();

    new RedactingSpanProcessor(delegate).onEnd(fakeSpan({ ...contentAttributes }));

    expect(endedAttributes(delegate)).toEqual(contentAttributes);
  });
});

/**
 * What a failed call leaves on its span. The marks stand for a provider's
 * wording and what it quotes; none has the shape of a key.
 */
describe("RedactingSpanProcessor — an error's text", () => {
  const MARK = "wording-mark";
  const TYPE = "AI_APICallError";
  type Event = { name: string; time: [number, number]; attributes?: Attributes };

  const exception = (attributes: Attributes): Event => ({
    name: "exception",
    time: [0, 0],
    attributes,
  });
  const failed = (message: string): SpanStatus => ({ code: SpanStatusCode.ERROR, message });
  const thrown = (type: unknown = TYPE): Event =>
    exception({
      "exception.type": type as string,
      "exception.message": `refused: ${MARK}-message`,
      "exception.stacktrace": `${TYPE}: refused: ${MARK}-stack\n    at call (file.js:1:1)`,
    });
  const errorSpan = (events: Event[], status?: SpanStatus): ReadableSpan =>
    ({ attributes: {}, events, status: status ?? { code: SpanStatusCode.UNSET } }) as ReadableSpan;

  function exported(span: ReadableSpan): ReadableSpan {
    const delegate = new FakeDelegate();
    new RedactingSpanProcessor(delegate).onEnd(span);
    const ended = delegate.ended[0];
    if (!ended) throw new Error("delegate received no span");
    return ended;
  }

  it("keeps the type of an exception event and the status code, and replaces the message, the stack trace and the status message", () => {
    const span = exported(errorSpan([thrown()], failed(`refused: ${MARK}-status`)));

    expect(JSON.stringify([span.events, span.status])).not.toContain(MARK);
    expect(span.events.map(({ name, attributes }) => ({ name, attributes }))).toEqual([
      {
        name: "exception",
        attributes: {
          "exception.type": TYPE,
          "exception.message": REDACTED_ERROR_VALUE,
          "exception.stacktrace": REDACTED_ERROR_VALUE,
        },
      },
    ]);
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: TYPE });
  });

  it("replaces an attribute of an exception event that no convention names", () => {
    const span = exported(
      errorSpan([
        exception({ "exception.type": TYPE, "exception.response_body": `${MARK}-body`, n: 3 }),
      ]),
    );

    expect(span.events[0]?.attributes).toEqual({
      "exception.type": TYPE,
      "exception.response_body": REDACTED_ERROR_VALUE,
      n: REDACTED_ERROR_VALUE,
    });
  });

  it.each([
    ["a sentence", `refused ${MARK}`],
    ["a name with a mark that is no identifier", `${MARK}-type`],
    ["an empty string", ""],
    ["a name that starts with a digit", "4xx"],
    ["65 characters", "E".repeat(65)],
    ["a number", 401],
    ["a boolean", true],
    ["a list holding an identifier", ["Ident"]],
  ])("replaces a type that is %s, and the status message with it", (_, type) => {
    const span = exported(errorSpan([thrown(type)], failed(`${MARK}-status`)));

    expect(span.events[0]?.attributes?.["exception.type"]).toBe(REDACTED_ERROR_VALUE);
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: REDACTED_ERROR_VALUE });
  });

  it.each(["E".repeat(64), "_private$Error9", "$"])(
    "keeps a type that is an identifier of up to 64 characters: %s",
    (type) => {
      const span = exported(errorSpan([thrown(type)], failed(`${MARK}-status`)));

      expect(span.events[0]?.attributes?.["exception.type"]).toBe(type);
      expect(span.status.message).toBe(type);
    },
  );

  it("names the status after the last exception event, and after none when that one's type is not kept", () => {
    const named = exported(errorSpan([thrown("First"), thrown("Last")], failed(MARK)));
    expect(named.status.message).toBe("Last");

    const unnamed = exported(errorSpan([thrown("First"), thrown(`not a ${MARK}`)], failed(MARK)));
    expect(unnamed.status.message).toBe(REDACTED_ERROR_VALUE);
    expect(unnamed.events[0]?.attributes?.["exception.type"]).toBe("First");
  });

  it("writes a marker of its own, apart from the content marker", () => {
    expect(REDACTED_ERROR_VALUE).toBe("[REDACTED:ERROR]");
    expect(REDACTED_ERROR_VALUE).not.toBe(REDACTED_VALUE);
  });

  it("replaces frozen attributes, and the status message beside an exception event that carries none", () => {
    const frozen = exported(
      errorSpan([exception(Object.freeze({ "exception.message": `${MARK}-message` }))]),
    );
    expect(frozen.events[0]?.attributes).toEqual({ "exception.message": REDACTED_ERROR_VALUE });

    const bare = exported(
      errorSpan([thrown(), { name: "exception", time: [0, 0] }], failed(`${MARK}-status`)),
    );
    expect(bare.events[1]?.attributes).toBeUndefined();
    expect(bare.status.message).toBe(REDACTED_ERROR_VALUE);
  });

  it("replaces a status message that no exception event stands beside", () => {
    const span = exported(errorSpan([], failed(`${MARK}-status`)));

    expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: REDACTED_ERROR_VALUE });
  });

  it("replaces the attributes of an exception event on a span whose status carries no message, and leaves that status", () => {
    const status = { code: SpanStatusCode.ERROR };
    const span = exported(errorSpan([thrown()], status));

    expect(JSON.stringify(span.events)).not.toContain(MARK);
    expect(span.status).toBe(status);
  });

  it("leaves a span without an error as it came: events under another name and a status without a message", () => {
    const events: Event[] = [
      {
        name: "ai.stream.firstChunk",
        time: [1, 2],
        attributes: { "ai.response.msToFirstChunk": 12 },
      },
      { name: "exceptional", time: [3, 4], attributes: { "exception.message": "kept" } },
      { name: "no attributes", time: [5, 6] },
    ];
    const status = { code: SpanStatusCode.OK };
    const before = structuredClone({ events, status });

    const span = exported(errorSpan(events, status));

    expect({ events: span.events, status: span.status }).toEqual(before);
  });

  it("leaves events and status as they came when MW_TELEMETRY_RECORD_IO=true", () => {
    process.env.MW_TELEMETRY_RECORD_IO = "true";
    const events = [thrown()];
    const status = failed(`${MARK}-status`);
    const before = structuredClone({ events, status });

    const span = exported(errorSpan(events, status));

    expect({ events: span.events, status: span.status }).toEqual(before);
  });

  it("property: whatever strings an error carries, an exception event and the status message hold the marker or the error's identifier type, and nothing else", () => {
    const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
    const text = fc.oneof(fc.string(), fc.stringMatching(/^[A-Za-z_$][A-Za-z0-9_$]{0,70}$/));
    fc.assert(
      fc.property(
        fc.array(
          fc.record(
            { type: text, message: text, stack: text, unknown: text },
            { requiredKeys: [] },
          ),
          { maxLength: 3 },
        ),
        fc.option(text, { nil: undefined }),
        (errors, statusMessage) => {
          const events = errors.map(({ type, message, stack, unknown }) =>
            exception({
              ...(type === undefined ? {} : { "exception.type": type }),
              ...(message === undefined ? {} : { "exception.message": message }),
              ...(stack === undefined ? {} : { "exception.stacktrace": stack }),
              ...(unknown === undefined ? {} : { "exception.unknown": unknown }),
            }),
          );
          const lastType = errors.at(-1)?.type;
          const span = exported(
            errorSpan(events, { code: SpanStatusCode.ERROR, message: statusMessage }),
          );

          span.events.forEach((event, index) => {
            const type = errors[index]?.type;
            for (const [key, value] of Object.entries(event.attributes ?? {})) {
              const keptType =
                key === "exception.type" && value === type && IDENTIFIER.test(String(value));
              expect(keptType || value === REDACTED_ERROR_VALUE, key).toBe(true);
            }
          });
          expect(span.status.code).toBe(SpanStatusCode.ERROR);
          if (statusMessage === undefined) expect(span.status.message).toBeUndefined();
          else if (lastType !== undefined && IDENTIFIER.test(lastType))
            expect(span.status.message).toBe(lastType);
          else expect(span.status.message).toBe(REDACTED_ERROR_VALUE);
        },
      ),
    );
  });
});

describe("createSpanProcessor", () => {
  it("wraps the Langfuse processor by default", () => {
    const processor = createSpanProcessor();
    expect(processor).toBeInstanceOf(RedactingSpanProcessor);
    expect(processor.delegate).toBeInstanceOf(LangfuseSpanProcessor);
  });

  it("wraps the OTLP batch processor when OTEL_EXPORTER_OTLP_ENDPOINT is set", () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:6006";
    const processor = createSpanProcessor();
    expect(processor).toBeInstanceOf(RedactingSpanProcessor);
    expect(processor.delegate).toBeInstanceOf(BatchSpanProcessor);
  });
});
