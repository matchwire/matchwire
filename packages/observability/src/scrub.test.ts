import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  cutElementAttributes,
  cutFailedQueryParams,
  ENVELOPE_TRACE_OWN_KEYS,
  ENVELOPE_TRACE_SHAPES,
  NAMED_QUOTE_KINDS,
  OUTGOING_BREADCRUMB_CATEGORIES,
  OUTGOING_PATH_KEYS,
  QUERY_DATA_KEYS,
  ownEnvelopeTrace,
  QUERY_ONLY_TRANSACTION,
  REQUEST_HEADER_NAMES,
  REQUEST_KEYS,
  scrubSentryEnvelope,
  scrubSentryEvent,
  scrubSentrySpan,
  scrubText,
  SECRET_PATH_PATTERNS,
  SECRET_STEM_SHAPES,
  holdsSecretSegment,
  stripUrls,
  URL_DATA_KEYS,
} from "./scrub";

/**
 * What {@link scrubText} redacts, written as one left-to-right search per
 * whole shape. `scrubText` reads an email address another way and is held to
 * this definition.
 */
const WHOLE_SHAPES: RegExp[] = [
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
  /\+81[-\s]?\d{1,4}(?:[-\s]?\d{2,4}){2}/g,
  /(?<![\d+])\+[1-9]\d{1,14}(?!\d)/g,
  /0\d{1,4}-\d{1,4}-\d{4}/g,
  /(?<!\d)0[5-9]0\d{8}(?!\d)/g,
  /\bmw_[a-z]+_[A-Za-z0-9_-]+/g,
];

function scrubByWholeShapes(value: string): string {
  let out = value;
  for (;;) {
    let next = out;
    for (const shape of WHOLE_SHAPES) next = next.replace(shape, "[REDACTED]");
    if (next === out) return out;
    out = next;
  }
}

/** `unit` repeated and cut to exactly `length` characters. */
function fill(unit: string, length: number): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

/** The CPU time this process spends running `rule` on `text`, in milliseconds. */
function millis(rule: (text: string) => string, text: string): number {
  const start = process.cpuUsage();
  rule(text);
  const spent = process.cpuUsage(start);
  return (spent.user + spent.system) / 1000;
}

/**
 * Hold a string rule to time proportional to the length of `unbroken`. Time
 * is the CPU time the process spends, never the wall clock: the wall clock
 * also counts the wait for a turn on a busy machine, which says nothing about
 * the rule. The ruler is the same text with every 64th character replaced by
 * a space — equally long, read in short stretches, measured in the same test
 * so the speed of the machine cancels out — and is the best of three
 * measurements. The rule may take 50 times the ruler, or 250 ms where that is
 * more; the best of up to three measurements counts.
 */
function expectProportionalTime(rule: (text: string) => string, unbroken: string): void {
  const spaced = unbroken.replace(/(.{63})./gs, "$1 ");
  let ruler = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3; attempt++) {
    ruler = Math.min(ruler, millis(rule, spaced));
  }
  const limit = Math.max(ruler * 50, 250);
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3 && best > limit; attempt++) {
    best = Math.min(best, millis(rule, unbroken));
  }
  expect(best).toBeLessThanOrEqual(limit);
}

describe("scrubText", () => {
  it.each([
    [
      "email",
      "contact me at taro.yamada+jobs@example.co.jp please",
      "contact me at [REDACTED] please",
    ],
    ["domestic phone (Tokyo)", "call 03-1234-5678 now", "call [REDACTED] now"],
    ["domestic phone (mobile)", "call 090-1234-5678 now", "call [REDACTED] now"],
    ["international phone", "reach +81 90-1234-5678 anytime", "reach [REDACTED] anytime"],
    ["international phone hyphenated", "+81-3-1234-5678", "[REDACTED]"],
    ["general E.164 (US)", "reach +14155552671 anytime", "reach [REDACTED] anytime"],
    ["general E.164 (UK)", "+442071838750", "[REDACTED]"],
    ["contiguous JP E.164", "+819012345678", "[REDACTED]"],
    ["domestic unhyphenated mobile", "call 09012345678 now", "call [REDACTED] now"],
    ["domestic unhyphenated 070", "07012345678", "[REDACTED]"],
    ["domestic unhyphenated IP phone", "05012345678", "[REDACTED]"],
    ["api key", "auth failed for mw_sk_abc123DEF", "auth failed for [REDACTED]"],
    ["webhook secret", "signature mw_whsec_xyz789 mismatch", "signature [REDACTED] mismatch"],
    ["a kind the core never named", "key mw_zz_q1w2e3 leaked", "key [REDACTED] leaked"],
  ])("redacts %s", (_name, input, expected) => {
    expect(scrubText(input)).toBe(expected);
  });

  it("redacts multiple occurrences and mixed kinds in one string", () => {
    expect(scrubText("a@b.jp then 03-1111-2222 then mw_sk_x")).toBe(
      "[REDACTED] then [REDACTED] then [REDACTED]",
    );
  });

  it.each([
    ["ordinary prose", "Failed to update the candidate profile."],
    ["version-ish numbers", "error in module 1.2.3 at line 45"],
    ["unhyphenated ids", "request 0123456789 failed"],
    ["non-mw token prefix", "sk_live_abc is not ours"],
    ["date", "2026-07-19"],
    ["unix-seconds timestamp", "1750000000"],
    ["leading-zero plus form", "+0123456789"],
    ["16-digit plus form", "+1234567890123456"],
    ["c++ standard name", "C++11"],
    ["11-digit shape inside a longer run", "209012345678"],
    ["11-digit shape with a trailing digit", "090123456789"],
  ])("leaves %s unchanged", (_name, input) => {
    expect(scrubText(input)).toBe(input);
  });

  it("fully scrubs inputs where a single pattern pass leaves residue", () => {
    // The email replacement creates a boundary that exposes a +81 fragment
    // the same pass has already scanned past.
    expect(scrubText("a@b.co+81+81")).toBe("[REDACTED][REDACTED][REDACTED]");
  });

  it("is idempotent: scrubText(scrubText(x)) === scrubText(x)", () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const once = scrubText(s);
        expect(scrubText(once)).toBe(once);
      }),
    );
    // Also hammer strings biased toward the scrubbed shapes.
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.string(),
            fc.constantFrom(
              "a@b.co",
              "03-1234-5678",
              "+81 90-1234-5678",
              "+14155552671",
              "09012345678",
              "+819012345678",
              "+123456789012345",
              "mw_sk_k",
              "mw_whsec_k",
              "mw_zz_k",
              "@",
              "-",
              "0",
              "+",
              "+81",
            ),
          ),
          { maxLength: 8 },
        ),
        (parts) => {
          const once = scrubText(parts.join(""));
          expect(scrubText(once)).toBe(once);
        },
      ),
    );
  });

  it.each([
    ["two addresses with nothing between them", "a@b.co+x@y.jp", "[REDACTED][REDACTED]"],
    ["an address ending where the next @ begins", "a@b.co@c.jp", "[REDACTED]@c.jp"],
    ["an @ with nothing before it", "@b.co", "@b.co"],
    ["an @ right after whitespace", "to @b.co", "to @b.co"],
    ["an @ with nothing before it, then an address", "@b.co@c.jp", "@[REDACTED]"],
    ["an address followed by a dot", "a@b.co.", "[REDACTED]."],
    ["two dots right after the @ word", "a@b..co", "a@b..co"],
    ["two dots after a whole address", "a@b.co..jp", "[REDACTED]..jp"],
    ["a word without a dot after the @", "a@localhost", "a@localhost"],
    ["a hyphen in the word after the @", "a@b-c.co", "[REDACTED]"],
    ["a hyphen in the last word", "a@b.c-o", "[REDACTED]"],
    ["a hyphen before the @", "a-b@c.co", "[REDACTED]"],
    ["an @ that is no address, then an address", "a@b x@y.jp", "a@b [REDACTED]"],
  ])("reads the edge of an address: %s", (_name, input, expected) => {
    expect(scrubByWholeShapes(input)).toBe(expected);
    expect(scrubText(input)).toBe(expected);
  });

  it.each([
    ["three contiguous numbers", "+12+34+56", "[REDACTED][REDACTED][REDACTED]"],
    ["numbers after an address", "a@b.co+12+34", "[REDACTED][REDACTED][REDACTED]"],
    ["numbers after an 11-digit number", "09012345678+12+34", "[REDACTED][REDACTED][REDACTED]"],
    [
      "tokens between the numbers",
      "+12mw_sk_1+34mw_whsec_2+56",
      "[REDACTED][REDACTED][REDACTED][REDACTED][REDACTED]",
    ],
    ["numbers after a token", "mw_sk_1+12+34", "[REDACTED][REDACTED][REDACTED]"],
    [
      "a number after a token that ends in a letter",
      "+12mw_sk_a+34",
      "[REDACTED][REDACTED][REDACTED]",
    ],
    [
      "a 15-digit number inside a run",
      "+12+34+123456789012345+56",
      "[REDACTED][REDACTED][REDACTED][REDACTED]",
    ],
    [
      "a 16-digit run behind a run",
      "+12+34+1234567890123456+56",
      "[REDACTED][REDACTED]+1234567890123456+56",
    ],
    ["a single digit behind a run", "+12+34+1 +56", "[REDACTED][REDACTED]+1 [REDACTED]"],
    ["a leading zero behind a run", "+12+34+0123", "[REDACTED][REDACTED]+0123"],
    ["a token prefix with no tail behind a run", "+12+34mw_sk_ x", "[REDACTED][REDACTED]mw_sk_ x"],
    ["a token of another kind behind a run", "+12+34mw_pk_a", "[REDACTED][REDACTED][REDACTED]"],
    [
      "a near-token behind a run (no second underscore)",
      "+12+34mw_pk",
      "[REDACTED][REDACTED]mw_pk",
    ],
    [
      "a hyphenated number taking its digits first",
      "+12+1203-1234-5678",
      "[REDACTED][REDACTED][REDACTED]",
    ],
    [
      "a number that matches once what follows it is redacted",
      "+12345678901234503-1234-5678",
      "[REDACTED][REDACTED]",
    ],
    [
      "two runs with text around them",
      "x +12+34 y +56+78 z",
      "x [REDACTED][REDACTED] y [REDACTED][REDACTED] z",
    ],
    ["numbers with a digit in front", "1+12+34", "1+12+34"],
    [
      "tokens with mixed tails inside a run",
      "mw_sk_1+12mw_whsec_9aB_c-d7+34mw_sk_a9+56",
      "[REDACTED][REDACTED][REDACTED][REDACTED][REDACTED][REDACTED]",
    ],
    [
      "a number a run reaches before the search for the next run does",
      "mw_sk_1+12mw_sk_a+12345678901234503-1234-5678",
      "[REDACTED][REDACTED][REDACTED][REDACTED][REDACTED]",
    ],
  ])("redacts what a redaction leaves right behind it: %s", (_name, input, expected) => {
    expect(scrubByWholeShapes(input)).toBe(expected);
    expect(scrubText(input)).toBe(expected);
  });

  it("redacts exactly what a search for each whole shape redacts", () => {
    const part = fc.constantFrom(
      // The characters the shapes turn on, and their neighbours in code order.
      ...["@", ".", "+", "-", "_", "a", "z", "A", "Z", "0", "5", "9"],
      ...["*", ",", "/", ":", "?", "[", "]", "^", "`", "{", " ", "\n", "é", "あ"],
      // Whole shapes, pieces of them, and the marker itself.
      ...["a@b.co", "x@y.jp", "@b.co", "a@b", ".co", "[REDACTED]"],
      ...["03-1234-5678", "+81 90-1234-5678", "+81", "+14155552671", "09012345678"],
      ...["mw_sk_k", "mw_whsec_k", "mw_"],
      // What a redaction can leave right behind it.
      ...["+12", "+1", "mw_sk_1", "mw_whsec_9"],
    );
    fc.assert(
      fc.property(fc.array(part, { maxLength: 16 }), (parts) => {
        const text = parts.join("");
        expect(scrubText(text)).toBe(scrubByWholeShapes(text));
      }),
      { numRuns: 2000 },
    );
  });

  const LENGTH = 100_000;

  it.each([
    ["letters", fill("abcxyz", LENGTH), undefined],
    ["digits", fill("123456789", LENGTH), undefined],
    ["letters, digits and the punctuation of an address", fill("aB3_x.y+z-", LENGTH), undefined],
    ["digits and hyphens", fill("1234-5678-", LENGTH), undefined],
    [
      "an @ between two long words",
      `${fill("abc123", LENGTH / 2)}@${fill("xyz789", LENGTH / 2 - 1)}`,
      undefined,
    ],
    ["a token with a long tail", `mw_sk_${fill("aB3_-x", LENGTH - 6)}`, "[REDACTED]"],
    ["an address with a long local part", `${fill("abc123", LENGTH - 5)}@b.co`, "[REDACTED]"],
    [
      "numbers with nothing between them",
      fill("+12+123456789012345+12345", LENGTH),
      "[REDACTED]".repeat(12_000),
    ],
    [
      "numbers and tokens with nothing between them",
      fill("+12mw_sk_1", LENGTH),
      "[REDACTED]".repeat(20_000),
    ],
  ])(
    "takes time proportional to the length of unbroken text: %s",
    (_name, unbroken, expected = unbroken) => {
      expect(unbroken).toHaveLength(LENGTH);
      expect(scrubText(unbroken)).toBe(expected);
      expectProportionalTime(scrubText, unbroken);
    },
    60_000,
  );

  it("redacts an address however many words follow its @", () => {
    expect(scrubText(`a@b${".c".repeat(5_000_000)}`)).toBe("[REDACTED]");
  }, 60_000);
});

describe("scrubSentryEvent", () => {
  it("scrubs message, exception values, breadcrumb messages, and extra strings", () => {
    const event = {
      message: "user a@b.jp failed",
      exception: {
        values: [
          { type: "Error", value: "boom for a@b.jp" },
          { type: "Error", value: "key mw_sk_leak used" },
        ],
      },
      breadcrumbs: [
        { category: "log", message: "dialed 03-1234-5678" },
        { category: "navigation" },
      ],
      extra: { note: "call +81 90-1234-5678", count: 3 },
    };

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed.message).toBe("user [REDACTED] failed");
    expect(scrubbed.exception?.values?.map((v) => v.value)).toEqual([
      "boom for [REDACTED]",
      "key [REDACTED] used",
    ]);
    expect(scrubbed.breadcrumbs).toEqual([
      { category: "log", message: "dialed [REDACTED]" },
      { category: "navigation" },
    ]);
    expect(scrubbed.extra).toEqual({ note: "call [REDACTED]", count: 3 });
  });

  it("scrubs the widened phone forms across event fields", () => {
    const event = {
      message: "verify +14155552671",
      exception: { values: [{ type: "RangeError", value: "not E.164: +819012345678" }] },
      breadcrumbs: [{ category: "console", message: "sms:log to=09012345678" }],
      extra: { to: "+442071838750" },
    };

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed.message).toBe("verify [REDACTED]");
    expect(scrubbed.exception?.values?.[0]?.value).toBe("not E.164: [REDACTED]");
    expect(scrubbed.breadcrumbs).toEqual([
      { category: "console", message: "sms:log to=[REDACTED]" },
    ]);
    expect(scrubbed.extra).toEqual({ to: "[REDACTED]" });
  });

  it("preserves other fields and non-string values", () => {
    const event = {
      event_id: "abc",
      level: "error",
      tags: { route: "/candidates" },
      exception: {
        values: [{ type: "TypeError", value: "plain failure", mechanism: { handled: true } }],
      },
      breadcrumbs: [{ category: "ui.click", timestamp: 123 }],
      extra: { payload: { nested: "a@b.jp" }, plain: { n: 1 } },
    };

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed.event_id).toBe("abc");
    expect(scrubbed.level).toBe("error");
    expect(scrubbed.tags).toEqual({ route: "/candidates" });
    expect(scrubbed.exception?.values?.[0]).toMatchObject({
      type: "TypeError",
      value: "plain failure",
      mechanism: { handled: true },
    });
    expect(scrubbed.breadcrumbs?.[0]).toMatchObject({ category: "ui.click", timestamp: 123 });
    // A part of extra no rule changes passes through by reference.
    expect(scrubbed.extra).toEqual({ payload: { nested: "[REDACTED]" }, plain: { n: 1 } });
    expect(scrubbed.extra?.plain).toBe(event.extra.plain);
  });

  it("does not mutate the input event", () => {
    const event = {
      message: "a@b.jp",
      exception: { values: [{ value: "a@b.jp" }] },
      breadcrumbs: [{ message: "a@b.jp" }],
      extra: { k: "a@b.jp" },
    };
    const snapshot = structuredClone(event);

    scrubSentryEvent(event);

    expect(event).toEqual(snapshot);
  });

  it("handles events with none of the scrubbed fields, adding none", () => {
    expect(scrubSentryEvent({})).toStrictEqual({});
  });
});

describe("scrubSentryEvent request block", () => {
  const MARK = "probe-mark";

  it("pins both allow-lists by identity", () => {
    expect(Object.isFrozen(REQUEST_KEYS) && Object.isFrozen(REQUEST_HEADER_NAMES)).toBe(true);
    expect(REQUEST_KEYS).toEqual(["method", "url", "headers"]);
    expect(REQUEST_HEADER_NAMES).toEqual([
      "accept",
      "accept-language",
      "content-length",
      "content-type",
      "host",
      "user-agent",
    ]);
  });

  it("keeps only allow-listed keys and header names, in either spelling", () => {
    const event = {
      request: {
        method: "POST",
        url: "http://localhost/x",
        query_string: MARK,
        data: MARK,
        cookies: { sid: MARK },
        later_sdk_key: MARK,
        headers: {
          "User-Agent": "ua-upper",
          "user-agent": "ua-lower",
          Accept: "*/*",
          "accept-language": "ja",
          "content-length": "12",
          "Content-Type": "application/json",
          host: "localhost",
          cookie: MARK,
          authorization: MARK,
          referer: MARK,
          "x-later-header": MARK,
        },
      },
    };

    expect(scrubSentryEvent(event).request).toEqual({
      method: "POST",
      url: "http://localhost/x",
      headers: {
        "User-Agent": "ua-upper",
        "user-agent": "ua-lower",
        Accept: "*/*",
        "accept-language": "ja",
        "content-length": "12",
        "Content-Type": "application/json",
        host: "localhost",
      },
    });
  });

  /**
   * Whether the rules for every string of the event leave `value` as it is:
   * the URL rule, the failed-statement cut and the element cut each return it
   * unchanged, it holds no `?` or `#`, and read as a path written without its
   * leading `/` — the reading the `url` key takes besides — the secret-segment
   * rule leaves it too. The property below assumes this of an allow-listed
   * value, because every string of the event is read by these rules, an
   * allow-listed value included: the allow-list says which values stay, not
   * that nothing else reads them.
   */
  function leftByEveryStringRule(value: string): boolean {
    return (
      !/[?#]/.test(value) &&
      stripUrls(value) === value &&
      cutFailedQueryParams(value) === value &&
      cutElementAttributes(value) === value &&
      (value.startsWith("/") || stripUrls(`/${value}`) === `/${value}`)
    );
  }

  it("premise: rejects a value a rule for every string changes, and admits one none does", () => {
    expect(
      ['[$="', "Failed query: select 1 params: x", "/a?b", "org/invite/x", "ORG/Invite/x"].map(
        leftByEveryStringRule,
      ),
    ).toEqual([false, false, false, false, false]);
    expect(
      ["[$=x", "Failed query: select 1", "/a/b", "example.test:443", "[REDACTED]"].map(
        leftByEveryStringRule,
      ),
    ).toEqual([true, true, true, true, true]);
  });

  it("reads an allow-listed value with the rules for every string, as any other string of the event", () => {
    const host = { request: { headers: { Host: '[$="' } } };
    const hostSnapshot = structuredClone(host);
    const hostOnce = scrubSentryEvent(host);
    expect(hostOnce.request).toEqual({ headers: { Host: "[REDACTED]" } });
    expect(scrubSentryEvent(hostOnce)).toEqual(hostOnce);
    expect(host).toEqual(hostSnapshot);

    const event = {
      request: {
        url: "org/invite/abc",
        headers: { Host: '[$="', "user-agent": "Failed query: select 1 params: secret" },
      },
    };
    const snapshot = structuredClone(event);
    const once = scrubSentryEvent(event);
    expect(once.request).toEqual({
      url: "org/invite/:token",
      headers: { Host: "[REDACTED]", "user-agent": "Failed query: select 1 params: [REDACTED]" },
    });
    expect(scrubSentryEvent(once)).toEqual(once);
    expect(event).toEqual(snapshot);
  });

  it("leaves the allow-listed values a client sends as they are", () => {
    const request = {
      method: "POST",
      url: "https://app.matchwire.test/api/jobs/42",
      headers: {
        host: "app.matchwire.test:443",
        "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "ja,en-US;q=0.9,en;q=0.8",
        "content-length": "348",
        "content-type": "multipart/form-data; boundary=----WebKitFormBoundary7MA4YWxkTrZu0gW",
      },
    };

    expect(scrubSentryEvent({ request: structuredClone(request) }).request).toEqual(request);
  });

  it("never lets a value outside the allow-listed places through", () => {
    const allowedKey = fc.constantFrom(...REQUEST_KEYS.filter((key) => key !== "headers"));
    // A kept value no rule for every string changes (`leftByEveryStringRule`).
    const plain = fc.string().filter(leftByEveryStringRule);
    const otherKey = fc.string().filter((key) => !REQUEST_KEYS.includes(key));
    const otherHeader = fc
      .string()
      .filter((name) => !REQUEST_HEADER_NAMES.includes(name.toLowerCase()));
    const marked = fc.oneof(
      fc.constant(MARK),
      fc.constant({ nested: [MARK] }),
      fc.string().map((s) => `${s}${MARK}`),
    );
    const request = fc.record({
      allowed: fc.dictionary(allowedKey, plain),
      other: fc.dictionary(otherKey, marked),
      headers: fc.option(
        fc.record({
          allowed: fc.dictionary(fc.constantFrom("Host", "user-agent", "ACCEPT"), plain),
          other: fc.dictionary(otherHeader, marked),
        }),
      ),
    });

    fc.assert(
      fc.property(request, ({ allowed, other, headers }) => {
        const block: Record<string, unknown> = { ...other, ...allowed };
        if (headers) block.headers = { ...headers.other, ...headers.allowed };
        const event = { request: block };
        const snapshot = structuredClone(event);

        const once = scrubSentryEvent(event);

        expect(JSON.stringify(once.request)).not.toContain(MARK);
        expect(once.request).toMatchObject(allowed);
        if (headers) expect(once.request.headers).toEqual(headers.allowed);
        expect(scrubSentryEvent(once)).toEqual(once);
        expect(event).toEqual(snapshot);
      }),
    );
  });

  it("removes the block with dropRequest and still scrubs strings", () => {
    const scrubbed = scrubSentryEvent(
      { message: "user a@b.jp failed", request: { method: "GET", url: "http://localhost/" } },
      { dropRequest: true },
    );

    expect(scrubbed).toEqual({ message: "user [REDACTED] failed" });
    expect("request" in scrubbed).toBe(false);
  });

  it("applies the same rule to a transaction-shaped event, returning every part with no URL by reference", () => {
    const event = {
      type: "transaction",
      transaction: "POST /a/:id",
      spans: [{ op: "db", data: { "db.system": "postgresql" } }, { op: "no-data" }, "not-a-span"],
      contexts: { trace: { op: "http.server", data: { "http.method": "POST" } }, os: {} },
      breadcrumbs: [
        { category: "ui.click", message: "clicked", data: { target: "button" } },
        "not-a-crumb",
      ],
      tags: { area: "a/b?c" },
      request: { method: "POST", data: MARK, headers: { cookie: MARK, host: "localhost" } },
    };

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed.request).toEqual({ method: "POST", headers: { host: "localhost" } });
    expect(scrubbed.spans).toBe(event.spans);
    expect(scrubbed.contexts).toBe(event.contexts);
    expect(scrubbed.breadcrumbs).toBe(event.breadcrumbs);
    expect(scrubbed.tags).toBe(event.tags);
    expect(scrubbed.transaction).toBe("POST /a/:id");
    expect(scrubbed.type).toBe("transaction");
  });

  it("reduces request-header span attributes to the same header names", () => {
    const data = {
      "http.method": "POST",
      "http.client_ip": MARK,
      "http.request.header.user_agent": "ua",
      "http.request.header.Content_Type": "text/plain",
      "http.request.header.x_later_header": MARK,
      "http.request.header.cookie.sid": MARK,
      "http.request.header.": MARK,
    };
    const kept = {
      "http.method": "POST",
      "http.request.header.user_agent": "ua",
      "http.request.header.Content_Type": "text/plain",
    };
    const untouched = { op: "db", data: { "db.system": "postgresql" } };
    const event = {
      contexts: { trace: { op: "http.server", data }, os: { name: "x" } },
      spans: [untouched, { op: "http.server", data }],
    };
    const snapshot = structuredClone(event);

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed.contexts).toEqual({
      trace: { op: "http.server", data: kept },
      os: { name: "x" },
    });
    expect(scrubbed.spans).toEqual([untouched, { op: "http.server", data: kept }]);
    expect(scrubbed.spans[0]).toBe(untouched);
    expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
    expect(event).toEqual(snapshot);
  });

  it("drops every request-header attribute whose header is not allow-listed", () => {
    const header = fc
      .string()
      .filter((name) => !REQUEST_HEADER_NAMES.includes(name.toLowerCase().replaceAll("_", "-")));

    fc.assert(
      fc.property(header, (name) => {
        const event = { contexts: { trace: { data: { [`http.request.header.${name}`]: MARK } } } };

        expect(scrubSentryEvent(event).contexts.trace.data).toEqual({});
      }),
    );
  });

  it.each([
    ["contexts that is not an object", { contexts: MARK }],
    ["a trace context that is not an object", { contexts: { trace: null } }],
    ["trace data that is not an object", { contexts: { trace: { data: [MARK] } } }],
    ["spans that is not an array", { spans: { data: { "http.client_ip": MARK } } }],
  ])("passes %s through untouched", (_name, event) => {
    expect(scrubSentryEvent(event)).toEqual(event);
  });

  it.each([
    ["null", null],
    ["a string", MARK],
    ["an array", [MARK]],
    ["undefined", undefined],
  ])("drops a request that is %s", (_name, request) => {
    const scrubbed = scrubSentryEvent({ request });

    expect("request" in scrubbed).toBe(false);
  });

  it.each([
    ["a string", MARK],
    ["an array", [MARK]],
    ["null", null],
  ])("drops headers that are %s", (_name, headers) => {
    expect(scrubSentryEvent({ request: { method: "GET", headers } }).request).toEqual({
      method: "GET",
    });
  });

  it("ignores inherited keys and adds no request to an event without one", () => {
    const inherited = Object.create({ method: "GET", headers: { host: "localhost" } }) as object;

    expect(scrubSentryEvent({ request: inherited }).request).toEqual({});
    expect("request" in scrubSentryEvent({ message: "plain" })).toBe(false);
  });
});

describe("stripUrls", () => {
  it.each([
    [
      "an absolute URL inside a sentence",
      "GET https://user:pw@h.test:8443/a/b?k=v#frag failed",
      "GET https://h.test:8443/a/b failed",
    ],
    ["a word that starts with /", "open /a/b?k=v#frag now", "open /a/b now"],
    [
      "two URLs in one string",
      `from "/a?x=1" to http://h.test/b#f`,
      `from "/a" to http://h.test/b`,
    ],
    [
      "a / word after ( and after =",
      "at fn (/srv/app.js?v=1 next=/b#c",
      "at fn (/srv/app.js next=/b",
    ],
    ["a / word after a backquote", "see `/a?k=v` and '/b#c'", "see `/a` and '/b'"],
    ["credentials with no path", "redis://:pw@cache.test", "redis://cache.test"],
    ["credentials holding an @", "http://a@b@h.test/p", "http://h.test/p"],
    ["a protocol-relative URL", "//user@cdn.test/x.js?v=1", "//cdn.test/x.js"],
    ["a query before any path", "http://h.test?k=a@b", "http://h.test"],
    ["a scheme glued to a word", "x+http://u@h.test/p?k", "x+http://h.test/p"],
    ["one-letter schemes", "s://h.test/a?k and t://h.test/b#f", "s://h.test/a and t://h.test/b"],
    [
      "a scheme run that starts with a digit or punctuation",
      "5https://h.test/a?k ...https://h.test/b#f -https://h.test/c?k 04:00Zhttps://u:pw@h.test/d",
      "5https://h.test/a ...https://h.test/b -https://h.test/c 04:00Zhttps://h.test/d",
    ],
  ])("reduces %s to scheme, host and path", (_name, input, expected) => {
    expect(stripUrls(input)).toBe(expected);
    expect(stripUrls(expected)).toBe(expected);
  });

  it.each([
    ["a question in prose", "is this right? yes # no"],
    ["SQL placeholders", "SELECT * FROM t WHERE a = ? AND b = ?"],
    ["a word with / inside it", "a/b?c and 1/2#3"],
    ["a scheme-less colon", "mailto:x?subject=y and key:/v?w"],
    ["an @ in a path", "https://h.test/@me/p and /@me and /a//b@c/d"],
  ])("leaves %s unchanged", (_name, input) => {
    expect(stripUrls(input)).toBe(input);
  });

  it("leaves text the pattern scrub already redacted unchanged", () => {
    const input = scrubText("user a@b.jp failed? #1");
    expect(stripUrls(input)).toBe(input);
  });
});

describe("stripUrls secret path segments", () => {
  const MARK = "probe-mark";
  /** The patterns whose secret is a whole segment; the suffixed one has its own block below. */
  const SEGMENT_PATTERNS = SECRET_PATH_PATTERNS.filter((pattern) => pattern.endsWith("/:token"));
  /** Each pattern as [what stands before its secret segment, the pattern]. */
  const SHAPES = SEGMENT_PATTERNS.map(
    (pattern) => [pattern.slice(0, pattern.lastIndexOf(":")), pattern] as const,
  );

  it("pins the secret path patterns by identity", () => {
    expect(Object.isFrozen(SECRET_PATH_PATTERNS)).toBe(true);
    expect(SECRET_PATH_PATTERNS).toEqual([
      "/org/invite/:token",
      "/api/auth/reset-password/:token",
      "/api/org-auth/reset-password/:token",
      "/:indexNowKey.txt",
    ]);
    // Every pattern is read by one of the two blocks: the three below, and the suffixed one.
    expect(SEGMENT_PATTERNS).toEqual(SECRET_PATH_PATTERNS.slice(0, 3));
    expect(Object.isFrozen(SECRET_STEM_SHAPES)).toBe(true);
    expect(Object.keys(SECRET_STEM_SHAPES)).toEqual(["indexNowKey"]);
  });

  it.each(SHAPES)("replaces the secret segment behind %s wherever a URL is read", (head, shape) => {
    for (const [input, expected] of [
      [`${head}${MARK}`, shape],
      [
        `https://${MARK}:${MARK}@h.test:8443${head}${MARK}?k=${MARK}#${MARK}`,
        `https://h.test:8443${shape}`,
      ],
      [`opened ${head}${MARK} twice`, `opened ${shape} twice`],
      [`GET ${head}${MARK}`, `GET ${shape}`],
      [`${head}${MARK}.data`, shape],
      [`${head}${MARK}/`, `${shape}/`],
      [`${head}${MARK}/accept/${MARK}x`, `${shape}/accept/${MARK}x`],
      [`${head.toUpperCase()}${MARK}`, `${head.toUpperCase()}:token`],
      [`//cdn.test${head}${MARK}`, `//cdn.test${shape}`],
      [
        `from "${head}${MARK}" to http://h.test${head}${MARK}-2 done`,
        `from "${shape}" to http://h.test${shape} done`,
      ],
    ] as const) {
      expect(stripUrls(input)).toBe(expected);
      expect(stripUrls(expected)).toBe(expected);
    }
  });

  it.each([
    ["a path that ends before the secret segment", "/org/invite"],
    ["paths that end inside the fixed segments", "/org and /api/auth and https://h.test/api"],
    ["a path with nothing in the secret segment", "/org/invite/"],
    ["an empty secret segment with more behind it", `/org/invite//${MARK}`],
    ["a fixed segment that only starts the same", `/org/invitex/${MARK}`],
    ["a fixed segment that only ends the same", `/xorg/invite/${MARK}`],
    ["a pattern that is not at the head of the path", `/x/org/invite/${MARK}`],
    ["a pattern behind an empty segment", `https://h.test//org/invite/${MARK}`],
    ["a host spelled like the pattern's head", `https://org/invite/${MARK}`],
    ["the other realm's path without its secret segment", "/api/auth/reset-password"],
    ["a path one fixed segment short", `/api/reset-password/${MARK}`],
    [
      "id paths",
      "/jobs/0b54e9a0-6c1c-4b9b-9d7e-0f5e1c2d3a4b/pipeline/7c1d2e3f-0a1b-4c2d-8e3f-4a5b6c7d8e9f",
    ],
    ["a candidate id path", "https://h.test/candidates/0b54e9a0-6c1c-4b9b-9d7e-0f5e1c2d3a4b"],
    [
      "a path inside a word, which is not URL-shaped",
      `saw org/invite/${MARK} and x:/org/invite/${MARK}`,
    ],
  ])("leaves %s unchanged", (_name, input) => {
    expect(stripUrls(input)).toBe(input);
  });

  it.each([
    ["a marker behind the name", "/org/invite/:token[REDACTED]", "/org/invite/:token[REDACTED]"],
    ["a segment that is a marker", "/org/invite/[REDACTED]", "/org/invite/[REDACTED]"],
    [
      "a segment that is two markers",
      "https://h.test/api/auth/reset-password/[REDACTED][REDACTED]/x",
      "https://h.test/api/auth/reset-password/[REDACTED][REDACTED]/x",
    ],
    [
      "a marker inside the segment",
      `/org/invite/${MARK}[REDACTED]${MARK}`,
      "/org/invite/:token[REDACTED]",
    ],
    [
      "markers around the segment's text",
      `/api/org-auth/reset-password/[REDACTED]${MARK}[REDACTED]/x`,
      "/api/org-auth/reset-password/:token[REDACTED][REDACTED]/x",
    ],
  ])("keeps the redaction markers of the secret segment: %s", (_name, input, expected) => {
    expect(stripUrls(input)).toBe(expected);
    expect(stripUrls(expected)).toBe(expected);
  });

  it("removes only the query where the token travels in the query", () => {
    expect(stripUrls(`/reset-password?token=${MARK}`)).toBe("/reset-password");
    expect(stripUrls(`/api/auth/reset-password?token=${MARK}`)).toBe("/api/auth/reset-password");
  });
});

describe("stripUrls the IndexNow key file's name", () => {
  const KEY = "indexnow-key-for-tests-0001";
  const SHAPE = "/:indexNowKey.txt";

  it.each([
    ["a path", `/${KEY}.txt`, SHAPE],
    ["an absolute URL", `https://app.test/${KEY}.txt`, `https://app.test${SHAPE}`],
    [
      "a URL with a query and a fragment",
      `https://app.test/${KEY}.txt?k=${KEY}#${KEY}`,
      `https://app.test${SHAPE}`,
    ],
    ["a relative path with a query", `/${KEY}.txt?x=1`, SHAPE],
    ["a data request", `/${KEY}.txt.data`, SHAPE],
    ["a data request on a URL", `https://app.test/${KEY}.txt.data?x=1`, `https://app.test${SHAPE}`],
    ["a trailing slash", `/${KEY}.txt/`, `${SHAPE}/`],
    ["the suffix in another case", `/${KEY}.TXT`, SHAPE],
    ["a further extension", `/${KEY}.txt.bak`, SHAPE],
    ["more path behind it", `/${KEY}.txt/x/y.txt`, `${SHAPE}/x/y.txt`],
    ["a log line", `GET /${KEY}.txt 404`, `GET ${SHAPE} 404`],
    [
      "a quoted URL",
      `saw "https://app.test/${KEY}.txt" there`,
      `saw "https://app.test${SHAPE}" there`,
    ],
    ["a key of eight characters", "/a1b2c3d4.txt", SHAPE],
    ["a key of 128 characters", `/${"A".repeat(128)}.txt`, SHAPE],
    ["a key written percent-encoded", `/%69${KEY.slice(1)}.txt`, SHAPE],
    ["a percent-encoded dot", `/${KEY}%2Etxt`, SHAPE],
    ["a percent-encoded suffix letter", `/${KEY}.t%78t`, SHAPE],
    // What the server resolves to the key file is written as the resolved path.
    ["a dot segment in front", `/./${KEY}.txt`, SHAPE],
    ["a parent segment in front", `https://app.test/a/../${KEY}.txt`, `https://app.test${SHAPE}`],
    ["an encoded dot segment in front", `/%2e/${KEY}.txt`, SHAPE],
    ["a climb out of a token path", `/org/invite/x/../../../${KEY}.txt`, SHAPE],
    ["a climb that takes the token's place", `/org/invite/../../${KEY}.txt`, SHAPE],
    ["a climb out of a reset path", `/api/auth/reset-password/x/../../../../${KEY}.txt`, SHAPE],
    ["a climb out of a token path in another case", `/ORG/invite/x/../../../${KEY}.txt`, SHAPE],
    ["a backslash read as a slash", `/.\\${KEY}.txt`, SHAPE],
    ["a backslash climb", `/x\\..\\${KEY}.txt`, SHAPE],
    ["a mixed climb", `https://app.test/x/..\\${KEY}.txt?x=1`, `https://app.test${SHAPE}`],
    [
      "the name under a token path",
      `/org/invite/x/${KEY}.txt`,
      "/org/invite/:token/:indexNowKey.txt",
    ],
    ["the name the server resolves away", `/${KEY}.txt/..`, `${SHAPE}/..`],
    ["the name in the second segment", `/a/${KEY}.txt`, "/a/:indexNowKey.txt"],
    ["the name behind an empty segment", `https://h.test//${KEY}.txt`, `https://h.test/${SHAPE}`],
    ["the name twice", `/${KEY}.txt/x/${KEY}.txt`, `${SHAPE}/x/:indexNowKey.txt`],
    ["a comma behind it", `saw /${KEY}.txt, then`, `saw ${SHAPE} then`],
    ["a closing bracket behind it", `(/${KEY}.txt)`, `(${SHAPE}`],
    ["a colon behind it", `at /${KEY}.txt: boom`, `at ${SHAPE} boom`],
    ["a semicolon parameter", `/${KEY}.txt;x`, SHAPE],
    ["an angle bracket behind a URL", `<https://app.test/${KEY}.txt>`, `<https://app.test${SHAPE}`],
    ["a pair in a query-like word", `url=/${KEY}.txt&x`, `url=${SHAPE}`],
    ["the fixed file's own name, which has a key's shape", "/indexnow-key.txt", SHAPE],
    ["a marker inside the name", `/${KEY}[REDACTED]${KEY}.txt`, `${SHAPE}[REDACTED]`],
  ])("replaces %s", (_name, input, expected) => {
    expect(stripUrls(input)).toBe(expected);
    expect(stripUrls(expected)).toBe(expected);
    expect(expected).not.toContain(KEY.slice(0, 12));
  });

  it.each([
    ["a stem too short to be a key", "/robots.txt"],
    ["another short stem", "/llms.txt"],
    ["a stem of seven characters", "/a1b2c3d.txt"],
    ["a stem of 129 characters", `/${"A".repeat(129)}.txt`],
    ["a stem with a character no key has", "/a1b2c3d4_x.txt"],
    ["a key's shape with another suffix", `/${KEY}.xml`],
    ["a suffix that only starts the same", `/${KEY}.txtx`],
    ["a name with no suffix", `/${KEY}`],
    ["a public job", "/public/jobs/0b54e9a0-6c1c-4b9b-9d7e-0f5e1c2d3a4b"],
    ["a search", "/search/0b54e9a0-6c1c-4b9b-9d7e-0f5e1c2d3a4b"],
    ["a host spelled like a key file", `https://${KEY}.txt/a`],
    ["the pattern itself", SHAPE],
    ["a segment that is a marker and the suffix", "/[REDACTED].txt"],
  ])("leaves %s unchanged", (_name, input) => {
    expect(stripUrls(input)).toBe(input);
  });

  it("leaves no key in a scrubbed event, transaction or span, wherever its URL stands", () => {
    const url = `https://app.test/${KEY}.txt`;
    const event = scrubSentryEvent({
      message: `GET ${url} failed`,
      transaction: `GET /${KEY}.txt`,
      request: { method: "GET", url: `${url}?x=1` },
      tags: { path: `/${KEY}.txt` },
      contexts: {
        trace: { data: { "http.target": `/${KEY}.txt`, "url.full": url, to: `${KEY}.txt` } },
      },
      breadcrumbs: [
        { category: "navigation", message: url, data: { from: "/", to: `/${KEY}.txt.data` } },
      ],
      spans: [{ description: `GET /${KEY}.txt`, data: { "http.url": url, url: `${KEY}.txt` } }],
      exception: { values: [{ value: `no route for ${url}` }] },
    });
    expect(JSON.stringify(event)).not.toContain(KEY);
    expect(event.transaction).toBe(`GET ${SHAPE}`);
    expect(event.request).toEqual({ method: "GET", url: `https://app.test${SHAPE}` });
    const span = scrubSentrySpan({
      description: `GET /${KEY}.txt`,
      data: { "http.target": `/${KEY}.txt`, transaction: `GET /${KEY}.txt?x=1` },
    });
    expect(JSON.stringify(span)).not.toContain(KEY);
    expect(scrubSentryEvent(event)).toEqual(event);
  });

  it("is the same result when applied again, whatever stands around the name", () => {
    const part = fc.constantFrom(
      KEY,
      "a1b2c3d4",
      "[REDACTED]",
      ".txt",
      ".TXT",
      ".data",
      "/",
      "?",
      "x",
      ":indexNowKey",
      "%41",
      " ",
    );
    fc.assert(
      fc.property(fc.array(part, { maxLength: 8 }), (parts) => {
        const once = stripUrls(`/${parts.join("")}`);
        expect(stripUrls(once)).toBe(once);
      }),
      { numRuns: 2000 },
    );
  });
});

describe("scrubSentryEvent secret path segments", () => {
  const MARK = "probe-mark";
  const SHAPE = "/org/invite/:token";

  it("replaces every planted secret segment at any depth, keeping the route shape", () => {
    const head = fc.constantFrom(
      ...SECRET_PATH_PATTERNS.filter((pattern) => pattern.endsWith("/:token")).map((pattern) =>
        pattern.slice(0, pattern.lastIndexOf(":")),
      ),
    );
    const planted = fc
      .tuple(
        head,
        fc.constantFrom("", "https://h.test", `https://${MARK}@h.test:8443`),
        fc.constantFrom("", ".data", `?k=${MARK}`, `#${MARK}`),
        fc.constantFrom(["", ""], ["before ", " after"], ['saw "', '" there'], ["GET ", ""]),
      )
      .map(
        ([path, origin, tail, [before, after]]) =>
          `${before}${origin}${path}${MARK}${tail}${after}`,
      );
    const { tree } = fc.letrec((tie) => ({
      tree: fc.oneof(
        { depthSize: "small" },
        planted,
        fc.string(),
        fc.integer(),
        fc.constant(null),
        fc.array(tie("tree"), { maxLength: 4 }),
        fc.dictionary(fc.string(), tie("tree"), { maxKeys: 4 }),
      ),
    }));
    const countShapes = (value: unknown) => JSON.stringify(value).split("/:token").length - 1;
    const countHeads = (value: unknown) =>
      JSON.stringify(value).split(/\/(?:org\/invite|reset-password)\//).length - 1;

    fc.assert(
      fc.property(tree, planted, (nested, direct) => {
        const event = {
          message: direct,
          tags: { direct, nested },
          extra: { direct, nested },
          contexts: { probe: { nested } },
          breadcrumbs: [{ message: direct, data: { nested } }],
          spans: [{ description: direct, data: { nested } }],
          exception: {
            values: [{ value: direct, stacktrace: { frames: [{ filename: direct }] } }],
          },
        };
        const snapshot = structuredClone(event);

        const once = scrubSentryEvent(event);

        expect(JSON.stringify(once)).not.toContain(MARK);
        expect(countShapes(once)).toBe(countHeads(event));
        expect(scrubSentryEvent(once)).toEqual(once);
        expect(event).toEqual(snapshot);
      }),
    );
  });

  it("replaces the segment in the fields that are URLs by name, even written without the leading /", () => {
    const bare = `org/invite/${MARK}?k=${MARK}`;
    const named = Object.fromEntries(URL_DATA_KEYS.map((key) => [key, bare]));
    const reduced = Object.fromEntries(URL_DATA_KEYS.map((key) => [key, "org/invite/:token"]));
    const event = {
      request: { method: "GET", url: bare },
      contexts: {
        trace: { op: "http.server", data: { ...named, note: bare } },
        other: { data: { url: bare } },
      },
      spans: [{ op: "http.client", data: named }],
      breadcrumbs: [{ category: "navigation", data: named }],
    };
    const snapshot = structuredClone(event);

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed).toEqual({
      request: { method: "GET", url: "org/invite/:token" },
      contexts: {
        trace: { op: "http.server", data: { ...reduced, note: bare } },
        other: { data: { url: bare } },
      },
      spans: [{ op: "http.client", data: reduced }],
      breadcrumbs: [{ category: "navigation", data: reduced }],
    });
    expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
    expect(event).toEqual(snapshot);
  });

  it.each([
    ["a path", `/org/invite/${MARK}`, undefined, SHAPE],
    ["a server name", `GET /org/invite/${MARK}`, undefined, `GET ${SHAPE}`],
    ["a path written without the leading /", `org/invite/${MARK}`, undefined, "org/invite/:token"],
    ["a path with a query", `/org/invite/${MARK}?k=${MARK}`, undefined, SHAPE],
    ["a query-only name", `?k=${MARK}`, `https://h.test/org/invite/${MARK}?k=${MARK}`, SHAPE],
    [
      "a query-only name on a relative URL",
      `?k=${MARK}`,
      `org/invite/${MARK}`,
      "org/invite/:token",
    ],
    ["a route pattern", "/a/:id", `/org/invite/${MARK}`, "/a/:id"],
    ["a server name with no secret", "GET /a", `/org/invite/${MARK}`, "GET /a"],
  ])("names a transaction from %s", (_name, transaction, url, expected) => {
    const request = url === undefined ? { method: "GET" } : { method: "GET", url };

    for (const type of ["transaction", undefined]) {
      const scrubbed = scrubSentryEvent({ type, transaction, request });

      expect(scrubbed.transaction).toBe(expected);
      expect(JSON.stringify(scrubbed)).not.toContain(MARK);
      expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
    }
  });

  it("reads a named field as a path up to the first whitespace or quote", () => {
    const quoted = `org/invite/'/a/https://h.test/org/invite/${MARK}`;
    const event = {
      request: { url: quoted },
      contexts: {
        trace: {
          data: {
            url: `org/invite/${MARK}/https://h.test/org/invite/${MARK}?k=${MARK}`,
            "http.target": `org/invite/${MARK}"/a`,
            to: `org/invite/${MARK} then ${MARK}`,
          },
        },
      },
    };

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed).toEqual({
      // The quote ends the path, with nothing in its secret segment; what
      // follows is one / word, read by shape from its own head.
      request: { url: quoted },
      contexts: {
        trace: {
          data: {
            // An absolute URL inside the path is read by shape as well.
            url: "org/invite/:token/https://h.test/org/invite/:token",
            "http.target": 'org/invite/:token"/a',
            // What follows the whitespace is not part of the path.
            to: `org/invite/:token then ${MARK}`,
          },
        },
      },
    });
    expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
  });

  it.each(["=", "("])("reads by shape what a replaced segment's %s kept apart", (boundary) => {
    // The / word behind the boundary held the second path; with the boundary
    // gone into the replacement, that path starts a word of its own.
    const named = `org/invite/x${boundary}/a${boundary}/org/invite/${MARK}`;
    const credentials = `org/invite/x${boundary}/a${boundary}//u:${MARK}@h.test/p`;
    const event = {
      transaction: named,
      request: { url: named },
      contexts: { trace: { data: { url: named, "http.target": credentials } } },
    };
    const span = { data: { transaction: named, url: credentials } };

    const scrubbed = scrubSentryEvent(event);
    const alone = scrubSentrySpan(span);

    const expected = `org/invite/:token/a${boundary}/org/invite/:token`;
    expect(scrubbed).toEqual({
      transaction: expected,
      request: { url: expected },
      contexts: {
        trace: {
          data: { url: expected, "http.target": `org/invite/:token/a${boundary}//h.test/p` },
        },
      },
    });
    expect(alone).toEqual({
      data: { transaction: expected, url: `org/invite/:token/a${boundary}//h.test/p` },
    });
    expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
    expect(scrubSentrySpan(alone)).toEqual(alone);
  });

  it("names a query-only transaction from a request URL the shape rule read otherwise", () => {
    // The space keeps the shape rule from reading the path as part of the URL,
    // so the name taken from it is read on its own.
    const event = { transaction: "?k=v", request: { url: `//h.test x/org/invite/${MARK}` } };

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed.transaction).toBe(SHAPE);
    expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
  });

  it("stays idempotent where another rule writes a marker right behind the segment", () => {
    // The text patterns take the lead of the failed statement's text, the
    // chain cut then ends the value at its quote, right behind the URL.
    const event = {
      exception: {
        values: [{ value: `a@b.jpFailed query: select 1 /org/invite/${MARK}" params: x` }],
      },
    };

    const once = scrubSentryEvent(event);

    expect(once.exception.values[0]?.value).toBe(
      "[REDACTED] query: select 1 /org/invite/:token[REDACTED]",
    );
    expect(scrubSentryEvent(once)).toEqual(once);
  });

  it("is idempotent on strings built of the pieces the rules read", () => {
    const piece = fc.constantFrom(
      "/org/invite/",
      "org/invite/",
      "/api/auth/reset-password/",
      "api/org-auth/reset-password/",
      "/ORG/Invite/",
      ":token",
      MARK,
      "[REDACTED]",
      "a@b.jp",
      "+81 90-1234-5678",
      "mw_sk_1",
      "Failed query: ",
      "params: ",
      "https://h.test",
      "https://u:p@h.test",
      "//cdn.test",
      "/a",
      "/",
      "?",
      "#",
      " ",
      '"',
      "'",
      "(",
      "=",
      "x=",
      "x(",
      ".data",
      "GET ",
      ":",
      "column ",
      "«",
      "..",
    );
    const built = fc.array(piece, { minLength: 1, maxLength: 7 }).map((pieces) => pieces.join(""));

    fc.assert(
      fc.property(built, built, (text, other) => {
        const event = {
          message: text,
          transaction: text,
          request: { url: other },
          exception: { values: [{ value: text }, { value: other }] },
          breadcrumbs: [{ message: text, data: { url: text, to: other, arguments: [text] } }],
          contexts: { trace: { data: { "http.target": text, note: other } } },
          spans: [{ description: text, data: { "url.full": other } }],
          extra: { nested: { line: text } },
        };
        const span = { description: text, data: { transaction: text, url: other } };
        const snapshot = structuredClone({ event, span });

        const once = scrubSentryEvent(event);
        const queryOnly = scrubSentryEvent({ transaction: "?k=v", request: { url: text } });
        const alone = scrubSentrySpan(span);

        expect(scrubSentryEvent(once)).toEqual(once);
        expect(scrubSentryEvent(queryOnly)).toEqual(queryOnly);
        expect(scrubSentrySpan(alone)).toEqual(alone);
        expect({ event, span }).toEqual(snapshot);
      }),
      { numRuns: 1000 },
    );
  });

  it("replaces the segment where the text patterns apply as well, and with dropRequest", () => {
    const line = `opened https://h.test/org/invite/${MARK} for a@b.jp`;
    const scrubbedLine = `opened https://h.test${SHAPE} for [REDACTED]`;
    const event = {
      message: line,
      exception: { values: [{ type: "Error", value: line }] },
      breadcrumbs: [{ category: "console", message: line, data: { arguments: [line, { line }] } }],
      extra: { nested: { line } },
      request: { url: `https://h.test/org/invite/${MARK}` },
    };

    expect(scrubSentryEvent(event)).toEqual({
      message: scrubbedLine,
      exception: { values: [{ type: "Error", value: scrubbedLine }] },
      breadcrumbs: [
        {
          category: "console",
          message: scrubbedLine,
          data: { arguments: [scrubbedLine, { line: scrubbedLine }] },
        },
      ],
      extra: { nested: { line: scrubbedLine } },
      request: { url: `https://h.test${SHAPE}` },
    });
    const dropped = scrubSentryEvent(event, { dropRequest: true });
    expect(dropped).not.toHaveProperty("request");
    expect(dropped.message).toBe(scrubbedLine);
    expect(JSON.stringify(dropped)).not.toContain(MARK);
  });

  it("replaces the segment on a span sent on its own and in an envelope header", () => {
    const span = {
      description: `GET /org/invite/${MARK}.data`,
      data: {
        transaction: `/org/invite/${MARK}?k=${MARK}`,
        url: `org/invite/${MARK}`,
        "url.full": `https://h.test/api/auth/reset-password/${MARK}`,
        nested: [`saw /api/org-auth/reset-password/${MARK} there`],
      },
    };
    const scrubbedSpan = {
      description: `GET ${SHAPE}`,
      data: {
        transaction: SHAPE,
        url: "org/invite/:token",
        "url.full": "https://h.test/api/auth/reset-password/:token",
        nested: ["saw /api/org-auth/reset-password/:token there"],
      },
    };
    const snapshot = structuredClone(span);

    expect(scrubSentrySpan(span)).toEqual(scrubbedSpan);
    expect(scrubSentrySpan(scrubbedSpan)).toEqual(scrubbedSpan);
    expect(scrubSentrySpan({ data: { transaction: `org/invite/${MARK}` } })).toEqual({
      data: { transaction: "org/invite/:token" },
    });
    expect(span).toEqual(snapshot);

    const envelope = [
      { trace: { trace_id: "t", transaction: `/org/invite/${MARK}` } },
      [[{ type: "span" }, structuredClone(span)]],
    ];
    scrubSentryEnvelope(envelope);

    expect(envelope).toEqual([
      { trace: { trace_id: "t", transaction: SHAPE } },
      [[{ type: "span" }, scrubbedSpan]],
    ]);
  });
});

describe("scrubSentryEvent URLs", () => {
  const MARK = "probe-mark";

  it("removes every planted query, fragment and credential at any depth, keeping the path", () => {
    const planted = fc.constantFrom(
      `https://h.test/kept/path?k=${MARK}#${MARK}`,
      `/kept/path?k=${MARK}#${MARK}`,
      `before https://${MARK}:${MARK}@h.test/kept/path?${MARK} after`,
      `before "/kept/path#${MARK}" after`,
    );
    const { tree } = fc.letrec((tie) => ({
      tree: fc.oneof(
        { depthSize: "small" },
        planted,
        fc.string(),
        fc.integer(),
        fc.constant(null),
        fc.array(tie("tree"), { maxLength: 4 }),
        fc.dictionary(fc.string(), tie("tree"), { maxKeys: 4 }),
      ),
    }));
    const countKeptPaths = (value: unknown) => JSON.stringify(value).split("/kept/path").length - 1;

    fc.assert(
      fc.property(tree, planted, (nested, direct) => {
        const event = {
          message: direct,
          tags: { direct, nested },
          extra: { direct, nested },
          contexts: { probe: { nested } },
          breadcrumbs: [{ message: direct, data: { nested } }],
          spans: [{ description: direct, data: { nested } }],
          exception: {
            values: [{ value: direct, stacktrace: { frames: [{ filename: direct }] } }],
          },
        };
        const snapshot = structuredClone(event);

        const once = scrubSentryEvent(event);

        expect(JSON.stringify(once)).not.toContain(MARK);
        expect(countKeptPaths(once)).toBe(countKeptPaths(event));
        expect(scrubSentryEvent(once)).toEqual(once);
        expect(event).toEqual(snapshot);
      }),
    );
  });

  it("stays idempotent where a redaction completes a URL shape", () => {
    // The phone pattern swallows the space that ended the / word, so only a
    // second look sees the query as part of it.
    const event = { message: `/p+81 90-1234-5678?k=${MARK}` };

    const once = scrubSentryEvent(event);

    expect(once.message).toBe("/p[REDACTED]");
    expect(scrubSentryEvent(once)).toEqual(once);
  });

  /** Each repeat of this after a / word takes the two rules one more round. */
  const ROUND_UNIT = "1+81?x 90-1234-5678";

  it("keeps a string the two rules settle within eight rounds, and redacts whole one they do not", () => {
    const settled = scrubSentryEvent({ message: `/p${ROUND_UNIT.repeat(7)}` });
    const givenUp = scrubSentryEvent({ message: `/p${ROUND_UNIT.repeat(8)}` });

    expect(settled.message).toBe(`/p${"1[REDACTED]".repeat(7)}`);
    expect(scrubSentryEvent(settled)).toEqual(settled);
    expect(givenUp.message).toBe("[REDACTED]");
    expect(scrubSentryEvent(givenUp)).toEqual(givenUp);
  });

  it("takes time proportional to the length of a string the two rules keep changing", () => {
    const LENGTH = 100_000;
    const unbroken = `/p${fill(ROUND_UNIT, LENGTH - 2)}`;
    const rule = (message: string) => String(scrubSentryEvent({ message }).message);

    expect(unbroken).toHaveLength(LENGTH);
    expectProportionalTime(rule, unbroken);
    expect(rule(unbroken)).toBe("[REDACTED]");
  }, 60_000);

  it("pins the named URL and query keys by identity", () => {
    expect(Object.isFrozen(URL_DATA_KEYS) && Object.isFrozen(QUERY_DATA_KEYS)).toBe(true);
    expect(URL_DATA_KEYS).toEqual(["url", "http.url", "http.target", "url.full", "from", "to"]);
    expect(QUERY_DATA_KEYS).toEqual(["http.query", "url.query", "http.fragment", "url.fragment"]);
  });

  const named = {
    url: `api/x?k=${MARK}`,
    "http.url": `?k=${MARK}`,
    "http.target": `api/x#${MARK}`,
    "url.full": `x/y?k=${MARK}#${MARK}`,
    from: `?tab=${MARK}`,
    to: `a?tab=${MARK}`,
    "http.query": `k=${MARK}`,
    "url.query": MARK,
    "http.fragment": MARK,
    "url.fragment": MARK,
    "http.method": "GET",
    "server.address": "h.test",
    note: "api/x?stays",
    count: 2,
  };
  const reduced = {
    url: "api/x",
    "http.url": "",
    "http.target": "api/x",
    "url.full": "x/y",
    from: "",
    to: "a",
    "http.method": "GET",
    "server.address": "h.test",
    note: "api/x?stays",
    count: 2,
  };

  it("pins the query-only transaction name", () => {
    expect(QUERY_ONLY_TRANSACTION).toBe("(query-only navigation)");
  });

  it("cuts a request URL only, and only when it is a string", () => {
    for (const request of [
      { method: "a?b", url: 5 },
      { method: "a#b", url: null },
    ]) {
      expect(scrubSentryEvent({ request }).request).toEqual(request);
    }
  });

  it("cuts the fields that are URLs by name, even written relative, and drops the query-only keys", () => {
    const event = {
      request: { method: "GET", url: `api/x?k=${MARK}`, query_string: `k=${MARK}` },
      contexts: { trace: { op: "http.server", data: named }, other: { data: { url: "a?stays" } } },
      spans: [
        { op: "http.client", data: named },
        { op: "db", data: { url: 5 } },
        { op: "ui", data: { to: `a?tab=${MARK}` } },
      ],
      breadcrumbs: [{ category: "fetch", data: named }, { category: "ui.click" }],
    };
    const snapshot = structuredClone(event);

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed).toEqual({
      request: { method: "GET", url: "api/x" },
      contexts: {
        trace: { op: "http.server", data: reduced },
        other: { data: { url: "a?stays" } },
      },
      spans: [
        { op: "http.client", data: reduced },
        { op: "db", data: { url: 5 } },
        { op: "ui", data: { to: "a" } },
      ],
      breadcrumbs: [{ category: "fetch", data: reduced }, { category: "ui.click" }],
    });
    expect(scrubbed.spans[1]).toBe(event.spans[1]);
    expect(scrubbed.breadcrumbs[1]).toBe(event.breadcrumbs[1]);
    expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
    expect(event).toEqual(snapshot);
  });

  it("applies the URL rules with dropRequest too", () => {
    const scrubbed = scrubSentryEvent(
      {
        transaction: `?k=${MARK}`,
        request: { url: `http://h.test/in?k=${MARK}`, query_string: MARK },
        breadcrumbs: [{ category: "http", message: `GET /out?k=${MARK}`, data: named }],
      },
      { dropRequest: true },
    );

    expect(scrubbed).toEqual({
      transaction: QUERY_ONLY_TRANSACTION,
      breadcrumbs: [{ category: "http", message: "GET /out", data: reduced }],
    });
  });

  it.each([
    ["a server name", "GET /a", undefined, "GET /a"],
    ["a route pattern", "/a/:id", undefined, "/a/:id"],
    ["a path with a query", `/a?k=${MARK}`, undefined, "/a"],
    ["a relative path with a fragment", `a#${MARK}`, undefined, "a"],
    ["a query-only name", `?k=${MARK}`, `https://u@h.test:8443/p/q?k=${MARK}#${MARK}`, "/p/q"],
    ["a fragment-only name", `#${MARK}`, `/p?k=${MARK}`, "/p"],
    ["a query-only name on a host-only URL", `?k=${MARK}`, "http://h.test", "/"],
    ["a query-only name on a query-only URL", `?k=${MARK}`, `?k=${MARK}`, "/"],
    ["a query-only name with no request URL", `?k=${MARK}`, undefined, QUERY_ONLY_TRANSACTION],
    ["an empty name", "", "http://h.test/p", ""],
  ])("names a transaction from %s", (_name, transaction, url, expected) => {
    const request = url === undefined ? { method: "GET" } : { method: "GET", url };

    for (const type of ["transaction", undefined]) {
      const scrubbed = scrubSentryEvent({ type, transaction, request });

      expect(scrubbed.transaction).toBe(expected);
      expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
    }
  });

  it("leaves a transaction name that is not a string, and adds none", () => {
    expect(scrubSentryEvent({ transaction: 5 }).transaction).toBe(5);
    expect("transaction" in scrubSentryEvent({ message: "plain" })).toBe(false);
  });

  it("survives values of the wrong type, and deep nesting", () => {
    const url = `/a?k=${MARK}`;
    let deep: unknown = url;
    for (let depth = 0; depth < 500; depth += 1) deep = depth % 2 ? [deep] : { deep };
    const event = {
      message: 5,
      transaction: null,
      exception: { values: [null, url, { value: 5 }, { value: url }] },
      breadcrumbs: [null, 5, url, [url], { message: 5, data: url }, { data: { url: null } }],
      spans: [null, { data: [url] }],
      contexts: { trace: { data: { url: [url], "http.query": { nested: url } } } },
      extra: { deep, list: [url] },
    };

    const scrubbed = scrubSentryEvent(event);

    expect(JSON.stringify(scrubbed)).not.toContain(MARK);
    expect(scrubbed.exception.values).toEqual([null, "/a", { value: 5 }, { value: "/a" }]);
    expect(scrubbed.breadcrumbs).toEqual([
      null,
      5,
      "/a",
      ["/a"],
      { message: 5, data: "/a" },
      { data: { url: null } },
    ]);
    expect(scrubbed.contexts.trace.data).toEqual({ url: ["/a"] });
    expect(JSON.stringify(scrubbed.extra.deep)).toContain('"/a"');
    for (const wrong of [{ exception: url }, { exception: { values: url } }]) {
      expect(JSON.stringify(scrubSentryEvent(wrong))).toBe(
        JSON.stringify(wrong).replace(/\?[^"]*/, ""),
      );
    }
  });

  it("terminates on a cyclic event, leaving out each reference back to an ancestor", () => {
    type Node = { url: string; self?: unknown; list?: unknown[]; event?: unknown };
    const node: Node = { url: `/a?k=${MARK}` };
    node.self = node;
    node.list = [node, "kept"];
    const event = { contexts: { node }, extra: { node } };
    node.event = event;

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed).toEqual({
      contexts: { node: { url: "/a", list: ["kept"] } },
      extra: { node: { url: "/a", list: ["kept"] } },
    });
  });

  it("keeps an object that is merely reachable twice in both places", () => {
    const shared = { url: `/a?k=${MARK}`, plain: { n: 1 } };

    const scrubbed = scrubSentryEvent({ contexts: { one: shared, two: [shared] } });

    expect(scrubbed.contexts).toEqual({
      one: { url: "/a", plain: { n: 1 } },
      two: [{ url: "/a", plain: { n: 1 } }],
    });
    expect(scrubbed.contexts.one.plain).toBe(shared.plain);
  });

  it("walks a plain object of any prototype root and passes a class instance by reference", () => {
    class Held {
      url = `/a?k=${MARK}`;
    }
    const held = new Held();
    const bare = Object.assign(Object.create(null) as object, { url: `/a?k=${MARK}` });

    const scrubbed = scrubSentryEvent({ contexts: { held, bare } });

    expect(scrubbed.contexts.held).toBe(held);
    expect(scrubbed.contexts.bare).toEqual({ url: "/a" });
  });
});

/** A mark no shape rule reads: plain words with spaces between them. */
const ARG_MARK = "probe arg mark";

/** A statement the URL rule and the text patterns leave alone. */
const STATEMENT = 'select "id" from "kept_table" where "code" = $1';

/** The text the ORM gives a failed statement. */
const failedQuery = (args: string, statement = STATEMENT) =>
  `Failed query: ${statement}\nparams: ${args}`;

/** That text with its arguments replaced. */
const CUT_QUERY = failedQuery("[REDACTED]");

describe("scrubSentryEvent outgoing call records", () => {
  const MARK = "probe-mark";
  const OWN = "https://app.test";
  const PEER = "https://peer.test:8443";
  // The event's request URL, with everything a URL can carry around its host.
  const request = { method: "GET", url: `https://u:${MARK}@app.test/in/path?k=${MARK}` };
  const PATH = `/services/${MARK}`;
  const TAIL = `${PATH}?k=${MARK}`;

  /** Node's breadcrumb of a call to `url`. */
  const crumb = (url: string) => ({
    category: "http",
    type: "http",
    data: { url, "http.method": "POST", status_code: 200 },
  });
  /** The span of a call through fetch, in both SDKs' shape; `path` is the key that holds the path alone. */
  const fetchSpan = (url: string, path?: string) => ({
    op: "http.client",
    description: `POST ${url}`,
    data: {
      url,
      "url.full": url,
      ...(path === undefined ? {} : { "url.path": path }),
      "http.request.method": "POST",
      "server.address": "peer.test",
    },
  });
  /**
   * Node's span of a call through node:http(s): every key the SDK writes a URL
   * or a host into, and one more holding a / word under a name not listed.
   */
  const nodeSpan = {
    op: "http.client",
    description: `PUT ${PEER}${TAIL}`,
    data: {
      url: `${PEER}${TAIL}`,
      "url.full": `${PEER}${TAIL}`,
      "url.path": PATH,
      "http.url": `${PEER}${TAIL}`,
      "http.target": TAIL,
      "http.route": PATH,
      "server.address": "peer.test",
      "url.domain": "peer.test",
      "http.host": "peer.test:8443",
      "http.method": "PUT",
      "http.response.status_code": 200,
    },
  };
  const reducedNodeSpan = {
    op: "http.client",
    description: `PUT ${PEER}`,
    data: {
      url: PEER,
      "url.full": PEER,
      "http.url": PEER,
      "http.route": "/",
      "server.address": "peer.test",
      "url.domain": "peer.test",
      "http.host": "peer.test:8443",
      "http.method": "PUT",
      "http.response.status_code": 200,
    },
  };

  it.each([
    [
      "Node's breadcrumb of a call to another host",
      { breadcrumbs: [crumb(`${PEER}${TAIL}`)] },
      { breadcrumbs: [crumb(PEER)] },
    ],
    [
      "Node's span of a call through node:http to another host",
      { spans: [nodeSpan] },
      { spans: [reducedNodeSpan] },
    ],
    [
      "the span of a call through fetch to another host",
      { spans: [fetchSpan(`${PEER}${TAIL}`, PATH)] },
      { spans: [fetchSpan(PEER)] },
    ],
    [
      "a span of a call with no data",
      { spans: [{ op: "http.client", description: `GET ${PEER}${TAIL}` }] },
      { spans: [{ op: "http.client", description: `GET ${PEER}` }] },
    ],
    [
      "the browser's breadcrumbs of a fetch and an XHR to another origin",
      {
        breadcrumbs: [
          { category: "fetch", data: { method: "GET", url: `${PEER}/a/${MARK}` } },
          { category: "xhr", data: { method: "GET", url: `${PEER}/b/${MARK}` } },
        ],
      },
      {
        breadcrumbs: [
          { category: "fetch", data: { method: "GET", url: PEER } },
          { category: "xhr", data: { method: "GET", url: PEER } },
        ],
      },
    ],
    [
      "a call to the own host on another port",
      { breadcrumbs: [{ category: "fetch", data: { url: `${OWN}:8443/api/${MARK}` } }] },
      { breadcrumbs: [{ category: "fetch", data: { url: `${OWN}:8443` } }] },
    ],
    [
      "a record written with a relative URL only — the rules so far",
      {
        breadcrumbs: [{ category: "fetch", data: { url: `/org/invite/${MARK}.data?k=${MARK}` } }],
        spans: [fetchSpan(`/api/x?k=${MARK}`, "/api/x")],
      },
      {
        breadcrumbs: [{ category: "fetch", data: { url: "/org/invite/:token" } }],
        spans: [fetchSpan("/api/x", "/api/x")],
      },
    ],
    [
      "a call to the own host — the rules so far",
      {
        breadcrumbs: [{ category: "fetch", data: { url: `${OWN}/org/invite/${MARK}?k=${MARK}` } }],
        spans: [fetchSpan(`${OWN}${TAIL}`, PATH)],
      },
      {
        breadcrumbs: [{ category: "fetch", data: { url: `${OWN}/org/invite/:token` } }],
        spans: [fetchSpan(`${OWN}${PATH}`, PATH)],
      },
    ],
    [
      "records that are not of a call — the rules so far",
      {
        breadcrumbs: [
          { category: "navigation", data: { from: `${PEER}/from/${MARK}?k=1`, to: `/to/${MARK}` } },
        ],
        spans: [
          { op: "db", description: `SELECT ${PEER}${TAIL}`, data: { url: `${PEER}${PATH}` } },
        ],
      },
      {
        breadcrumbs: [
          { category: "navigation", data: { from: `${PEER}/from/${MARK}`, to: `/to/${MARK}` } },
        ],
        spans: [
          { op: "db", description: `SELECT ${PEER}${PATH}`, data: { url: `${PEER}${PATH}` } },
        ],
      },
    ],
  ])("reduces %s", (_name, parts, expected) => {
    const event = { request, ...parts };
    const snapshot = structuredClone(event);

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed).toEqual({ request: { method: "GET", url: `${OWN}/in/path` }, ...expected });
    expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
    expect(event).toEqual(snapshot);
  });

  it("reduces the trace context and the name of a transaction rooted in a call made outside any request", () => {
    const event = {
      transaction: `POST ${PEER}${TAIL}`,
      contexts: { trace: { op: "http.client", data: { url: `${PEER}${TAIL}`, "url.path": PATH } } },
    };
    const own = {
      transaction: "POST /probe/path",
      request,
      contexts: { trace: { op: "http.server", data: { "http.target": `/probe/path?k=${MARK}` } } },
    };

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed).toEqual({
      transaction: `POST ${PEER}`,
      contexts: { trace: { op: "http.client", data: { url: PEER } } },
    });
    expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
    expect(scrubSentryEvent(own)).toEqual({
      transaction: "POST /probe/path",
      request: { method: "GET", url: `${OWN}/in/path` },
      contexts: { trace: { op: "http.server", data: { "http.target": "/probe/path" } } },
    });
  });

  it("reduces a call to the request's host too with dropRequest, and on an event with no request", () => {
    const parts = {
      breadcrumbs: [crumb(`${OWN}${TAIL}`)],
      spans: [fetchSpan(`${OWN}${TAIL}`, PATH)],
    };
    const reduced = { breadcrumbs: [crumb(OWN)], spans: [fetchSpan(OWN)] };

    expect(scrubSentryEvent({ request, ...parts }, { dropRequest: true })).toEqual(reduced);
    expect(scrubSentryEvent(parts)).toEqual(reduced);
    expect(scrubSentryEvent({ request: { url: 5 }, ...parts })).toEqual({
      request: { url: 5 },
      ...reduced,
    });
  });

  it("returns a record it changes nothing in by reference", () => {
    const parts = { breadcrumbs: [crumb(PEER)], spans: [fetchSpan(PEER)] };

    const scrubbed = scrubSentryEvent({ request, ...parts });

    expect(scrubbed.breadcrumbs[0]).toBe(parts.breadcrumbs[0]);
    expect(scrubbed.spans[0]).toBe(parts.spans[0]);
  });

  it("pins the outgoing categories and the path-only keys by identity", () => {
    expect(
      Object.isFrozen(OUTGOING_BREADCRUMB_CATEGORIES) && Object.isFrozen(OUTGOING_PATH_KEYS),
    ).toBe(true);
    expect(OUTGOING_BREADCRUMB_CATEGORIES).toEqual(["http", "fetch", "xhr"]);
    expect(OUTGOING_PATH_KEYS).toEqual(["url.path", "http.target"]);
  });

  it("leaves no path of a call to any other host, keeps the host, and is idempotent", () => {
    const word = fc.stringMatching(/^[a-z0-9]{1,8}$/);
    const origin = fc
      .tuple(fc.constantFrom("http", "https"), word, fc.integer({ min: 1, max: 65535 }))
      .map(([scheme, host, port]) => `${scheme}://${host}.test:${port}`);
    const path = fc
      .array(word, { minLength: 1, maxLength: 3 })
      .map((segments) => `/${MARK}/${segments.join("/")}`);
    const query = fc.option(
      word.map((value) => `?k=${value}`),
      { nil: "" },
    );
    const shape = fc.constantFrom("crumb", "node", "fetch");

    fc.assert(
      fc.property(origin, path, query, shape, (origin, path, query, shape) => {
        const url = `${origin}${path}${query}`;
        const record =
          shape === "crumb"
            ? crumb(url)
            : shape === "fetch"
              ? fetchSpan(url, path)
              : {
                  ...nodeSpan,
                  description: `PUT ${url}`,
                  data: {
                    ...nodeSpan.data,
                    url,
                    "url.full": url,
                    "url.path": path,
                    "http.url": url,
                    "http.target": `${path}${query}`,
                  },
                };
        const event = {
          request: { url: `${OWN}/in/path` },
          breadcrumbs: shape === "crumb" ? [record] : [],
          spans: shape === "crumb" ? [] : [record],
        };

        const once = scrubSentryEvent(event);

        const text = JSON.stringify(shape === "crumb" ? once.breadcrumbs[0] : once.spans[0]);
        expect(text).not.toContain(path);
        expect(text).not.toContain(MARK);
        expect(text).not.toContain("?");
        expect(text).toContain(`"${origin}"`);
        expect(scrubSentryEvent(once)).toEqual(once);
      }),
    );
  });

  it("reduces a span of a call sent on its own, and leaves one of another op", () => {
    const call = (op: string) => ({
      description: `GET ${OWN}${TAIL}`,
      data: {
        "sentry.op": op,
        url: `${OWN}${TAIL}`,
        "url.path": PATH,
        "server.address": "app.test",
      },
    });

    expect(scrubSentrySpan(call("http.client"))).toEqual({
      description: `GET ${OWN}`,
      data: { "sentry.op": "http.client", url: OWN, "server.address": "app.test" },
    });
    expect(scrubSentrySpan(call("ui.interaction.click"))).toEqual({
      description: `GET ${OWN}${PATH}`,
      data: {
        "sentry.op": "ui.interaction.click",
        url: `${OWN}${PATH}`,
        "url.path": PATH,
        "server.address": "app.test",
      },
    });
  });
});

describe("cutFailedQueryParams", () => {
  it.each([
    ["an exception value", failedQuery(`${ARG_MARK},42`), CUT_QUERY],
    ["a single character of arguments", failedQuery("x"), CUT_QUERY],
    [
      "a stack behind the arguments",
      `Error: ${failedQuery(ARG_MARK)}\n    at run (/srv/app.js:1:1)`,
      `Error: ${CUT_QUERY}`,
    ],
    [
      "an error as Node prints it, properties and cause behind the stack",
      `DrizzleQueryError: ${failedQuery(ARG_MARK)}\n    at run (/srv/app.js:1:1) {\n` +
        `  query: '${STATEMENT}',\n  params: [ '${ARG_MARK}' ],\n` +
        `  cause: error: invalid input syntax for type uuid: "${ARG_MARK}"\n` +
        `      at parse (/srv/pg.js:1:1) {\n    detail: 'Key (code)=(${ARG_MARK}) already exists.'\n  }\n}`,
      `DrizzleQueryError: ${CUT_QUERY}`,
    ],
    [
      "a job runner's log line",
      `Failed task 7 (probe_task, 12.00ms, attempt 1 of 25) with error '${failedQuery(ARG_MARK)}':\n  Error: ${failedQuery(ARG_MARK)}`,
      `Failed task 7 (probe_task, 12.00ms, attempt 1 of 25) with error '${CUT_QUERY}`,
    ],
    [
      "a serialized line feed in front of the label",
      `{"message":"Failed query: ${STATEMENT}\\nparams: ${ARG_MARK}"}`,
      `{"message":"Failed query: ${STATEMENT}\\nparams: [REDACTED]`,
    ],
    ["the label inside an argument", failedQuery(`a\nparams: ${ARG_MARK}`), CUT_QUERY],
    [
      "a second failed statement behind the first",
      `${failedQuery(ARG_MARK)}\n${failedQuery(ARG_MARK)}`,
      CUT_QUERY,
    ],
    [
      "the lead with no list, then a whole text",
      `Failed query: see below. ${failedQuery(ARG_MARK)}`,
      `Failed query: see below. ${CUT_QUERY}`,
    ],
    [
      "a statement that holds the label itself, which loses its tail",
      failedQuery(ARG_MARK, "select 1 -- params: lost"),
      "Failed query: select 1 -- params: [REDACTED]",
    ],
    [
      "a nested error as Node prints it, every line indented",
      `probe save failed {\n  error: Error: Failed query: ${STATEMENT}\n  params: ${ARG_MARK}\n      at run (/srv/app.js:1:1)\n}`,
      `probe save failed {\n  error: Error: Failed query: ${STATEMENT}\n  params: [REDACTED]`,
    ],
    [
      "a long string as Node prints it, in pieces",
      `{\n  message: 'Failed query: ${STATEMENT}\\n' +\n    'params: ${ARG_MARK}'\n}`,
      `{\n  message: 'Failed query: ${STATEMENT}\\n' +\n    'params: [REDACTED]`,
    ],
    [
      "a text joined into one line",
      `Failed query: ${STATEMENT} params: ${ARG_MARK}`,
      `Failed query: ${STATEMENT} params: [REDACTED]`,
    ],
    ["arguments that end in the marker", failedQuery(`${ARG_MARK}[REDACTED]`), CUT_QUERY],
    ["arguments that are the marker twice", failedQuery("[REDACTED][REDACTED]"), CUT_QUERY],
    [
      "a label in front of the lead",
      `\nparams: kept ${failedQuery(ARG_MARK)}`,
      `\nparams: kept ${CUT_QUERY}`,
    ],
  ])("drops the arguments and keeps the statement: %s", (_name, input, expected) => {
    expect(cutFailedQueryParams(input)).toBe(expected);
    expect(cutFailedQueryParams(expected)).toBe(expected);
  });

  it.each([
    ["a statement with no arguments", failedQuery("")],
    ["arguments already replaced", CUT_QUERY],
    ["the lead alone", "Failed query: select 1"],
    ["the label alone", "\nparams: a,b"],
    ["the label in front of the lead only", "\nparams: a,b Failed query: select 1"],
    ["the lead with its label and nothing behind either", "Failed query: params: "],
    ["the lead in another case", "failed query: select 1\nparams: a,b"],
    ["the label without its space", "Failed query: select 1\nparams:a,b"],
    ["SQL placeholders", "select * from t where a = ? and b = $1"],
    ["an empty string", ""],
  ])("leaves %s unchanged", (_name, input) => {
    expect(cutFailedQueryParams(input)).toBe(input);
  });

  it("is idempotent, and keeps everything in front of what it replaces", () => {
    const piece = fc.oneof(
      fc.string(),
      fc.constantFrom(
        "Failed query: ",
        "\nparams: ",
        "\\nparams: ",
        "params: ",
        "\n",
        "[REDACTED]",
      ),
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 8 }), (pieces) => {
        const text = pieces.join("");

        const once = cutFailedQueryParams(text);

        expect(cutFailedQueryParams(once)).toBe(once);
        if (once !== text) {
          expect(once.endsWith("params: [REDACTED]")).toBe(true);
          expect(text.startsWith(once.slice(0, -"[REDACTED]".length))).toBe(true);
        }
      }),
      { numRuns: 1000 },
    );
  });

  const LENGTH = 400_000;

  it.each([
    ["the lead repeated", fill("Failed query: ", LENGTH), undefined],
    [
      "the label repeated behind the lead",
      `Failed query: ${fill("xparams: ", LENGTH - 14)}`,
      "Failed query: xparams: [REDACTED]",
    ],
    [
      "a long statement",
      failedQuery("v", fill("abcxyz", LENGTH - 24)),
      failedQuery("[REDACTED]", fill("abcxyz", LENGTH - 24)),
    ],
    ["long arguments", failedQuery(fill("abc123", LENGTH - CUT_QUERY.length + 10)), CUT_QUERY],
    ["no lead, the label repeated", fill("\nparams: v", LENGTH), undefined],
  ])(
    "takes time proportional to the length of the text: %s",
    (_name, unbroken, expected = unbroken) => {
      expect(unbroken).toHaveLength(LENGTH);
      expect(cutFailedQueryParams(unbroken)).toBe(expected);
      expectProportionalTime(cutFailedQueryParams, unbroken);
    },
    60_000,
  );
});

describe("scrubSentryEvent failed-query text", () => {
  const countStatements = (value: unknown) =>
    JSON.stringify(value).split(JSON.stringify(STATEMENT).slice(1, -1)).length - 1;

  it("drops the arguments of a failed statement wherever its text sits, keeping the statement", () => {
    // Arguments hold anything: line feeds, quotes, commas, the label and the
    // lead themselves.
    const part = fc.oneof(
      fc.string(),
      fc.constantFrom("\n", "\nparams: ", "params: ", "Failed query: ", '"', "'", ",", " "),
    );
    const side = fc.array(part, { maxLength: 6 }).map((parts) => parts.join(""));
    const args = fc.tuple(side, side).map(([a, b]) => `${a}${ARG_MARK}${b}`);
    const planted = fc.oneof(
      args.map((list) => failedQuery(list)),
      args.map((list) => `Error: ${failedQuery(list)}\n    at run (/srv/app.js:1:1)`),
      args.map((list) => JSON.stringify({ message: failedQuery(list) })),
    );
    const { tree } = fc.letrec((tie) => ({
      tree: fc.oneof(
        { depthSize: "small" },
        planted,
        fc.string(),
        fc.integer(),
        fc.constant(null),
        fc.array(tie("tree"), { maxLength: 4 }),
        fc.dictionary(fc.string(), tie("tree"), { maxKeys: 4 }),
      ),
    }));

    fc.assert(
      fc.property(tree, planted, (nested, direct) => {
        const event = {
          message: direct,
          tags: { direct, nested },
          extra: { direct, nested },
          contexts: { probe: { nested } },
          breadcrumbs: [{ message: direct, data: { nested } }],
          spans: [{ description: direct, data: { nested } }],
          exception: {
            values: [{ value: direct, stacktrace: { frames: [{ filename: direct }] } }],
          },
        };
        const snapshot = structuredClone(event);

        const once = scrubSentryEvent(event);

        expect(JSON.stringify(once)).not.toContain(ARG_MARK);
        expect(countStatements(once)).toBe(countStatements(event));
        expect(scrubSentryEvent(once)).toEqual(once);
        expect(event).toEqual(snapshot);
      }),
    );
  });

  it.each([
    [
      "a serialized label the URL rule would take for part of a query",
      "Failed query: select /a?x\\nparams: probe arg mark",
      "Failed query: select /a [REDACTED]",
    ],
    [
      "a lead the URL rule completes",
      "/Failed?x query: select 1\nparams: probe arg mark",
      "/Failed query: select 1\nparams: [REDACTED]",
    ],
  ])("reads the text on both sides of the URL rule: %s", (_name, input, expected) => {
    const event = { tags: { text: input }, spans: [{ description: input }] };

    const once = scrubSentryEvent(event);

    expect(once).toEqual({ tags: { text: expected }, spans: [{ description: expected }] });
    expect(scrubSentryEvent(once)).toEqual(once);
    expect(scrubSentrySpan({ description: input })).toEqual({ description: expected });
  });

  it("drops arguments a redaction and the URL rule expose between them", () => {
    // The phone pattern swallows the space that ended the / word; the URL
    // rule then cuts the query that kept the lead apart.
    const event = { message: `/p+81 90-1234-5678Failed?x query: select 1\nparams: ${ARG_MARK}` };

    const once = scrubSentryEvent(event);

    expect(once.message).toBe("/p[REDACTED]Failed query: select 1\nparams: [REDACTED]");
    expect(scrubSentryEvent(once)).toEqual(once);
  });

  it("applies the cut, and not the text patterns, to tags, contexts, frames and spans", () => {
    const address = "a@b.jp";
    const text = failedQuery(ARG_MARK);
    const event = {
      tags: { address, text },
      contexts: { probe: { address, text } },
      spans: [{ description: address }, { description: text }],
      exception: { values: [{ stacktrace: { frames: [{ filename: address, module: text }] } }] },
    };

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed).toEqual({
      tags: { address, text: CUT_QUERY },
      contexts: { probe: { address, text: CUT_QUERY } },
      spans: [{ description: address }, { description: CUT_QUERY }],
      exception: {
        values: [{ stacktrace: { frames: [{ filename: address, module: CUT_QUERY }] } }],
      },
    });
    expect(scrubbed.spans[0]).toBe(event.spans[0]);
  });

  it("applies the cut to a span sent on its own", () => {
    const span = { description: failedQuery(ARG_MARK), data: { note: [failedQuery(ARG_MARK)] } };

    const scrubbed = scrubSentrySpan(span);

    expect(scrubbed).toEqual({ description: CUT_QUERY, data: { note: [CUT_QUERY] } });
    expect(scrubSentrySpan(scrubbed)).toEqual(scrubbed);
  });

  /** A long statement of the shapes the query builder writes. */
  const longStatement = (columns: number) => {
    const names = Array.from({ length: columns }, (_unused, index) => `"kept_table"."c${index}"`);
    const conditions = [
      ...names.map((name, index) => `${name} = $${index + 1}`),
      `"kept_table"."doc" @@@ $${columns + 1}`,
      `"kept_table"."data"->>'k' ilike $${columns + 2}`,
      `("kept_table"."n" / 2) >= coalesce($${columns + 3}, 0)`,
      `"kept_table"."path" || '/' || "kept_table"."name" <> ''`,
      `"kept_table"."at" >= now() - interval '1 day'`,
    ];
    return `select ${names.join(", ")} from "kept_table" where ${conditions.join(" and ")} order by 1 desc limit $${columns + 4}`;
  };

  it.each([
    ["a statement of a few columns", longStatement(8)],
    ["a statement of 4,000 columns", longStatement(4000)],
  ])("keeps %s whole in every place the text patterns reach", (_name, statement) => {
    const text = failedQuery(`${ARG_MARK},${ARG_MARK}`, statement);
    const logged = `DrizzleQueryError: ${text}\n    at run (/srv/app.js:1:1) {\n  params: [ '${ARG_MARK}' ]\n}`;
    const cut = failedQuery("[REDACTED]", statement);

    const scrubbed = scrubSentryEvent({
      message: text,
      exception: { values: [{ value: text }] },
      breadcrumbs: [{ message: logged, data: { arguments: [{ message: text, stack: logged }] } }],
      extra: { nested: { text } },
    });

    expect(scrubbed).toEqual({
      message: cut,
      exception: { values: [{ value: cut }] },
      breadcrumbs: [
        {
          message: `DrizzleQueryError: ${cut}`,
          data: { arguments: [{ message: cut, stack: `DrizzleQueryError: ${cut}` }] },
        },
      ],
      extra: { nested: { text: cut } },
    });
  });

  it("keeps a statement built of any of the builder's pieces within the rounds it has", () => {
    const piece = fc.constantFrom(
      ...['"t"."c"', "$1", "$23", "=", "<>", "@@@", "->>", "'k'", "/", "||", "(", ")", ","],
      ...["select", "from", "where", "and", "limit", "::uuid", "now()", "1", "50", "\n"],
    );

    fc.assert(
      fc.property(fc.array(piece, { minLength: 1, maxLength: 400 }), (pieces) => {
        const statement = pieces.join(" ");

        const { message } = scrubSentryEvent({ message: failedQuery(ARG_MARK, statement) });

        expect(message).toBe(failedQuery("[REDACTED]", statement));
      }),
    );
  });
});

describe("scrubSentryEvent exceptions chained to a failed statement", () => {
  /** The first value of a chain whose second is the text of a failed statement. */
  const chained = (cause: unknown) =>
    scrubSentryEvent({
      exception: {
        values: [
          { type: "error", value: cause },
          { type: "Error", value: failedQuery(ARG_MARK) },
        ],
      },
    }).exception.values;

  it("pins the kind words by identity", () => {
    expect(Object.isFrozen(NAMED_QUOTE_KINDS)).toBe(true);
    expect(NAMED_QUOTE_KINDS).toEqual([
      "column",
      "constraint",
      "function",
      "index",
      "relation",
      "schema",
      "sequence",
      "table",
      "type",
    ]);
  });

  it.each([
    [
      "a value the server quotes back",
      `invalid input syntax for type uuid: "${ARG_MARK}"`,
      "invalid input syntax for type uuid: [REDACTED]",
    ],
    [
      "a value in single quotes",
      `unrecognized configuration parameter '${ARG_MARK}'`,
      "unrecognized configuration parameter [REDACTED]",
    ],
    ["a value in backquotes", `near \`${ARG_MARK}\``, "near [REDACTED]"],
    ["a value in angle quotes", `near « ${ARG_MARK} »`, "near [REDACTED]"],
    ["a value in reversed angle quotes", `near »${ARG_MARK}«`, "near [REDACTED]"],
    ["a value in single angle quotes", `near ‹${ARG_MARK}›`, "near [REDACTED]"],
    ["a value in curly quotes", `near “${ARG_MARK}”`, "near [REDACTED]"],
    ["a value in low-high quotes", `near „${ARG_MARK}‟`, "near [REDACTED]"],
    ["a value in single curly quotes", `near ‘${ARG_MARK}’`, "near [REDACTED]"],
    ["a value in single low-high quotes", `near ‚${ARG_MARK}‛`, "near [REDACTED]"],
    ["a value in corner brackets", `near 「${ARG_MARK}」`, "near [REDACTED]"],
    ["a value in white corner brackets", `near 『${ARG_MARK}』`, "near [REDACTED]"],
    [
      "a closing quote with none before it",
      `near ${ARG_MARK}” and after`,
      `near ${ARG_MARK}[REDACTED]`,
    ],
    ["a name in curly quotes", "column “code” is new", "column [REDACTED]"],
    [
      "a name behind a quoted value",
      `invalid value "${ARG_MARK}" for column "code"`,
      "invalid value [REDACTED]",
    ],
    [
      "a value behind a name",
      `column "code" got "${ARG_MARK}" in table "kept_table"`,
      'column "code" got [REDACTED]',
    ],
    [
      "a value that imitates a name",
      `invalid value: "x" constraint "${ARG_MARK}"`,
      "invalid value: [REDACTED]",
    ],
    ["a quoted run of words behind a kind word", `column "${ARG_MARK}"`, "column [REDACTED]"],
    ["a quote that opens with a digit", 'column "9lives" is new', "column [REDACTED]"],
    ["an empty quote", 'column "" is new', "column [REDACTED]"],
    ["a quote that never closes", 'column "code is new', "column [REDACTED]"],
    ["a kind word inside a longer word", 'subtype "code" is new', "subtype [REDACTED]"],
    ["a kind word behind a digit", '1type "code" is new', "1type [REDACTED]"],
    ["a kind word behind an underscore", '_type "code" is new', "_type [REDACTED]"],
    ["two spaces behind the kind word", 'column  "code" is new', "column  [REDACTED]"],
    ["no space behind the kind word", 'column"code" is new', "column[REDACTED]"],
    ["a kind word in capitals", 'COLUMN "code" is new', "COLUMN [REDACTED]"],
    ["a name in single quotes", "column 'code' is new", "column [REDACTED]"],
    ["a quote at the very start", `"${ARG_MARK}" is not valid`, "[REDACTED]"],
  ])("keeps a chained text up to its first unnamed quote: %s", (_name, cause, expected) => {
    const values = chained(cause);

    expect(values).toEqual([
      { type: "error", value: expected },
      { type: "Error", value: CUT_QUERY },
    ]);
    expect(scrubSentryEvent({ exception: { values } }).exception.values).toEqual(values);
  });

  it.each([
    ["a unique constraint", 'duplicate key value violates unique constraint "kept_table_code_key"'],
    [
      "a column and its relation",
      'null value in column "label" of relation "kept_table" violates not-null constraint',
    ],
    [
      "a table and a foreign key constraint",
      'insert or update on table "kept_rows" violates foreign key constraint "kept_rows_row_fk"',
    ],
    [
      "a relation and a check constraint",
      'new row for relation "kept_table" violates check constraint "kept_table_n_positive"',
    ],
    ["a name at the very start", 'relation "kept_table" does not exist'],
    ["a name with a dot, a dollar sign and digits", 'column "kept_table.c$1_x" does not exist'],
    ["a name of one character", 'column "c" does not exist'],
    ["a name that opens with an underscore", 'type "_int4" does not exist'],
    ["a kind word behind punctuation", '(type "mood") is new'],
    ["no quote at all", "value too long for type character varying(64)"],
    ["no quote, and no kind word", "canceling statement due to statement timeout"],
  ])("keeps a chained text that quotes only names: %s", (_name, cause) => {
    expect(chained(cause)).toEqual([
      { type: "error", value: cause },
      { type: "Error", value: CUT_QUERY },
    ]);
  });

  /** Every quote character the rule reads, written out here so that each one is pinned. */
  const QUOTES = [..."\"'`«»‹›“”„‟‘’‚‛「」『』"];

  it("ends a chained text at each quote character it reads", () => {
    for (const quote of QUOTES) {
      expect(chained(`near ${quote}${ARG_MARK}`)[0]?.value).toBe("near [REDACTED]");
    }
  });

  it.each([
    [
      "a typographic quote inside a URL's query",
      `request to https://h.test/p?q=“${ARG_MARK}” failed`,
      "request to https://h.test/p",
    ],
    ["a quote inside a / word's query", `failed at /p?q=»${ARG_MARK}« here`, "failed at /p"],
    [
      "a message that starts with the lead but has no label",
      `Failed query: timed out on "${ARG_MARK}"`,
      "Failed query: timed out on [REDACTED]",
    ],
    [
      "a server echoing back a value that holds the lead and the label",
      `invalid input syntax for type uuid: "Failed query: ${ARG_MARK} params: x"`,
      "invalid input syntax for type uuid: [REDACTED]",
    ],
    [
      "a quote inside a URL's query in front of the lead",
      `request to https://h.test/p?q=“ Failed query: ${ARG_MARK} params: y`,
      "request to https://h.test/p",
    ],
  ])("cuts a chained text before the other rules read it: %s", (_name, cause, expected) => {
    const values = chained(cause);

    expect(values[0]?.value).toBe(expected);
    expect(scrubSentryEvent({ exception: { values } }).exception.values).toEqual(values);
  });

  it.each([
    [
      "a statement's text behind a quote, which loses its statement",
      [`bad "${ARG_MARK}"`, `job "sync" failed: ${failedQuery(ARG_MARK)}`],
      ["bad [REDACTED]", "job [REDACTED]"],
    ],
    [
      "a statement's text as a JSON body",
      [`bad "${ARG_MARK}"`, JSON.stringify({ message: failedQuery(ARG_MARK) })],
      ["bad [REDACTED]", "{[REDACTED]"],
    ],
    [
      "a statement the rules reduce past recognition, and a name they rewrite",
      ['column "mw_sk_k" is new', "Failed query: select /a?x\\nparams: v"],
      ["column [REDACTED]", "Failed query: select /a [REDACTED]"],
    ],
    [
      "a statement only the string rules complete",
      [`see /p?q=“${ARG_MARK}” here`, "/p+81 90-1234-5678Failed?x query: select 1\nparams: v"],
      ["see /p", "/p[REDACTED]Failed query: select 1\nparams: [REDACTED]"],
    ],
  ])(
    "reads a chain off every entry that holds a statement's text: %s",
    (_name, texts, expected) => {
      const event = { exception: { values: texts.map((value) => ({ value })) } };

      const once = scrubSentryEvent(event);

      expect(once.exception.values.map(({ value }) => value)).toEqual(expected);
      expect(scrubSentryEvent(once)).toEqual(once);
    },
  );

  it("reads a reference back to a chained entry as a cycle", () => {
    const quoting: { value: string; self?: unknown; up?: unknown } = { value: `bad "${ARG_MARK}"` };
    const exception = { values: [quoting, { value: failedQuery(ARG_MARK) }] };
    quoting.self = quoting;
    quoting.up = exception;

    const scrubbed = scrubSentryEvent({ exception });

    expect(JSON.stringify(scrubbed)).not.toContain(ARG_MARK);
    expect(scrubbed.exception.values[0]).toEqual({ value: "bad [REDACTED]" });
  });

  it("never keeps what follows the first unnamed quote", () => {
    const lead = fc.constantFrom(
      "invalid input syntax for type uuid: ",
      'null value in column "label" of ',
      'relation "kept_table" and ',
      "request to https://u:p@h.test/p?q=",
      "failed at /p#",
      "x=",
      "",
    );
    const quote = fc.constantFrom(...QUOTES);

    fc.assert(
      fc.property(lead, quote, fc.string(), fc.string(), (kept, opening, before, after) => {
        const values = chained(`${kept}${opening}${before}${ARG_MARK}${after}`);

        expect(JSON.stringify(values)).not.toContain(ARG_MARK);
        expect(String(values[0]?.value).startsWith(stripUrls(kept).trimEnd())).toBe(true);
        expect(scrubSentryEvent({ exception: { values } }).exception.values).toEqual(values);
      }),
    );
  });

  it("leaves a chained text the other rules have nothing more to do with", () => {
    const piece = fc.constantFrom(
      ...['"', "'", "`", "“", 'column "code"', 'type "mw_sk_k"', "column ", " ", "\n", "x"],
      ...["a@b.co", "+81 90-1234-5678", "03-1234-5678", "mw_sk_k", "+12", "1+81?x 90-1234-5678"],
      ...["/p", "?k=v", "#f", "https://u@h.test/p", "//u@h", "Failed query: ", "params: "],
    );

    fc.assert(
      fc.property(fc.array(piece, { maxLength: 10 }), (pieces) => {
        const values = chained(pieces.join(""));

        expect(scrubSentryEvent({ exception: { values } }).exception.values).toEqual(values);
      }),
      { numRuns: 2000 },
    );
  });

  it("applies the text patterns and the URL rule to a chained text as well", () => {
    expect(chained('column "code" of a@b.jp at /a?k=v then "x"')[0]?.value).toBe(
      'column "code" of [REDACTED] at /a then [REDACTED]',
    );
    // A name the patterns rewrite is a name no longer.
    expect(chained('column "mw_sk_abc" is new')[0]?.value).toBe("column [REDACTED]");
  });

  it("leaves quotes alone on an event with no failed statement in its chain", () => {
    const values = [
      { type: "TypeError", value: `he said "${ARG_MARK}"` },
      { type: "Error", value: "Failed query: only the lead" },
      { type: "Error", value: "\nparams: only the label" },
    ];

    expect(scrubSentryEvent({ exception: { values } }).exception.values).toEqual(values);
  });

  it("keeps the quotes of the failed statement itself, in any position of the chain", () => {
    const values = [
      { value: failedQuery(ARG_MARK) },
      { value: `bad "${ARG_MARK}"` },
      { value: failedQuery(ARG_MARK, 'insert into "kept_table" values ($1)') },
    ];

    expect(scrubSentryEvent({ exception: { values } }).exception.values).toEqual([
      { value: CUT_QUERY },
      { value: "bad [REDACTED]" },
      { value: failedQuery("[REDACTED]", 'insert into "kept_table" values ($1)') },
    ]);
  });

  it("survives entries of the wrong type in a chain", () => {
    const quoted = `bad "${ARG_MARK}"`;
    const values = [null, 5, quoted, { value: 5 }, { type: "x" }, { value: [quoted] }];

    expect(chained(quoted)[0]?.value).toBe("bad [REDACTED]");
    expect(
      scrubSentryEvent({ exception: { values: [...values, { value: failedQuery(ARG_MARK) }] } })
        .exception.values,
    ).toEqual([
      null,
      5,
      quoted,
      { value: 5 },
      { type: "x", value: undefined },
      { value: [quoted] },
      { value: CUT_QUERY },
    ]);
    for (const exception of [quoted, { values: quoted }, { values: { 0: { value: quoted } } }]) {
      expect(scrubSentryEvent({ exception })).toEqual({ exception });
    }
  });

  const LENGTH = 400_000;
  const chainedText = (cause: string) => String(chained(cause)[0]?.value);

  it.each([
    ["no quote", fill("abcxyz", LENGTH), undefined],
    ["named quotes only", fill('type "a1" ', LENGTH), undefined],
    ["a name that never closes", `column "${fill("abcxyz", LENGTH - 8)}`, "column [REDACTED]"],
    [
      "kind words with no quote behind them",
      `${fill("column table type ", LENGTH - 1)}'`,
      `${fill("column table type ", LENGTH - 1)}[REDACTED]`,
    ],
  ])(
    "takes time proportional to the length of a chained text: %s",
    (_name, unbroken, expected = unbroken) => {
      expect(unbroken).toHaveLength(LENGTH);
      expect(chainedText(unbroken)).toBe(expected);
      expectProportionalTime(chainedText, unbroken);
    },
    60_000,
  );
});

/** An attribute value no pattern redacts by shape. */
const ATTR_MARK = "probe attr mark";

describe("scrubSentryEvent model-call errors", () => {
  const TEXT_MARK = "probe provider wording";
  const stacktrace = { frames: [{ filename: "/srv/app.js", function: "run", lineno: 1 }] };
  /** One entry the way the SDK links a chain: its own number, and its parent's when it has one. */
  const linked = (type: unknown, value: string, id?: unknown, parent?: unknown) => ({
    type,
    value,
    stacktrace,
    mechanism: {
      type: parent === undefined ? "generic" : "chained",
      handled: true,
      ...(id === undefined ? {} : { exception_id: id }),
      ...(parent === undefined ? {} : { parent_id: parent, source: "cause" }),
    },
  });
  const valuesOf = (values: unknown[]) =>
    scrubSentryEvent({ exception: { values } }).exception.values.map((entry) =>
      typeof entry === "object" && entry !== null ? (entry as { value?: unknown }).value : entry,
    );

  it("replaces the text of a model-call error and keeps its type, stack and mechanism", () => {
    const failed = linked("AI_APICallError", `${TEXT_MARK}: Incorrect API key provided`, 1, 0);
    const wrapper = linked("ReindexEmbeddingUnavailableError", "unavailable (provider_401)", 0);

    const scrubbed = scrubSentryEvent({ exception: { values: [failed, wrapper] } });

    expect(scrubbed.exception.values).toEqual([{ ...failed, value: "[REDACTED]" }, wrapper]);
  });

  it("replaces the text of every entry chained beneath one as a cause, at any depth", () => {
    expect(
      valuesOf([
        linked("Error", `${TEXT_MARK} deepest`, 3, 2),
        linked("SyntaxError", `Unexpected token '${TEXT_MARK}'`, 2, 1),
        linked("AI_JSONParseError", `JSON parsing failed: ${TEXT_MARK}`, 1, 0),
        linked("Error", "the wrapper's own words", 0),
      ]),
    ).toEqual(["[REDACTED]", "[REDACTED]", "[REDACTED]", "the wrapper's own words"]);
  });

  it("replaces the text of every attempt of a retried call", () => {
    expect(
      valuesOf([
        linked("Error", `${TEXT_MARK} 0`, 2, 1),
        linked("Error", `${TEXT_MARK} 1`, 3, 1),
        linked("Error", `${TEXT_MARK} 2`, 4, 1),
        linked("AI_RetryError", `Failed after 3 attempts. Last error: ${TEXT_MARK}`, 1, 0),
        linked("Error", "the wrapper's own words", 0),
      ]),
    ).toEqual(["[REDACTED]", "[REDACTED]", "[REDACTED]", "[REDACTED]", "the wrapper's own words"]);
  });

  it("leaves the entry above to the other rules", () => {
    expect(
      valuesOf([
        linked("AI_APICallError", TEXT_MARK, 1, 0),
        linked("Error", "mail to a@b.jp failed at /p?k=v", 0),
      ]),
    ).toEqual(["[REDACTED]", "mail to [REDACTED] failed at /p"]);
  });

  it("leaves a sibling that is no model-call error, and what is chained beneath it", () => {
    // In front of the model-call error, where only the numbers tell them apart.
    expect(
      valuesOf([
        linked("Error", "beneath the sibling", 3, 2),
        linked("Error", "the sibling", 2, 0),
        linked("Error", `${TEXT_MARK} beneath`, 4, 1),
        linked("AI_APICallError", TEXT_MARK, 1, 0),
        linked("AggregateError", "the parent of both", 0),
      ]),
    ).toEqual([
      "beneath the sibling",
      "the sibling",
      "[REDACTED]",
      "[REDACTED]",
      "the parent of both",
    ]);
  });

  it("replaces the text of a model-call error that is the only entry", () => {
    expect(valuesOf([linked("AI_NoObjectGeneratedError", TEXT_MARK, 0)])).toEqual(["[REDACTED]"]);
    expect(valuesOf([{ type: "AI_", value: TEXT_MARK }])).toEqual(["[REDACTED]"]);
    expect(valuesOf([{ type: "AI_LoadAPIKeyError" }])).toEqual(["[REDACTED]"]);
  });

  it.each([
    ["MyAI_Error"],
    ["ai_error"],
    ["Ai_Error"],
    [" AI_Error"],
    ["AI"],
    [7],
    [["AI_Error"]],
    [{ name: "AI_Error" }],
    [null],
    [undefined],
  ])("leaves an entry whose type does not start with the lead: %j", (type) => {
    const values = [linked("Error", "beneath", 1, 0), linked(type, "kept words", 0)];

    expect(scrubSentryEvent({ exception: { values } }).exception.values).toEqual(values);
  });

  it("replaces every entry in front of a model-call error in a chain without numbers", () => {
    expect(
      valuesOf([
        { type: "Error", value: `${TEXT_MARK} a` },
        `${TEXT_MARK} no object`,
        [`${TEXT_MARK} no object`],
        null,
        { type: "Error", value: `${TEXT_MARK} b` },
        { type: "AI_APICallError", value: TEXT_MARK },
        { type: "Error", value: "behind, kept" },
        "behind, kept",
        null,
      ]),
    ).toEqual([
      "[REDACTED]",
      "[REDACTED]",
      "[REDACTED]",
      "[REDACTED]",
      "[REDACTED]",
      "[REDACTED]",
      "behind, kept",
      "behind, kept",
      null,
    ]);
  });

  it.each([
    ["no number of its own", undefined],
    ["a number written as text", "1"],
    ["a number that is not whole", 1.5],
    ["a number that is none", Number.NaN],
  ])("reads an entry in front of a model-call error with %s as beneath it", (_name, id) => {
    expect(
      valuesOf([
        // Numbered, and naming another parent: only its place says it may be beneath.
        linked("Error", `${TEXT_MARK} in front`, 5, 9),
        linked("AI_APICallError", TEXT_MARK, id, 0),
        linked("Error", "behind, kept", 0),
      ]),
    ).toEqual(["[REDACTED]", "[REDACTED]", "behind, kept"]);
  });

  it.each([
    ["no parent's number", undefined],
    ["a parent's number written as text", "1"],
    ["a parent's number that is not whole", 1.5],
    ["a parent's number that is none", Number.NaN],
  ])("reads an entry with %s in front of a model-call error as beneath it", (_name, parent) => {
    expect(
      valuesOf([
        linked("Error", `${TEXT_MARK} in front`, 5, parent),
        linked("AI_APICallError", TEXT_MARK, 1, 0),
        linked("Error", "behind, kept", 0),
      ]),
    ).toEqual(["[REDACTED]", "[REDACTED]", "behind, kept"]);
  });

  it("reads an entry without a mechanism, or with one that is no object, as unnumbered", () => {
    expect(
      valuesOf([
        { type: "Error", value: `${TEXT_MARK} a`, mechanism: "chained" },
        { type: "Error", value: `${TEXT_MARK} b`, mechanism: [{ parent_id: 9 }] },
        linked("AI_APICallError", TEXT_MARK, 1, 0),
      ]),
    ).toEqual(["[REDACTED]", "[REDACTED]", "[REDACTED]"]);
  });

  it("follows the numbers through entries it has counted by their place", () => {
    // The second entry is counted by its place; the first names it as its parent.
    expect(
      valuesOf([
        linked("Error", `${TEXT_MARK} beneath`, 7, 6),
        linked("Error", `${TEXT_MARK} in front`, 6),
        linked("Error", "numbered elsewhere, kept", 8, 0),
        linked("AI_APICallError", TEXT_MARK, 1, 0),
        linked("Error", "the wrapper's own words", 0),
      ]),
    ).toEqual([
      "[REDACTED]",
      "[REDACTED]",
      "numbered elsewhere, kept",
      "[REDACTED]",
      "the wrapper's own words",
    ]);
  });

  it("applies beside the failed statement's rules, a statement beneath the error cutting the text above", () => {
    const event = {
      exception: {
        values: [
          linked("Error", failedQuery(ARG_MARK), 2, 1),
          linked("AI_ToolExecutionError", `Error executing tool: ${failedQuery(ARG_MARK)}`, 1, 0),
          linked("Error", `the tool said "${ARG_MARK}"`, 0),
        ],
      },
    };

    const once = scrubSentryEvent(event);

    expect(once.exception.values.map(({ value }) => value)).toEqual([
      "[REDACTED]",
      "[REDACTED]",
      "the tool said [REDACTED]",
    ]);
    expect(scrubSentryEvent(once)).toEqual(once);
  });

  it("keeps a failed statement that is not beneath the error, without its arguments", () => {
    expect(
      valuesOf([
        linked("Error", failedQuery(ARG_MARK), 2, 0),
        linked("AI_APICallError", `${TEXT_MARK} "${ARG_MARK}"`, 1, 0),
        linked("AggregateError", `both failed, one on "${ARG_MARK}"`, 0),
      ]),
    ).toEqual([CUT_QUERY, "[REDACTED]", "both failed, one on [REDACTED]"]);
  });

  it("drops a second reference to an entry whose text it replaced", () => {
    const failed = linked("AI_APICallError", TEXT_MARK, 1, 0);
    const beneath: { type: string; value: string; self?: unknown } = {
      type: "Error",
      value: `${TEXT_MARK} beneath`,
    };
    beneath.self = beneath;
    const exception = { values: [beneath, failed, linked("Error", "kept", 0)] };

    const scrubbed = scrubSentryEvent({ exception, extra: { again: failed, chain: exception } });

    expect(JSON.stringify(scrubbed)).not.toContain(TEXT_MARK);
    expect(scrubbed.extra).toEqual({});
    expect(scrubbed.exception.values[0]).toEqual({ type: "Error", value: "[REDACTED]" });
  });

  it.each([
    ["no chain", {}],
    ["a chain that is no object", { exception: "AI_Error" }],
    ["values that are no array", { exception: { values: { type: "AI_Error", value: "kept" } } }],
    ["no entries", { exception: { values: [] } }],
  ])("leaves an event with %s", (_name, event) => {
    expect(scrubSentryEvent(event)).toEqual(event);
  });

  const link = fc.oneof(
    { arbitrary: fc.integer({ min: 0, max: 5 }), weight: 6 },
    { arbitrary: fc.constantFrom(undefined, "1", 1.5, Number.NaN, null), weight: 1 },
  );
  const anyType = fc.constantFrom(
    ...["AI_APICallError", "AI_RetryError", "AI_", "Error", "TypeError", "MyAI_Error", "ai_x"],
    ...[undefined, 7],
  );
  /** A chain of any shape: types, numbers and parents drawn freely, each text carrying its position. */
  const anyChain = (type: fc.Arbitrary<unknown>) =>
    fc
      .array(fc.tuple(type, link, link, fc.boolean()), { maxLength: 8 })
      .map((entries) =>
        entries.map(([entryType, id, parent, bare], index) =>
          bare
            ? { type: entryType, value: `probe-mark-${index}-` }
            : linked(entryType, `probe-mark-${index}-`, id, parent),
        ),
      );
  type Drawn = ReturnType<typeof linked> | { type: unknown; value: string };
  const numberOf = (entry: Drawn, key: "exception_id" | "parent_id") => {
    const drawn = "mechanism" in entry ? (entry.mechanism as Record<string, unknown>)[key] : 0.5;
    return Number.isInteger(drawn) ? drawn : undefined;
  };
  const isModelCall = ({ type }: Drawn) => typeof type === "string" && type.startsWith("AI_");
  /** The entries the numbers alone put at or beneath a model-call error, by position. */
  const beneathByNumbers = (values: Drawn[]) => {
    const found = new Set(values.flatMap((entry, index) => (isModelCall(entry) ? [index] : [])));
    for (let size = -1; size !== found.size; ) {
      size = found.size;
      values.forEach((entry, index) => {
        const parent = numberOf(entry, "parent_id");
        if (parent === undefined) return;
        if ([...found].some((above) => numberOf(values[above] as Drawn, "exception_id") === parent))
          found.add(index);
      });
    }
    return found;
  };

  it("keeps no text at or beneath a model-call error, twice as once, and never writes to the input", () => {
    fc.assert(
      fc.property(anyChain(anyType), (values) => {
        const event = { exception: { values }, extra: { note: "kept" } };
        const before = structuredClone(event);

        const once = scrubSentryEvent(event);

        expect(event).toEqual(before);
        expect(scrubSentryEvent(once)).toEqual(once);
        const wire = JSON.stringify(once);
        for (const index of beneathByNumbers(values)) {
          expect(wire).not.toContain(`probe-mark-${index}-`);
          expect(once.exception.values[index]).toEqual({ ...values[index], value: "[REDACTED]" });
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("replaces exactly the entries the numbers name in a chain numbered throughout", () => {
    const whole = fc.integer({ min: 0, max: 5 });
    const numbered = fc
      .array(fc.tuple(anyType, whole, whole), { maxLength: 8 })
      .map((entries) =>
        entries.map(([type, id, parent], index) =>
          linked(type, `probe-mark-${index}-`, id, parent),
        ),
      );

    fc.assert(
      fc.property(numbered, (values) => {
        const beneath = beneathByNumbers(values);

        expect(valuesOf(values)).toEqual(
          values.map(({ value }, index) => (beneath.has(index) ? "[REDACTED]" : value)),
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("changes nothing on a chain without a model-call error, whatever its numbers", () => {
    const otherType = fc.constantFrom("Error", "TypeError", "MyAI_Error", "ai_x", undefined, 7);

    fc.assert(
      fc.property(anyChain(otherType), (values) => {
        expect(scrubSentryEvent({ exception: { values } }).exception.values).toEqual(values);
      }),
      { numRuns: 500 },
    );
  });
});

describe("cutElementAttributes", () => {
  it.each([
    [
      "the pressed element",
      `button#save.btn[aria-label="${ATTR_MARK}"][type="button"]`,
      "button#save.btn[REDACTED]",
    ],
    ["an ancestor with an attribute", `nav[aria-label="${ATTR_MARK}"] > a.link`, "nav[REDACTED]"],
    [
      "ancestors without one in front",
      `div#root > main.w-[200px] > img#pic[alt="${ATTR_MARK}"]`,
      "div#root > main.w-[200px] > img#pic[REDACTED]",
    ],
    [
      "a printed element",
      `[HTMLElement: img#pic[alt="${ATTR_MARK}"]]`,
      "[HTMLElement: img#pic[REDACTED]",
    ],
    [
      "a value that holds the end of an attribute",
      `a#x[title="one"] ${ATTR_MARK}"]`,
      "a#x[REDACTED]",
    ],
    ["a value that holds a child separator", `a#x[title="one > ${ATTR_MARK}"]`, "a#x[REDACTED]"],
    ["a value that holds a line feed", `a#x[title="one\n${ATTR_MARK}"]`, "a#x[REDACTED]"],
    ["a value that holds another opening", `a#x[title="[name="${ATTR_MARK}"]"]`, "a#x[REDACTED]"],
    ["an attribute an option adds", `div[data-testid="${ATTR_MARK}"]`, "div[REDACTED]"],
    [
      "an element in the middle of a sentence",
      `clicked button#save[title="${ATTR_MARK}"] and left`,
      "clicked button#save[REDACTED]",
    ],
    ["an attribute with nothing in front", `[title="${ATTR_MARK}"]`, "[REDACTED]"],
    ["an opening with nothing behind", 'a#x[title="', "a#x[REDACTED]"],
    ["an empty value", 'a#x[title=""]', "a#x[REDACTED]"],
    ["a name of one character", `a[x="${ATTR_MARK}`, "a[REDACTED]"],
    ["a name of any other characters", `a[data-x.y:z/1?k#@="${ATTR_MARK}"]`, "a[REDACTED]"],
    ["an opening behind a bracket", `[[x="${ATTR_MARK}"]`, "[[REDACTED]"],
    ["an opening behind an index", `list[0][x="${ATTR_MARK}"]`, "list[0][REDACTED]"],
    ["an opening behind a marker", `a[REDACTED][x="${ATTR_MARK}"]`, "a[REDACTED][REDACTED]"],
  ])("ends the text at the first attribute: %s", (_name, input, expected) => {
    expect(cutElementAttributes(input)).toBe(expected);
    expect(cutElementAttributes(expected)).toBe(expected);
  });

  it.each([
    ["an element with no attribute", "button#save.btn"],
    ["a class with a bracketed value", "div.w-[200px]"],
    ["a class with a bracketed condition", "div.data-[state=open]:flex"],
    ["an index", "list[0]"],
    ["a printed array", '["a","b"]'],
    ["a printed object", "[object Object]"],
    ["the marker", "[REDACTED]"],
    ["an attribute in single quotes", "[x='y']"],
    ["an attribute with no quote", "[x=y]"],
    ["an opening with no name", '[="y"]'],
    ["a name with a space", '[a b="y"]'],
    ["a name with a line feed", '[a\nb="y"]'],
    ["a name with a closing bracket", 'list[0]="y"'],
    ["a name with an equals sign", '[x=y="z"]'],
    ["a name with a double quote", '["k"="y"]'],
    ["a name with a single quote", "['k'=\"y\"]"],
    ["a name with a backtick", '[`k`="y"]'],
    ["an opening with no bracket", 'title="y"'],
    ["an empty string", ""],
  ])("leaves %s unchanged", (_name, input) => {
    expect(cutElementAttributes(input)).toBe(input);
  });

  it("is idempotent, and keeps everything in front of what it replaces", () => {
    const piece = fc.oneof(
      fc.string(),
      fc.constantFrom('[title="', "[", '="', '"]', "]", "=", '"', " > ", "[REDACTED]", "x"),
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 8 }), (pieces) => {
        const text = pieces.join("");

        const once = cutElementAttributes(text);

        expect(cutElementAttributes(once)).toBe(once);
        if (once !== text) {
          const kept = once.slice(0, -"[REDACTED]".length);
          expect(once).toBe(`${kept}[REDACTED]`);
          expect(text.startsWith(`${kept}[`)).toBe(true);
          expect(cutElementAttributes(kept)).toBe(kept);
        }
      }),
      { numRuns: 1000 },
    );
  });

  const LENGTH = 400_000;

  it.each([
    ["brackets repeated", fill("[", LENGTH), undefined],
    ["one long name with no value", `[${fill("abcxyz", LENGTH - 1)}`, undefined],
    ["names with no quote repeated", fill("[abc=", LENGTH), undefined],
    ["names with no bracket repeated", fill('abc="', LENGTH), undefined],
    ["openings repeated", fill('[abc="', LENGTH), "[REDACTED]"],
    [
      "one opening behind a long element",
      `${fill("div.abc > ", LENGTH - 6)}[abc="`,
      `${fill("div.abc > ", LENGTH - 6)}[REDACTED]`,
    ],
  ])(
    "takes time proportional to the length of the text: %s",
    (_name, unbroken, expected = unbroken) => {
      expect(unbroken).toHaveLength(LENGTH);
      expect(cutElementAttributes(unbroken)).toBe(expected);
      expectProportionalTime(cutElementAttributes, unbroken);
    },
    60_000,
  );
});

describe("scrubSentryEvent element strings", () => {
  /** What every rule of the scrubber reads, one piece each. */
  const DELIMITERS = [
    ...['[aria-label="', '[title="', '[x="', '[a@b.jp="', '[/p?k="', "[", '="', '"]', "]", "="],
    ...[">", " > ", "/a", "/", "://", "https://h.test", "https://u:p@h.test", "?", "#", "@", ":"],
    ...["/org/invite/", "/api/auth/reset-password/", "api/org-auth/reset-password/", ":token"],
    ...["Failed query: ", "params: ", "[REDACTED]", '"', "'", "`", "«", "column "],
    ...["a@b.jp", "+81 90-1234-5678", "+14155552671", "mw_sk_1", " ", "\n", "(", "x", "1"],
    ...["button#save.btn", "div.w-[200px]"],
  ];
  const built = (maxLength: number) =>
    fc.array(fc.constantFrom(...DELIMITERS), { maxLength }).map((pieces) => pieces.join(""));
  const opening = fc.constantFrom('[aria-label="', '[title="', '[x="', '[data-testid="');

  /**
   * An opening another rule completes — torn apart by what the URL rule
   * removes (credentials, a query, a secret segment) — behind a prefix the
   * URL rule rewrites, which decides what is read as a URL.
   */
  const torn = fc
    .tuple(
      fc.constantFrom(
        ...["", "org/invite/", "ORG/Invite/", "api/auth/reset-password/", "/org/invite/"],
        ...["https://h.test/org/invite/", "GET ", "a/", "x://"],
      ),
      fc.constantFrom("(", "x=", "a:", "tok", "=", ":token", "[REDACTED]", "", "a://", "(/"),
      fc.constantFrom("/", "//", " ", "", "/x://", "=", "("),
      fc.constantFrom(
        ...['[x://]@="', '[a://]@c="', '[http://h/org/invite/b]/c="', '[(//]b@c="'],
        ...['[t=?junk"', '[t=#f"', '[t="', '[a@b.jp=?junk"', '[x://u:p@h="'],
        ...['[/org/invite/a]b/c="', '[x://[y://]@]@="'],
      ),
      built(2),
    )
    .map(
      ([prefix, segment, join, open, behind]) =>
        `${prefix}${segment}${join}${open}${ATTR_MARK}${behind}`,
    );

  /** Every string under `value` that still holds the opening of an attribute. */
  const openingsLeft = (value: unknown): string[] => {
    if (typeof value === "string") return /\[[^\s[\]="'`]+="/.test(value) ? [value] : [];
    if (typeof value !== "object" || value === null) return [];
    return Object.values(value).flatMap(openingsLeft);
  };

  it("keeps nothing that follows the first attribute, wherever the text sits", () => {
    const planted = fc
      .tuple(built(5), opening, built(3), built(3))
      .map(([front, open, a, b]) => `${front}${open}${a}${ATTR_MARK}${b}`);
    const { tree } = fc.letrec((tie) => ({
      tree: fc.oneof(
        { depthSize: "small" },
        planted,
        fc.string(),
        fc.integer(),
        fc.constant(null),
        fc.array(tie("tree"), { maxLength: 4 }),
        fc.dictionary(fc.string(), tie("tree"), { maxKeys: 4 }),
      ),
    }));

    fc.assert(
      fc.property(tree, planted, planted, (nested, direct, other) => {
        const event = {
          message: direct,
          transaction: direct,
          request: { url: direct },
          tags: { direct, nested },
          extra: { direct, nested, __serialized__: { target: direct, currentTarget: other } },
          contexts: {
            trace: { data: { "lcp.element": direct, "cls.source.1": other, url: direct, nested } },
            probe: { nested },
          },
          breadcrumbs: [
            { category: "ui.click", message: direct, data: { nested, to: other } },
            { category: "console", message: other, data: { arguments: [direct, nested] } },
          ],
          spans: [{ description: direct, data: { nested, "http.url": other, note: direct } }],
          exception: {
            values: [
              {
                value: direct,
                stacktrace: { frames: [{ filename: direct, context_line: other }] },
              },
              { value: other },
            ],
          },
        };
        const span = { description: direct, data: { transaction: other, url: direct, nested } };
        const envelope = [
          { trace: { transaction: direct } },
          [[{ type: "span" }, structuredClone(span)]],
        ];
        const snapshot = structuredClone({ event, span });

        const once = scrubSentryEvent(event);
        const alone = scrubSentrySpan(span);
        scrubSentryEnvelope(envelope);

        expect(JSON.stringify([once, alone, envelope])).not.toContain(ATTR_MARK);
        expect(scrubSentryEvent(once)).toEqual(once);
        expect(scrubSentrySpan(alone)).toEqual(alone);
        expect({ event, span }).toEqual(snapshot);
      }),
      { numRuns: 500 },
    );
  });

  it("gives one result whatever follows the first attribute", () => {
    // One string at a time: on an event with a failed statement in its chain,
    // the chain rule ends the other values at a quote of its own.
    const scrubbedAt = (text: string) => [
      scrubSentryEvent({ message: text }),
      scrubSentryEvent({ breadcrumbs: [{ message: text, data: { url: text, list: [text] } }] }),
      scrubSentryEvent({ extra: { text }, tags: { text }, transaction: text }),
      scrubSentryEvent({ spans: [{ description: text, data: { "url.full": text, note: text } }] }),
      scrubSentryEvent({ contexts: { trace: { data: { "http.target": text, note: text } } } }),
      scrubSentryEvent({ request: { url: text } }),
      scrubSentrySpan({ description: text, data: { transaction: text, url: text, note: text } }),
    ];

    fc.assert(
      fc.property(built(6), opening, built(6), (front, open, behind) => {
        expect(scrubbedAt(`${front}${open}${behind}`)).toEqual(scrubbedAt(`${front}${open}`));
      }),
      { numRuns: 1000 },
    );
  });

  // The body is 3000 runs of CPU work, several times slower on the code a mutation run instruments, and
  // on a crowded machine the wait for a core lands on the wall clock: the limit is this test's own.
  it("is idempotent on strings built of the pieces every rule reads, and leaves no opening in any", () => {
    const either = (maxLength: number) => fc.oneof(built(maxLength), torn);

    fc.assert(
      fc.property(either(9), either(5), (text, other) => {
        const event = {
          message: text,
          transaction: text,
          request: { url: other },
          tags: { text },
          exception: { values: [{ value: text }, { value: other }] },
          breadcrumbs: [{ message: text, data: { url: text, to: other, arguments: [text] } }],
          contexts: { trace: { data: { "http.target": text, "lcp.element": text, note: other } } },
          spans: [{ description: text, data: { "url.full": other, "cls.source.1": text } }],
          extra: { nested: { line: text } },
        };
        const span = { description: text, data: { transaction: text, url: other, note: text } };
        const queryOnly = { transaction: "?k=v", request: { url: text } };
        const envelope = [{ trace: { transaction: text } }, [[{ type: "span" }, { ...span }]]];
        const snapshot = structuredClone({ event, span });

        const once = scrubSentryEvent(event);
        const named = scrubSentryEvent(queryOnly);
        const alone = scrubSentrySpan(span);
        scrubSentryEnvelope(envelope);
        const sent = structuredClone(envelope);
        scrubSentryEnvelope(envelope);

        expect(scrubSentryEvent(once)).toEqual(once);
        expect(scrubSentryEvent(named)).toEqual(named);
        expect(scrubSentrySpan(alone)).toEqual(alone);
        expect(envelope).toEqual(sent);
        expect(openingsLeft([once, named, alone, sent])).toEqual([]);
        expect({ event, span }).toEqual(snapshot);
      }),
      { numRuns: 3000 },
    );
  }, 120_000);

  it.each([
    ["credentials behind a replaced segment's (", `org/invite/(/[x://]@="${ATTR_MARK}"]`],
    ["credentials behind a replaced segment's scheme", `org/invite/x://[a://]@c="${ATTR_MARK}"`],
    [
      "a second secret segment behind a replaced segment's =",
      `api/auth/reset-password/x=/[http://h/org/invite/b]/c="${ATTR_MARK}"`,
    ],
    ["credentials behind fixed segments in another case", `ORG/Invite/a://[(//]b@c="${ATTR_MARK}`],
  ])("reads an opening that closes only in a field that is a URL by name: %s", (_name, input) => {
    const event = {
      transaction: input,
      request: { url: input },
      contexts: { trace: { data: { "http.target": input, url: input } } },
      spans: [{ data: { "url.full": input, "http.url": input } }],
      breadcrumbs: [{ data: { from: input, to: input } }],
    };
    const span = { data: { transaction: input, url: input } };
    const envelope = [{ trace: { transaction: input } }, [[{ type: "span" }, { ...span }]]];

    const once = scrubSentryEvent(event);
    const alone = scrubSentrySpan(span);
    scrubSentryEnvelope(envelope);

    expect(JSON.stringify([once, alone, envelope])).not.toContain(ATTR_MARK);
    expect(once.transaction).toMatch(/:token\/+\[REDACTED\]$/);
    expect(new Set(openingsLeft([once, alone, envelope]))).toEqual(new Set());
    expect(scrubSentryEvent(once)).toEqual(once);
    expect(scrubSentrySpan(alone)).toEqual(alone);
  });

  it("gives a field that is a URL by name the same result whether or not the rules read it before", () => {
    const input = `org/invite/(/[x://]@="${ATTR_MARK}"]`;

    const { transaction, request } = scrubSentryEvent({
      transaction: input,
      request: { url: input },
    });

    expect(transaction).toBe("org/invite/:token/[REDACTED]");
    expect(request).toEqual({ url: "org/invite/:token/[REDACTED]" });
  });

  it("reads an opening that closes only in the path a query-only transaction is named from", () => {
    // The request URL is one URL, whose host is `(`; its path alone starts
    // with `//`, so the bracket is read as a host and the secret segment
    // behind it is replaced — which closes the opening.
    const url = `x://(//[/org/invite/a]b/c="${ATTR_MARK}`;

    const once = scrubSentryEvent({ transaction: "?k=v", request: { url } });

    expect(once).toEqual({ transaction: "//[REDACTED]", request: { url } });
    expect(scrubSentryEvent(once)).toEqual(once);
  });

  it("does not take what follows an attribute for the text of a failed statement", () => {
    // Read on its own, the first value settles as an element's string: the
    // URL rule closes the opening and completes the lead in one turn, and
    // the cut comes before the patterns can rewrite the opening's name. The
    // chain therefore holds no failed statement, and the other value keeps
    // its quotes.
    const event = {
      exception: {
        values: [
          { value: `/[a@b.jp=?junk"${ATTR_MARK} /Failed?x query: select 1 params: ${ARG_MARK}` },
          { value: 'kept "quoted" text' },
        ],
      },
    };

    const once = scrubSentryEvent(event);

    expect(once.exception.values).toEqual([
      { value: "/[REDACTED]" },
      { value: 'kept "quoted" text' },
    ]);
    expect(scrubSentryEvent(once)).toEqual(once);
  });

  it.each([
    [
      "an opening the URL rule closes by removing a query",
      `/[title=?junk"${ATTR_MARK}"]`,
      "/[REDACTED]",
    ],
    [
      "an opening inside a secret segment the URL rule replaces",
      `/org/invite/abc[title="${ATTR_MARK}"]`,
      "/org/invite/:token[REDACTED]",
    ],
    [
      "an opening the URL rule completes by replacing a secret segment",
      `[x://h.test/org/invite/a]b/c="${ATTR_MARK}"]`,
      "[REDACTED]",
    ],
    [
      "an opening the URL rule closes, with a name a pattern would rewrite",
      `/[a@b.jp=?junk"${ATTR_MARK}"]`,
      "/[REDACTED]",
    ],
  ])("reads the text on both sides of the URL rule: %s", (_name, input, expected) => {
    const event = { breadcrumbs: [{ message: input }], spans: [{ description: input }] };

    const once = scrubSentryEvent(event);

    expect(once).toEqual({
      breadcrumbs: [{ message: expected }],
      spans: [{ description: expected }],
    });
    expect(scrubSentryEvent(once)).toEqual(once);
    expect(scrubSentrySpan({ description: input })).toEqual({ description: expected });
  });

  it("reads an opening the URL rule closes only once a redaction has joined it to a URL", () => {
    // The phone pattern swallows the space that ended the / word; the URL
    // rule then removes the query that kept the opening apart, and the next
    // round reads the opening.
    const event = { message: `/p+81 90-1234-5678[title=?junk"${ATTR_MARK}"]` };

    const once = scrubSentryEvent(event);

    expect(once.message).toBe("/p[REDACTED][REDACTED]");
    expect(scrubSentryEvent(once)).toEqual(once);
  });

  it.each([
    [
      "an attribute in the statement, in front of the label",
      `Failed query: select [title="${ATTR_MARK}"] from t\nparams: ${ARG_MARK}`,
      "Failed query: select [REDACTED]",
    ],
    [
      "an attribute among the arguments",
      failedQuery(`${ARG_MARK}, a#x[title="${ATTR_MARK}"]`),
      CUT_QUERY,
    ],
    [
      "an attribute in front of the lead",
      `a#x[title="${ATTR_MARK}"] ${failedQuery(ARG_MARK)}`,
      "a#x[REDACTED]",
    ],
    ["an opening as the only argument", failedQuery(`[title="${ATTR_MARK}`), CUT_QUERY],
  ])("keeps no argument and no attribute value: %s", (_name, input, expected) => {
    const event = {
      message: input,
      tags: { text: input },
      breadcrumbs: [{ message: input }],
      spans: [{ description: input }],
    };

    const once = scrubSentryEvent(event);

    expect(once).toEqual({
      message: expected,
      tags: { text: expected },
      breadcrumbs: [{ message: expected }],
      spans: [{ description: expected }],
    });
    expect(scrubSentryEvent(once)).toEqual(once);
  });

  it("ends the string at the first attribute in every place the browser SDK was measured to write one", () => {
    const pressed = `div#root > button#save.btn[aria-label="${ATTR_MARK}"][type="button"]`;
    const typed = `input#q.field[type="text"][name="${ATTR_MARK}"]`;
    const painted = `main > h1#head.title[title="${ATTR_MARK}"]`;
    const printed = `[HTMLElement: img#pic[alt="${ATTR_MARK}"]]`;
    const event = {
      breadcrumbs: [
        { category: "ui.click", message: pressed },
        { category: "ui.input", message: typed },
        {
          category: "console",
          message: printed,
          data: { arguments: [printed], logger: "console" },
        },
      ],
      contexts: {
        trace: { op: "pageload", data: { "lcp.element": painted, "cls.source.1": pressed } },
      },
      extra: { __serialized__: { type: "click", target: pressed, currentTarget: typed } },
    };
    const envelope = [
      { sent_at: "now" },
      [[{ type: "span" }, { op: "ui.interaction.click", description: pressed }]],
    ];

    const scrubbed = scrubSentryEvent(event);
    scrubSentryEnvelope(envelope);

    expect(scrubbed).toEqual({
      breadcrumbs: [
        { category: "ui.click", message: "div#root > button#save.btn[REDACTED]" },
        { category: "ui.input", message: "input#q.field[REDACTED]" },
        {
          category: "console",
          message: "[HTMLElement: img#pic[REDACTED]",
          data: { arguments: ["[HTMLElement: img#pic[REDACTED]"], logger: "console" },
        },
      ],
      contexts: {
        trace: {
          op: "pageload",
          data: {
            "lcp.element": "main > h1#head.title[REDACTED]",
            "cls.source.1": "div#root > button#save.btn[REDACTED]",
          },
        },
      },
      extra: {
        __serialized__: {
          type: "click",
          target: "div#root > button#save.btn[REDACTED]",
          currentTarget: "input#q.field[REDACTED]",
        },
      },
    });
    expect(envelope).toEqual([
      { sent_at: "now" },
      [
        [
          { type: "span" },
          { op: "ui.interaction.click", description: "div#root > button#save.btn[REDACTED]" },
        ],
      ],
    ]);
    expect(scrubSentryEvent(scrubbed)).toEqual(scrubbed);
  });

  it("returns every part of an event with no attribute in it by reference", () => {
    const event = {
      spans: [{ description: "div#root > button#save.w-[200px]", data: { list: '["a","b"]' } }],
      contexts: { trace: { data: { "lcp.element": "main > h1#head.data-[state=open]:flex" } } },
      breadcrumbs: [{ category: "ui.click", message: "button#save.btn", data: { index: "a[0]" } }],
      tags: { text: "[object Object]" },
      extra: { text: "[x='y']" },
    };

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed.spans).toBe(event.spans);
    expect(scrubbed.contexts).toBe(event.contexts);
    expect(scrubbed.breadcrumbs).toBe(event.breadcrumbs);
    expect(scrubbed.tags).toBe(event.tags);
    expect(scrubbed.extra).toBe(event.extra);
  });

  it("takes time proportional to the length of a string of brackets and openings", () => {
    const LENGTH = 100_000;
    const unbroken = fill('[[a=[b"[c= "', LENGTH);
    const rule = (message: string) =>
      String(scrubSentryEvent({ message, spans: [{ description: message }] }).message);

    expect(unbroken).toHaveLength(LENGTH);
    expectProportionalTime(rule, unbroken);
    expect(rule(unbroken)).toBe(unbroken);
  }, 60_000);
});

describe("scrubSentryEvent breadcrumb data and nested extra", () => {
  it("scrubs a string the same in a breadcrumb's message, at any depth of its data, and of extra", () => {
    const text = fc.oneof(
      fc.string(),
      fc.constantFrom(
        "mail a@b.jp or call 03-1234-5678",
        `GET /a?k=v then ${failedQuery(ARG_MARK)}`,
        "/p+81 90-1234-5678?k=v",
        "key mw_sk_abc used",
        "plain",
      ),
    );
    const wrap = fc.array(fc.constantFrom("list", "arguments", "deep"), { maxLength: 5 });

    fc.assert(
      fc.property(text, wrap, (value, wrappers) => {
        let nested: unknown = value;
        for (const wrapper of wrappers)
          nested = wrapper === "list" ? [nested] : { [wrapper]: nested };
        const event = {
          breadcrumbs: [{ category: "console", message: value, data: { nested } }],
          extra: { nested },
        };
        const snapshot = structuredClone(event);

        const once = scrubSentryEvent(event);

        let expected: unknown = once.breadcrumbs[0]?.message;
        for (const wrapper of wrappers) {
          expected = wrapper === "list" ? [expected] : { [wrapper]: expected };
        }
        expect(once.breadcrumbs[0]?.data).toEqual({ nested: expected });
        expect(once.extra).toEqual({ nested: expected });
        expect(scrubSentryEvent(once)).toEqual(once);
        expect(event).toEqual(snapshot);
      }),
    );
  });

  it("scrubs the copy of a log line a breadcrumb holds in its data, and adds no key", () => {
    const event = {
      breadcrumbs: [
        {
          category: "console",
          data: {
            arguments: ["to a@b.jp", { deep: ["dialed 03-1234-5678"], n: 1 }],
            logger: "console",
          },
        },
        { category: "console", message: "to a@b.jp" },
        { data: "to a@b.jp" },
        { message: ["to a@b.jp"], data: 5 },
      ],
    };

    expect(scrubSentryEvent(event).breadcrumbs).toStrictEqual([
      {
        category: "console",
        data: {
          arguments: ["to [REDACTED]", { deep: ["dialed [REDACTED]"], n: 1 }],
          logger: "console",
        },
      },
      { category: "console", message: "to [REDACTED]" },
      { data: "to [REDACTED]" },
      { message: ["to [REDACTED]"], data: 5 },
    ]);
  });

  it("returns a breadcrumb and an extra no rule changes by reference", () => {
    const changed = { category: "console", message: "plain", data: { arguments: ["a@b.jp"] } };
    const untouched = { category: "console", message: "plain", data: { arguments: ["plain"] } };
    const event = { breadcrumbs: [changed, untouched], extra: { nested: { text: "plain" } } };

    const scrubbed = scrubSentryEvent(event);

    expect(scrubbed.breadcrumbs[0]).not.toBe(changed);
    expect(scrubbed.breadcrumbs[1]).toBe(untouched);
    expect(scrubbed.extra).toBe(event.extra);
    expect(scrubSentryEvent({ breadcrumbs: [untouched] }).breadcrumbs).toEqual([untouched]);
  });

  it("scrubs an extra of any shape", () => {
    expect(
      scrubSentryEvent({ extra: ["a@b.jp"] as unknown as Record<string, unknown> }).extra,
    ).toEqual(["[REDACTED]"]);
    expect(
      scrubSentryEvent({ extra: null as unknown as Record<string, unknown> }).extra,
    ).toBeNull();
  });

  const LENGTH = 400_000;
  /** An event that holds `text` in a breadcrumb's data, twice, and in nested extra. */
  const copies = (text: string) => ({
    breadcrumbs: [{ category: "console", data: { arguments: [text, { stack: text }] } }],
    extra: { nested: { text } },
  });
  const throughCopies = (text: string) => JSON.stringify(scrubSentryEvent(copies(text)));

  it.each([
    ["letters and digits", fill("abc123", LENGTH), undefined],
    [
      "numbers and tokens with nothing between them",
      fill("+12mw_sk_1", LENGTH),
      "[REDACTED]".repeat(80_000),
    ],
    [
      "a string the rules keep changing",
      `/p${fill("1+81?x 90-1234-5678", LENGTH - 2)}`,
      "[REDACTED]",
    ],
    [
      "a failed statement with long arguments",
      failedQuery(fill("abc123", LENGTH - failedQuery("").length)),
      CUT_QUERY,
    ],
  ])(
    "takes time proportional to the length of a string in breadcrumb data and nested extra: %s",
    (_name, unbroken, expected = unbroken) => {
      expect(unbroken).toHaveLength(LENGTH);
      expect(throughCopies(unbroken)).toBe(JSON.stringify(copies(expected)));
      expectProportionalTime(throughCopies, unbroken);
    },
    60_000,
  );
});

describe("scrubSentrySpan", () => {
  const MARK = "probe-mark";

  it("applies the URL rules and the header allow-list to a span sent on its own", () => {
    const span = {
      description: `GET /a?k=${MARK}`,
      op: "ui.interaction.click",
      data: {
        transaction: `/a/b?k=${MARK}`,
        url: `x?k=${MARK}`,
        "http.query": MARK,
        "http.client_ip": MARK,
        "http.request.header.cookie": MARK,
        "http.request.header.host": "h.test",
        nested: [`https://u:${MARK}@h.test/p#${MARK}`],
        count: 1,
      },
    };
    const snapshot = structuredClone(span);

    const scrubbed = scrubSentrySpan(span);

    expect(scrubbed).toEqual({
      description: "GET /a",
      op: "ui.interaction.click",
      data: {
        transaction: "/a/b",
        url: "x",
        "http.request.header.host": "h.test",
        nested: ["https://h.test/p"],
        count: 1,
      },
    });
    expect(scrubSentrySpan(scrubbed)).toEqual(scrubbed);
    expect(span).toEqual(snapshot);
  });

  it.each([
    ["a query-only name", `?tab=${MARK}`, QUERY_ONLY_TRANSACTION],
    ["a fragment-only name", `#${MARK}`, QUERY_ONLY_TRANSACTION],
    ["a relative name with a query", `a?k=${MARK}`, "a"],
    ["a route pattern", "/a/:id", "/a/:id"],
    ["a name that is not a string", 5, 5],
  ])("names the transaction a span carries from %s", (_name, transaction, expected) => {
    expect(scrubSentrySpan({ data: { transaction } }).data.transaction).toBe(expected);
  });

  it("leaves a transaction key in an event's own data records to the event rules", () => {
    const data = { transaction: "refund #42 ok?" };
    const event = { contexts: { trace: { data } }, spans: [{ data }], breadcrumbs: [{ data }] };

    expect(scrubSentryEvent(event)).toEqual(event);
  });

  it("returns a new span for one with no data, and terminates on a cyclic one", () => {
    const bare = { description: "plain" };
    const cyclic: { description: string; self?: unknown } = { description: `/a?k=${MARK}` };
    cyclic.self = cyclic;

    expect(scrubSentrySpan(bare)).toEqual(bare);
    expect(scrubSentrySpan(bare)).not.toBe(bare);
    expect(scrubSentrySpan({ data: { count: 1 } })).toStrictEqual({ data: { count: 1 } });
    expect(scrubSentrySpan(cyclic)).toEqual({ description: "/a" });
  });
});

describe("scrubSentryEnvelope", () => {
  const MARK = "probe-mark";

  it("rewrites the span items and the header's trace record in place, and nothing else", () => {
    const event = { transaction: `?tab=${MARK}`, data: { transaction: `?tab=${MARK}` } };
    const envelope = [
      {
        sent_at: "now",
        dsn: "http://probe@127.0.0.1:9/1",
        trace: { trace_id: "t", transaction: `/a?k=${MARK}` },
      },
      [
        [{ type: "span" }, { description: "click", data: { transaction: `?tab=${MARK}` } }],
        [{ type: "transaction" }, event],
        [{ type: "span" }, "not-a-span"],
        "not-an-item",
        null,
        [
          { type: "span" },
          { description: `GET /b?k=${MARK}`, data: { url: `b?k=${MARK}`, "http.query": MARK } },
        ],
      ],
    ];

    scrubSentryEnvelope(envelope);

    expect(envelope).toEqual([
      {
        sent_at: "now",
        dsn: "http://probe@127.0.0.1:9/1",
        trace: { trace_id: "t", transaction: "/a" },
      },
      [
        [{ type: "span" }, { description: "click", data: { transaction: QUERY_ONLY_TRANSACTION } }],
        [{ type: "transaction" }, event],
        [{ type: "span" }, "not-a-span"],
        "not-an-item",
        null,
        [{ type: "span" }, { description: "GET /b", data: { url: "b" } }],
      ],
    ]);
    expect((envelope[1] as unknown[][])[1]?.[1]).toBe(event);
  });

  it.each([
    [
      "a header with a query-only name",
      [{ trace: { transaction: `?tab=${MARK}` } }, []],
      [{ trace: { transaction: QUERY_ONLY_TRANSACTION } }, []],
    ],
    ["a header with no trace record", [{ sent_at: "now" }, []], [{ sent_at: "now" }, []]],
    ["a trace record that is not an object", [{ trace: MARK }, []], [{ trace: MARK }, []]],
    ["items that are not an array", [{}, { type: "span" }], [{}, { type: "span" }]],
    ["a header that is not an object", [MARK], [MARK]],
  ])("handles %s", (_name, envelope, expected) => {
    scrubSentryEnvelope(envelope);

    expect(envelope).toStrictEqual(expected);
  });

  it.each([
    ["a string", MARK],
    ["null", null],
    ["an object", { 0: { trace: {} } }],
  ])("ignores %s", (_name, value) => {
    expect(() => scrubSentryEnvelope(value)).not.toThrow();
  });
});

describe("ownEnvelopeTrace", () => {
  const MARK = "probe-mark";
  const OWN = { release: "v1.2.3", environment: "probe-env", public_key: "probe-key" };
  const TRACE_ID = "0123456789abcdef0123456789abcdef";
  /** A received record as a request's `baggage` header leaves it: every free field marked, the closed shapes fitting. */
  const received = {
    release: `${MARK}-release`,
    environment: `${MARK}-environment`,
    transaction: `/${MARK}?k=${MARK}`,
    user_segment: `${MARK}-segment`,
    public_key: `${MARK}-key`,
    replay_id: TRACE_ID,
    bogus: `${MARK}-bogus`,
    quote_key: `"><b>${MARK}`,
    trace_id: TRACE_ID,
    sampled: "true",
    sample_rate: "0.25",
    sample_rand: "0.5",
    org_id: "42",
  };

  it("keeps the sender's own values and the fitting closed-shape values, and nothing else", () => {
    const result = ownEnvelopeTrace(received, OWN);

    expect(result).toEqual({
      ...OWN,
      trace_id: TRACE_ID,
      sampled: "true",
      sample_rate: "0.25",
      sample_rand: "0.5",
      org_id: "42",
    });
    expect(JSON.stringify(result)).not.toContain(MARK);
  });

  it("pins the two key sets by identity, disjoint", () => {
    expect(ENVELOPE_TRACE_OWN_KEYS).toEqual(["release", "environment", "public_key"]);
    expect(Object.keys(ENVELOPE_TRACE_SHAPES)).toEqual([
      "trace_id",
      "sampled",
      "sample_rate",
      "sample_rand",
      "org_id",
    ]);
    expect(Object.isFrozen(ENVELOPE_TRACE_SHAPES)).toBe(true);
    expect(Object.isFrozen(ENVELOPE_TRACE_OWN_KEYS)).toBe(true);
  });

  it.each([
    ["trace_id", [TRACE_ID], [TRACE_ID.toUpperCase(), TRACE_ID.slice(1), `${TRACE_ID}0`, "", MARK]],
    ["sampled", ["true", "false"], ["1", "0", "True", "yes", "", MARK]],
    [
      "sample_rate",
      ["0", "1", "0.5", "0.123456", "1.0"],
      ["1.5", "-0", "", ".5", "1.", "0,5", "2", MARK],
    ],
    ["sample_rand", ["0", "1", "0.5", "0.999999"], ["1.5", "-0.1", "", "0.5e-1", MARK]],
    ["org_id", ["1", "42", "0001234"], ["12a", "-1", "", "4 2", MARK]],
  ])("keeps %s only when the value fits its shape", (key, fitting, unfit) => {
    for (const value of fitting)
      expect(ownEnvelopeTrace({ [key]: value }, {})).toEqual({ [key]: value });
    for (const value of unfit) expect(ownEnvelopeTrace({ [key]: value }, {})).toEqual({});
    // A value that is not a string never fits, a number of the right magnitude included.
    expect(ownEnvelopeTrace({ [key]: 1 }, {})).toEqual({});
    expect(ownEnvelopeTrace({ [key]: true }, {})).toEqual({});
    expect(ownEnvelopeTrace({ [key]: [fitting[0]] }, {})).toEqual({});
  });

  it("writes no key for an own value that is unset or empty, and reads no own value off the received record", () => {
    expect(ownEnvelopeTrace(received, {})).toEqual({
      trace_id: TRACE_ID,
      sampled: "true",
      sample_rate: "0.25",
      sample_rand: "0.5",
      org_id: "42",
    });
    expect(ownEnvelopeTrace({}, { release: "v1", environment: "", public_key: undefined })).toEqual(
      {
        release: "v1",
      },
    );
  });

  it.each([
    ["a string", MARK],
    ["null", null],
    ["undefined", undefined],
    ["an array", [TRACE_ID]],
  ])("treats a received record that is %s as empty", (_name, value) => {
    expect(ownEnvelopeTrace(value, OWN)).toEqual(OWN);
  });

  it("property: the result's keys are own keys and shape keys only, every shape key's value fitting", () => {
    const shapeKeys = Object.keys(ENVELOPE_TRACE_SHAPES);
    const allowed = new Set<string>([...ENVELOPE_TRACE_OWN_KEYS, ...shapeKeys]);
    const value = fc.oneof(
      fc.string(),
      fc.constantFrom(TRACE_ID, "true", "false", "0.5", "1", "0", "42", MARK),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
    );
    const key = fc.oneof(fc.string(), fc.constantFrom(...allowed, "transaction", "bogus"));
    fc.assert(
      fc.property(
        fc.dictionary(key, value),
        fc.record(
          { release: fc.string(), environment: fc.string(), public_key: fc.string() },
          { requiredKeys: [] },
        ),
        (record, own) => {
          const result = ownEnvelopeTrace(record, own);
          for (const [k, v] of Object.entries(result)) {
            expect(allowed.has(k)).toBe(true);
            expect(typeof v).toBe("string");
            if (shapeKeys.includes(k)) {
              expect(record[k]).toBe(v);
              expect(ENVELOPE_TRACE_SHAPES[k]?.test(v)).toBe(true);
            } else {
              expect(own[k as keyof typeof own]).toBe(v);
              expect(v).not.toBe("");
            }
          }
        },
      ),
    );
  });
});

describe("scrubSentryEnvelope with own", () => {
  const MARK = "probe-mark";
  const OWN = { release: "v1.2.3", environment: "probe-env", public_key: "probe-key" };

  it("rebuilds the header's trace record and still rewrites the span items", () => {
    const envelope = [
      { sent_at: "now", trace: { trace_id: "t", release: MARK, transaction: `/a?k=${MARK}` } },
      [[{ type: "span" }, { description: `GET /b?k=${MARK}` }]],
    ];

    scrubSentryEnvelope(envelope, { own: OWN });

    expect(envelope).toEqual([
      { sent_at: "now", trace: OWN },
      [[{ type: "span" }, { description: "GET /b" }]],
    ]);
  });

  it.each([
    ["a header with no trace record", [{ sent_at: "now" }, []], [{ sent_at: "now" }, []]],
    ["a trace record that is not an object", [{ trace: MARK }, []], [{ trace: OWN }, []]],
    ["a header that is not an object", [MARK], [MARK]],
  ])("handles %s", (_name, envelope, expected) => {
    scrubSentryEnvelope(envelope, { own: OWN });

    expect(envelope).toStrictEqual(expected);
  });

  it("without own, leaves the record to the span rule as before", () => {
    const a = [{ trace: { trace_id: "t", release: MARK, transaction: `/a?k=${MARK}` } }, []];
    const b = structuredClone(a);

    scrubSentryEnvelope(a);
    scrubSentryEnvelope(b, {});

    expect(a).toEqual([{ trace: { trace_id: "t", release: MARK, transaction: "/a" } }, []]);
    expect(b).toEqual(a);
  });
});

describe("holdsSecretSegment", () => {
  it("says of a resolved path whether the secret-segment rule replaces something in it", () => {
    for (const pattern of SECRET_PATH_PATTERNS) {
      const path = pattern.replace(/:[\w-]+/g, "probe-secret-value");
      expect(path).not.toBe(pattern);
      expect(holdsSecretSegment(path), path).toBe(true);
      // The pattern itself is what the rule writes: nothing left to replace.
      expect(holdsSecretSegment(pattern), pattern).toBe(false);
    }
    expect(holdsSecretSegment("/api/auth/reset-password/t0ken")).toBe(true);
    expect(holdsSecretSegment("/API/Auth/Reset-Password/t0ken/x")).toBe(true);
    expect(holdsSecretSegment("/b/indexnow-key-0001.txt")).toBe(true);
  });

  it("says no of a path with no secret segment, and reads a path only from its head", () => {
    for (const path of [
      "/",
      "/messages/1",
      "/api/auth/reset-password",
      "/api/auth/reset-password/",
      "/api/auth/sign-in/email",
      "//api/auth/reset-password/t0ken",
      "/x/api/auth/reset-password/t0ken",
      "/robots.txt",
    ]) {
      expect(holdsSecretSegment(path), path).toBe(false);
    }
  });
});
