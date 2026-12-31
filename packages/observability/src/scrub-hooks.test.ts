import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NON_ERROR,
  SCRUB_FAILED_MESSAGE,
  type ScrubFailureReport,
  type ScrubHookName,
  type ScrubReportClient,
  scrubHooks,
} from "./scrub-hooks.js";

/**
 * The scrubber has no input left that makes it throw, so the module the hooks
 * import is swapped for one that throws on a marked input — the same swap the
 * wire tests make with a loader hook (`testing/throwing-scrub.ts`). Three marks:
 * one thrown as an `Error`, one as a plain string, and one only the event
 * scrubber throws on — the envelope scrubber passes it, so a throw on it inside
 * `beforeEnvelope` can only come from an event scrubbed there. Everything else
 * is real, and the real module is read separately for the comparisons.
 */
const THROW_MARK = "probe-scrub-throw-mark";
const NON_ERROR_MARK = "probe-scrub-throw-string-mark";
const EVENT_THROW_MARK = "probe-event-scrub-throw-mark";
const THROWN_MESSAGE = "probe: the scrub was made to fail";

vi.mock("./scrub.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./scrub.js")>();
  const fail = (input: unknown): void => {
    const json = JSON.stringify(input);
    if (json.includes(THROW_MARK)) throw new RangeError(THROWN_MESSAGE);
    if (json.includes(NON_ERROR_MARK)) throw THROWN_MESSAGE;
  };
  return {
    ...real,
    scrubSentryEvent: (event: object, options?: object) => {
      fail(event);
      if (JSON.stringify(event).includes(EVENT_THROW_MARK)) throw new RangeError(THROWN_MESSAGE);
      return real.scrubSentryEvent(event, options);
    },
    scrubSentryEnvelope: (envelope: unknown, options?: object) => {
      fail(envelope);
      return real.scrubSentryEnvelope(envelope, options);
    },
  };
});

const real = await vi.importActual<typeof import("./scrub.js")>("./scrub.js");

const OPTIONS = { release: "v1.2.3", environment: "probe" };
const DSN = { publicKey: "probe-key" };

function fakeClient(options: { release?: string; environment?: string } = OPTIONS) {
  const sent: ScrubFailureReport[] = [];
  const client: ScrubReportClient = {
    sendEvent: (event) => {
      sent.push(event);
    },
    getOptions: () => options,
    getDsn: () => DSN,
  };
  return { client, sent };
}

/** An event the scrub handles: every place the scrubber reads, with text it redacts. */
const EVENTS: object[] = [
  { message: "mail probe@example.test, call +81 90-1234-5678" },
  {
    exception: { values: [{ type: "Error", value: "token mw_live_abcdef0123 leaked" }] },
    breadcrumbs: [
      { message: "saw https://probe:secret@seen.test/seen/path?k=v#f", data: { note: ["a@b.co"] } },
    ],
    extra: { nested: { note: "+14155552671" } },
  },
  {
    transaction: "/org/invite/tok_123?k=v",
    request: {
      method: "GET",
      url: "https://app.test/p?k=v",
      headers: { host: "a", cookie: "c=1" },
    },
    contexts: { trace: { data: { "http.request.header.cookie": "c=1", "url.query": "k=v" } } },
    spans: [{ description: "GET https://app.test/x?k=v", data: { "http.query": "k=v" } }],
  },
];

/** An envelope the scrub handles: a header trace and a span sent on its own. */
const envelope = (): unknown => [
  { event_id: "e1", trace: { transaction: "/next/page?k=v", public_key: "k" } },
  [
    [
      { type: "span" },
      { description: "GET https://app.test/x?k=v", data: { transaction: "?tab=1" } },
    ],
    [{ type: "session" }, { sid: "s" }],
  ],
];

const unmarked = (input: unknown): boolean => {
  const json = JSON.stringify(input);
  return (
    !json.includes(THROW_MARK) && !json.includes(NON_ERROR_MARK) && !json.includes(EVENT_THROW_MARK)
  );
};

const arbitraryString = fc.oneof(
  fc.string(),
  fc.constantFrom("a@b.co", "+81 90-1234-5678", "https://u:p@h.test/a/b?q=1#f", "mw_live_x1"),
);
const arbitraryEvent = fc
  .record(
    {
      message: arbitraryString,
      breadcrumbs: fc.array(
        fc.record({
          message: arbitraryString,
          data: fc.dictionary(fc.string(), fc.oneof(arbitraryString, fc.array(arbitraryString))),
        }),
        { maxLength: 4 },
      ),
      extra: fc.dictionary(
        fc.string(),
        fc.oneof(arbitraryString, fc.record({ nested: arbitraryString })),
      ),
      request: fc.record({
        method: fc.constantFrom("GET", "POST"),
        url: fc.webUrl({ withQueryParameters: true, withFragments: true }),
        headers: fc.dictionary(fc.constantFrom("host", "cookie", "x-probe"), arbitraryString),
      }),
    },
    { requiredKeys: [] },
  )
  .filter(unmarked);
const arbitraryEnvelope = fc
  .tuple(
    fc.record({ trace: fc.record({ transaction: arbitraryString }) }, { requiredKeys: [] }),
    fc.array(
      fc.tuple(
        fc.record({ type: fc.constantFrom("span", "event", "session") }),
        fc.record({
          description: arbitraryString,
          data: fc.dictionary(fc.string(), arbitraryString),
        }),
      ),
      { maxLength: 4 },
    ),
  )
  .filter(unmarked);

const HOOKS: ScrubHookName[] = ["beforeSend", "beforeSendTransaction", "beforeEnvelope"];
const REPORT_KEYS = ["environment", "event_id", "level", "message", "release", "tags", "timestamp"];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("scrubHooks on an event the scrub handles", () => {
  it("returns exactly what the scrubber returns, from both event hooks, and reports nothing", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });
    const dropping = scrubHooks({ client: () => client, dropRequest: true });

    for (const event of EVENTS) {
      expect(hooks.beforeSend(event)).toEqual(real.scrubSentryEvent(event));
      expect(hooks.beforeSendTransaction(event)).toEqual(real.scrubSentryEvent(event));
      expect(dropping.beforeSend(event)).toEqual(
        real.scrubSentryEvent(event, { dropRequest: true }),
      );
      expect(dropping.beforeSendTransaction(event)).toEqual(
        real.scrubSentryEvent(event, { dropRequest: true }),
      );
    }
    // Not vacuous: the scrubber did rewrite these, and the request block went.
    expect(hooks.beforeSend(EVENTS[0] as object)).toEqual({
      message: "mail [REDACTED], call [REDACTED]",
    });
    expect(dropping.beforeSend(EVENTS[2] as object)).not.toHaveProperty("request");
    expect(sent).toEqual([]);
  });

  it("property: the event hooks are the scrubber, with and without dropRequest", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });
    const dropping = scrubHooks({ client: () => client, dropRequest: true });

    fc.assert(
      fc.property(arbitraryEvent, (event) => {
        expect(hooks.beforeSend(event)).toEqual(real.scrubSentryEvent(event));
        expect(hooks.beforeSendTransaction(event)).toEqual(real.scrubSentryEvent(event));
        expect(dropping.beforeSend(event)).toEqual(
          real.scrubSentryEvent(event, { dropRequest: true }),
        );
        expect(dropping.beforeSendTransaction(event)).toEqual(
          real.scrubSentryEvent(event, { dropRequest: true }),
        );
      }),
    );
    expect(sent).toEqual([]);
  });

  it("rewrites an envelope exactly as the scrubber does, and reports nothing", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });

    const byHook = envelope();
    const byScrubber = envelope();
    hooks.beforeEnvelope(byHook);
    real.scrubSentryEnvelope(byScrubber);
    expect(byHook).toEqual(byScrubber);
    // Not vacuous: the span and the header trace were rewritten.
    expect(byHook).not.toEqual(envelope());
    fc.assert(
      fc.property(arbitraryEnvelope, (sample) => {
        const a = structuredClone(sample);
        const b = structuredClone(sample);
        hooks.beforeEnvelope(a);
        real.scrubSentryEnvelope(b);
        expect(a).toEqual(b);
      }),
    );
    expect(sent).toEqual([]);
  });
});

/**
 * The event the SDK captures when its own processing of another event threw
 * (an event processor, a `postprocessEvent` listener): the thrown value, with
 * the internal mechanism, and the scope's breadcrumbs and extra unscrubbed.
 */
const INTERNAL = { type: "internal", handled: false };
const substitute = (values: unknown[], rest: object = {}): Record<string, unknown> => ({
  exception: { values },
  breadcrumbs: [{ message: "noted probe@example.test", data: { note: ["a@b.co"] } }],
  extra: { note: "+14155552671" },
  ...rest,
});
const thrownValue = (mechanism?: object): object => ({
  type: "TypeError",
  value: "processor failed on probe@example.test",
  stacktrace: { frames: [{ filename: "/app/node_modules/@sentry/core/build/cjs/client.js" }] },
  ...(mechanism === undefined ? {} : { mechanism }),
});
/** Substitute events: the mark first, last, among others, with a request. */
const SUBSTITUTES: Record<string, unknown>[] = [
  substitute([thrownValue(INTERNAL)]),
  substitute([
    thrownValue(),
    thrownValue({ type: "generic", handled: true }),
    thrownValue(INTERNAL),
  ]),
  substitute([thrownValue(INTERNAL), thrownValue()], {
    message: "call +81 90-1234-5678",
    request: {
      method: "GET",
      url: "https://app.test/p?k=v",
      headers: { host: "a", cookie: "c=1" },
    },
  }),
];
/** Event payloads that are not the substitute, though some come close. */
const NOT_SUBSTITUTES: unknown[] = [
  substitute([thrownValue()]),
  substitute([thrownValue({ type: "generic", handled: false })]),
  substitute([thrownValue({ type: "internal", handled: true })]),
  substitute([thrownValue({ type: "internal" })]),
  substitute([thrownValue({ handled: false })]),
  substitute([null, "internal", { mechanism: "internal" }]),
  substitute([]),
  { exception: { values: { 0: thrownValue(INTERNAL) } }, extra: { note: "a@b.co" } },
  { exception: "internal", extra: { note: "a@b.co" } },
  { message: "mail probe@example.test" },
  "probe@example.test",
  null,
];

/** An envelope holding `payload` under `type`, next to a span and a session. */
const carrying = (payload: unknown, type = "event"): unknown[] => [
  { event_id: "e1" },
  [
    [{ type }, payload],
    [{ type: "span" }, { description: "GET https://app.test/x?k=v" }],
    [{ type: "session" }, { sid: "s" }],
  ],
];
const payloadOf = (sent: unknown[]): unknown => (sent[1] as unknown[][])[0]?.[1];

/** An exception value with the internal mechanism, set among arbitrary ones. */
const arbitrarySubstitute = fc
  .tuple(
    arbitraryEvent,
    fc.array(fc.record({ type: fc.constantFrom("Error", "TypeError"), value: arbitraryString }), {
      maxLength: 3,
    }),
    fc.nat(),
    arbitraryString,
  )
  .map(([event, others, at, value]) => {
    const values: object[] = [...others];
    values.splice(at % (others.length + 1), 0, { type: "TypeError", value, mechanism: INTERNAL });
    return { ...event, exception: { values } };
  })
  .filter(unmarked);

describe("scrubHooks on the SDK's substitute event at the envelope exit", () => {
  it.each([undefined, true])(
    "gives the substitute the event hooks' scrub, and the rest the envelope scrub (dropRequest: %s)",
    (dropRequest) => {
      const { client, sent } = fakeClient();
      const hooks = scrubHooks({ client: () => client, dropRequest });

      for (const payload of SUBSTITUTES) {
        const byHook = carrying(structuredClone(payload));
        hooks.beforeEnvelope(byHook);

        const expected = carrying(structuredClone(payload));
        real.scrubSentryEnvelope(expected);
        (expected[1] as unknown[][])[0]?.splice(
          1,
          1,
          real.scrubSentryEvent(payload, { dropRequest }),
        );
        expect(byHook).toEqual(expected);
        // Not vacuous: the address, the phone number and the thrown value's
        // address are gone, the stack frame and the mechanism stay.
        const json = JSON.stringify(payloadOf(byHook));
        expect(json).not.toContain("example.test");
        expect(json).not.toContain("a@b.co");
        expect(json).not.toContain("+14155552671");
        expect(json).toContain("[REDACTED]");
        expect(json).toContain('"type":"internal","handled":false');
        expect(json).toContain("client.js");
      }
      const dropped = carrying(structuredClone(SUBSTITUTES[2]));
      hooks.beforeEnvelope(dropped);
      if (dropRequest) expect(payloadOf(dropped)).not.toHaveProperty("request");
      else
        expect(payloadOf(dropped)).toHaveProperty(
          "request",
          expect.objectContaining({ method: "GET" }),
        );
      expect(sent).toEqual([]);
    },
  );

  it("property: a substitute event leaves the hook as the event hooks' scrub returns it, with and without dropRequest", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });
    const dropping = scrubHooks({ client: () => client, dropRequest: true });

    fc.assert(
      fc.property(arbitrarySubstitute, (payload) => {
        const plain = carrying(structuredClone(payload));
        const dropped = carrying(structuredClone(payload));
        hooks.beforeEnvelope(plain);
        dropping.beforeEnvelope(dropped);
        expect(payloadOf(plain)).toEqual(real.scrubSentryEvent(payload));
        expect(payloadOf(dropped)).toEqual(real.scrubSentryEvent(payload, { dropRequest: true }));
      }),
    );
    expect(sent).toEqual([]);
  });

  it("leaves every other event payload, and a substitute-shaped transaction, as the same reference", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client, dropRequest: true });

    for (const [payload, type] of [
      ...NOT_SUBSTITUTES.map((payload) => [payload, "event"] as const),
      ...SUBSTITUTES.map((payload) => [payload, "transaction"] as const),
    ]) {
      const sample = carrying(payload, type);
      hooks.beforeEnvelope(sample);
      expect(payloadOf(sample)).toBe(payload);
    }
    // Not vacuous: the same hook does rewrite the substitute under `event`.
    const sample = carrying(SUBSTITUTES[0]);
    hooks.beforeEnvelope(sample);
    expect(payloadOf(sample)).not.toBe(SUBSTITUTES[0]);
    expect(sent).toEqual([]);
  });

  it("passes an envelope of any other shape without throwing or reporting", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });
    const shapes: unknown[] = [
      null,
      42,
      "not an envelope",
      [{}],
      [{}, {}],
      [{}, { 0: [{ type: "event" }, SUBSTITUTES[0]] }],
      [{}, [null, "item", 3, {}]],
      [
        {},
        [
          [null, SUBSTITUTES[0]],
          ["event", SUBSTITUTES[0]],
        ],
      ],
    ];

    for (const shape of shapes) expect(hooks.beforeEnvelope(shape)).toBeUndefined();

    expect(sent).toEqual([]);
    expect(shapes.at(-1)).toEqual([
      {},
      [
        [null, SUBSTITUTES[0]],
        ["event", SUBSTITUTES[0]],
      ],
    ]);
  });

  it("empties the items and reports once when the substitute's scrub throws", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });
    const header = { event_id: "e1" };
    const marked = substitute([thrownValue(INTERNAL)], { extra: { note: EVENT_THROW_MARK } });
    const thrown: unknown[] = [header, [[{ type: "event" }, marked]]];

    hooks.beforeEnvelope(thrown);

    expect(thrown).toEqual([header, []]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.tags).toEqual({ scrub_hook: "beforeEnvelope", scrub_error: "RangeError" });
    expect(JSON.stringify(sent[0])).not.toContain(EVENT_THROW_MARK);

    // Control: the envelope scrub passes the mark; only the event scrub of a
    // substitute reaches it, so the same mark on another event goes through.
    const plain = substitute([thrownValue()], { extra: { note: EVENT_THROW_MARK } });
    const passed = carrying(plain);
    hooks.beforeEnvelope(passed);
    expect(payloadOf(passed)).toBe(plain);
    expect(sent).toHaveLength(1);
  });
});

describe("scrubHooks with ownEnvelopeTrace", () => {
  const TRACE_ID = "0123456789abcdef0123456789abcdef";
  const MARK = "probe-baggage-mark";
  /** A header as a server's SDK writes it from a request's baggage: every free field marked. */
  const received = () => ({
    event_id: "e1",
    trace: {
      release: MARK,
      environment: MARK,
      transaction: MARK,
      public_key: MARK,
      bogus: MARK,
      trace_id: TRACE_ID,
      sampled: "true",
      sample_rate: MARK,
    },
  });

  it("rebuilds the header's trace from the client's release, environment and DSN key, read as the hook runs", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client, ownEnvelopeTrace: true });
    const envelope: unknown[] = [received(), [[{ type: "event" }, { message: "m" }]]];

    hooks.beforeEnvelope(envelope);

    expect(envelope).toEqual([
      {
        event_id: "e1",
        trace: {
          release: "v1.2.3",
          environment: "probe",
          public_key: "probe-key",
          trace_id: TRACE_ID,
          sampled: "true",
        },
      },
      [[{ type: "event" }, { message: "m" }]],
    ]);
    expect(JSON.stringify(envelope)).not.toContain(MARK);
    expect(sent).toEqual([]);
  });

  it("reads the client at hook time: values changed after the hooks were made are the ones written", () => {
    let options: { release?: string; environment?: string } = OPTIONS;
    let dsn: { publicKey?: string } | undefined = DSN;
    const client: ScrubReportClient = {
      sendEvent: () => {},
      getOptions: () => options,
      getDsn: () => dsn,
    };
    const hooks = scrubHooks({ client: () => client, ownEnvelopeTrace: true });
    options = { release: "v9.9.9" };
    dsn = undefined;
    const envelope: unknown[] = [received(), []];

    hooks.beforeEnvelope(envelope);

    expect(envelope).toEqual([
      { event_id: "e1", trace: { release: "v9.9.9", trace_id: TRACE_ID, sampled: "true" } },
      [],
    ]);
  });

  it("writes no own key without a client, keeping the closed-shape values alone", () => {
    const hooks = scrubHooks({ client: () => undefined, ownEnvelopeTrace: true });
    const envelope: unknown[] = [received(), []];

    hooks.beforeEnvelope(envelope);

    expect(envelope).toEqual([
      { event_id: "e1", trace: { trace_id: TRACE_ID, sampled: "true" } },
      [],
    ]);
  });

  it("leaves the record to the span rule when not chosen, as the scrubber without own does", () => {
    const { client } = fakeClient();
    const byHook: unknown[] = [received(), []];
    const byScrubber: unknown[] = [received(), []];

    scrubHooks({ client: () => client }).beforeEnvelope(byHook);
    scrubHooks({ client: () => client, ownEnvelopeTrace: false }).beforeEnvelope(byScrubber);
    const expected: unknown[] = [received(), []];
    real.scrubSentryEnvelope(expected);

    expect(byHook).toEqual(expected);
    expect(byScrubber).toEqual(expected);
    // Not vacuous: the span rule keeps the marked free fields.
    expect(JSON.stringify(expected)).toContain(MARK);
  });

  it("empties the items and reports once when the client's own values cannot be read", () => {
    const { client, sent } = fakeClient();
    const broken: ScrubReportClient = {
      ...client,
      getDsn: () => {
        throw new TypeError("no dsn");
      },
    };
    const hooks = scrubHooks({ client: () => broken, ownEnvelopeTrace: true });
    const header = received();
    const envelope: unknown[] = [header, [[{ type: "event" }, { message: MARK }]]];

    hooks.beforeEnvelope(envelope);

    expect(envelope).toEqual([header, []]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.tags).toEqual({ scrub_hook: "beforeEnvelope", scrub_error: "TypeError" });
  });
});

describe("scrubHooks when the scrub throws", () => {
  /** A marked event: the mark in a breadcrumb and in extra, as a scope would leave it. */
  const marked = (mark = THROW_MARK): object => ({
    message: "probe failed",
    breadcrumbs: [{ message: `noted ${mark}`, data: { note: mark } }],
    extra: { note: mark },
    user: { email: "probe@example.test" },
  });

  it("drops the event from either event hook and sends one report of constants", () => {
    for (const hook of ["beforeSend", "beforeSendTransaction"] as const) {
      const { client, sent } = fakeClient();
      const hooks = scrubHooks({ client: () => client, dropRequest: true });
      const before = Date.now() / 1000;

      const result = hooks[hook](marked());

      const after = Date.now() / 1000;
      expect(result).toBeNull();
      expect(sent).toHaveLength(1);
      const [report] = sent as [ScrubFailureReport];
      expect(Object.keys(report).sort()).toEqual(REPORT_KEYS);
      expect(report).toEqual({
        event_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        timestamp: expect.any(Number),
        level: "error",
        message: SCRUB_FAILED_MESSAGE,
        tags: { scrub_hook: hook, scrub_error: "RangeError" },
        release: "v1.2.3",
        environment: "probe",
      });
      expect(report.timestamp).toBeGreaterThanOrEqual(before);
      expect(report.timestamp).toBeLessThanOrEqual(after);
      expect(Object.keys(report.tags).sort()).toEqual(["scrub_error", "scrub_hook"]);
      const json = JSON.stringify(report);
      expect(json).not.toContain(THROW_MARK);
      expect(json).not.toContain("probe failed");
      expect(json).not.toContain("example.test");
      expect(json).not.toContain(THROWN_MESSAGE);
      expect(json).not.toContain("stack");
    }
  });

  it("gives every report its own event_id, and a report per failure", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });

    hooks.beforeSend(marked());
    hooks.beforeSendTransaction(marked());
    hooks.beforeEnvelope([{}, [[{ type: "span" }, { description: THROW_MARK }]]]);

    expect(sent.map(({ tags }) => tags.scrub_hook)).toEqual(HOOKS);
    expect(new Set(sent.map(({ event_id }) => event_id)).size).toBe(3);
  });

  it.each([false, true])(
    "empties a throwing envelope's items and reports once (ownEnvelopeTrace: %s)",
    (ownEnvelopeTrace) => {
      const { client, sent } = fakeClient();
      const hooks = scrubHooks({ client: () => client, ownEnvelopeTrace });
      const header = { event_id: "e1", trace: { transaction: "/page" } };
      const thrown: unknown[] = [
        header,
        [[{ type: "span" }, { description: `GET ${THROW_MARK}` }]],
      ];

      const result = hooks.beforeEnvelope(thrown);

      expect(result).toBeUndefined();
      expect(thrown).toEqual([header, []]);
      expect(thrown[0]).toBe(header);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.tags).toEqual({ scrub_hook: "beforeEnvelope", scrub_error: "RangeError" });
      expect(JSON.stringify(sent[0])).not.toContain(THROW_MARK);
    },
  );

  it("sends no second report when the report's own envelope makes the scrub throw", () => {
    // The SDK passes the report's envelope through `beforeEnvelope` while
    // `sendEvent` runs; here that envelope is marked, so the scrub throws again.
    const sent: ScrubFailureReport[] = [];
    const inner: unknown[] = [{}, [[{ type: "event" }, { message: THROW_MARK }]]];
    const client: ScrubReportClient = {
      sendEvent: (event) => {
        sent.push(event);
        hooks.beforeEnvelope(inner);
      },
      getOptions: () => OPTIONS,
      getDsn: () => DSN,
    };
    const hooks = scrubHooks({ client: () => client });

    expect(hooks.beforeSend(marked())).toBeNull();

    expect(sent).toHaveLength(1);
    expect(inner[1]).toEqual([]);
    // The guard is per report, not for good: the next failure reports again.
    expect(hooks.beforeSend(marked())).toBeNull();
    expect(sent).toHaveLength(2);
  });

  it("lets nothing out when the report cannot be sent, or there is no client", () => {
    const failing: ScrubReportClient = {
      sendEvent: () => {
        throw new Error("transport gone");
      },
      getOptions: () => OPTIONS,
      getDsn: () => DSN,
    };
    const hooks = scrubHooks({ client: () => failing });
    const thrown: unknown[] = [{}, [[{ type: "span" }, { description: THROW_MARK }]]];
    expect(hooks.beforeSend(marked())).toBeNull();
    expect(hooks.beforeSendTransaction(marked())).toBeNull();
    expect(hooks.beforeEnvelope(thrown)).toBeUndefined();
    expect(thrown[1]).toEqual([]);

    const clientless = scrubHooks({ client: () => undefined });
    expect(clientless.beforeSend(marked())).toBeNull();
    expect(clientless.beforeEnvelope(thrown)).toBeUndefined();
  });

  it("tags a thrown value that is not an Error as non-error", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });

    expect(hooks.beforeSend(marked(NON_ERROR_MARK))).toBeNull();
    hooks.beforeEnvelope([{}, [[{ type: "span" }, { description: NON_ERROR_MARK }]]]);

    expect(sent.map(({ tags }) => tags.scrub_error)).toEqual([NON_ERROR, NON_ERROR]);
    expect(NON_ERROR).toBe("non-error");
  });

  it("returns nothing a caller could await: no hook's result has a then", () => {
    const { client } = fakeClient();
    const hooks = scrubHooks({ client: () => client });

    for (const event of [...EVENTS, marked()]) {
      for (const hook of ["beforeSend", "beforeSendTransaction"] as const) {
        const result: unknown = hooks[hook](event);
        expect(result === null || !("then" in (result as object))).toBe(true);
      }
    }
    expect(hooks.beforeEnvelope(envelope())).toBeUndefined();
  });

  it("reports a throw on a value that is not envelope-shaped without emptying anything", () => {
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });

    expect(() => hooks.beforeEnvelope(`not an envelope ${THROW_MARK}`)).not.toThrow();

    expect(sent.map(({ tags }) => tags.scrub_hook)).toEqual(["beforeEnvelope"]);
  });

  it("carries the client's release and environment as they are, unset included", () => {
    const { client, sent } = fakeClient({});
    const hooks = scrubHooks({ client: () => client });

    hooks.beforeSend(marked());

    expect(sent[0]?.release).toBeUndefined();
    expect(sent[0]?.environment).toBeUndefined();
    expect(Object.keys(sent[0] ?? {}).sort()).toEqual(REPORT_KEYS);
  });

  it("spells the fixed message and names the report by a uuid4 without dashes", () => {
    vi.stubGlobal("crypto", { randomUUID: () => "0123abcd-4567-89ef-0123-456789abcdef" });
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });

    hooks.beforeSend(marked());

    expect(SCRUB_FAILED_MESSAGE).toBe("Sentry scrub failed; the event was dropped");
    expect(sent[0]?.message).toBe("Sentry scrub failed; the event was dropped");
    expect(sent[0]?.event_id).toBe("0123abcd456789ef0123456789abcdef");
  });

  it("still names each report apart without crypto.randomUUID", () => {
    const { getRandomValues } = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: getRandomValues.bind(globalThis.crypto) });
    const { client, sent } = fakeClient();
    const hooks = scrubHooks({ client: () => client });

    hooks.beforeSend(marked());
    hooks.beforeSend(marked());

    expect(sent.map(({ event_id }) => event_id)).toEqual([
      expect.stringMatching(/^[0-9a-f]{32}$/),
      expect.stringMatching(/^[0-9a-f]{32}$/),
    ]);
    expect(sent[0]?.event_id).not.toBe(sent[1]?.event_id);
  });
});
