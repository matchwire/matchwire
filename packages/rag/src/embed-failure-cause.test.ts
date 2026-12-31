import { APICallError, RetryError } from "ai";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DegradedEmbeddingResponseError,
  EMBEDDING_FAILURE_CAUSE_PATTERN,
  EmbeddingUnavailableError,
  embeddingFailureCause,
  embedTexts,
} from "./embed";
import { ReindexEmbeddingUnavailableError } from "./reindex";
import { QueryEmbeddingUnavailableError } from "./search-shared";

// Stub fetch so the installed SDK constructs the error, including its retry wrapper.

const SENT_TEXT = "SENT-TEXT-MARKER a resume paragraph that must never reach a log";
const PROVIDER_WORDING = "PROVIDER-WORDING-MARKER the provider's own sentence";
const PROVIDER_URL = "https://api.openai.com/v1/embeddings";

/** The provider's error body, as the embeddings endpoint writes it. */
function providerBody(code: string | null): string {
  return JSON.stringify({
    error: { message: PROVIDER_WORDING, type: "invalid_request_error", param: null, code },
  });
}

function stubProvider(respond: () => Response | Promise<Response>): ReturnType<typeof vi.fn> {
  const fetchSpy = vi.fn(async () => respond());
  vi.stubEnv("OPENAI_API_KEY", "sk-test");
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

async function failureOf(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => {
      throw new Error("expected the embedding call to fail");
    },
    (thrown: unknown) => thrown,
  );
}

/** Drive a call the SDK retries through its backoff on the fake clock. */
async function failureAfterRetries(): Promise<unknown> {
  vi.useFakeTimers();
  const settled = failureOf(embedTexts([SENT_TEXT]));
  await vi.runAllTimersAsync();
  return settled;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("embeddingFailureCause — failures the SDK builds from a provider answer", () => {
  it("a keyless deployment is key_missing", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const failure = await failureOf(embedTexts([SENT_TEXT]));
    expect(failure).toBeInstanceOf(EmbeddingUnavailableError);
    expect(embeddingFailureCause(failure)).toBe("key_missing");
  });

  it("status 401 with code invalid_api_key is provider_401_invalid_api_key, thrown unwrapped", async () => {
    const fetchSpy = stubProvider(
      () => new Response(providerBody("invalid_api_key"), { status: 401 }),
    );
    const failure = await failureOf(embedTexts([SENT_TEXT]));
    // The SDK does not retry a 401, so the caller sees the call error itself.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(APICallError.isInstance(failure)).toBe(true);
    expect(embeddingFailureCause(failure)).toBe("provider_401_invalid_api_key");
  });

  it("status 429 with code insufficient_quota, wrapped after the retries, is read by its last attempt", async () => {
    const fetchSpy = stubProvider(
      () => new Response(providerBody("insufficient_quota"), { status: 429 }),
    );
    const failure = await failureAfterRetries();
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(1);
    expect(RetryError.isInstance(failure)).toBe(true);
    expect(embeddingFailureCause(failure)).toBe("provider_429_insufficient_quota");
  });

  it("the last attempt names the wrapped failure, not an earlier one", async () => {
    let attempt = 0;
    stubProvider(() => {
      attempt += 1;
      return attempt === 1
        ? new Response(providerBody("rate_limit_exceeded"), { status: 429 })
        : new Response(providerBody("invalid_api_key"), { status: 401 });
    });
    const failure = await failureAfterRetries();
    expect(RetryError.isInstance(failure)).toBe(true);
    expect(embeddingFailureCause(failure)).toBe("provider_401_invalid_api_key");
  });

  it("status 500 with a code outside the named four is provider_500 — the code is dropped", async () => {
    stubProvider(() => new Response(providerBody("PROVIDER-CHOSEN-CODE"), { status: 500 }));
    const failure = await failureAfterRetries();
    expect(embeddingFailureCause(failure)).toBe("provider_500");
  });

  it.each([
    ["an empty body", ""],
    ["a body that is not JSON", "<html>bad gateway</html>"],
    ["a body with no code", providerBody(null)],
  ])("status 404 with %s is provider_404", async (_label, body) => {
    stubProvider(() => new Response(body, { status: 404 }));
    const failure = await failureOf(embedTexts([SENT_TEXT]));
    expect(embeddingFailureCause(failure)).toBe("provider_404");
  });

  it("a success status with a body that is no embeddings response is degraded_response", async () => {
    const fetchSpy = stubProvider(
      () =>
        new Response(JSON.stringify({ unexpected: PROVIDER_WORDING }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const failure = await failureOf(embedTexts([SENT_TEXT]));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(APICallError.isInstance(failure) && failure.statusCode).toBe(200);
    expect(embeddingFailureCause(failure)).toBe("degraded_response");
  });

  it("a connection that cannot be made is provider_unreachable", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
      }),
    );
    const failure = await failureAfterRetries();
    expect(RetryError.isInstance(failure)).toBe(true);
    expect(embeddingFailureCause(failure)).toBe("provider_unreachable");
  });

  it("a provider that stays silent past the caller's time limit is timeout, after one request", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const fetchSpy = vi.fn(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const failure = await failureOf(
      embedTexts([SENT_TEXT], { abortSignal: AbortSignal.timeout(20) }),
    );
    expect(embeddingFailureCause(failure)).toBe("timeout");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(new QueryEmbeddingUnavailableError(failure).message).toBe(
      "query embedding unavailable (timeout) — free-word search cannot run",
    );
  });

  it("a limit that passes while the SDK pauses before a retry is timeout too, after one request", async () => {
    const fetchSpy = stubProvider(() => new Response(providerBody(null), { status: 500 }));
    const failure = await failureOf(
      embedTexts([SENT_TEXT], { abortSignal: AbortSignal.timeout(50) }),
    );
    expect(embeddingFailureCause(failure)).toBe("timeout");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("embeddingFailureCause — the remaining words", () => {
  it("a degraded response is degraded_response", () => {
    expect(embeddingFailureCause(new DegradedEmbeddingResponseError("wrong count"))).toBe(
      "degraded_response",
    );
  });

  it.each([
    ["a string", "provider_401_invalid_api_key"],
    ["undefined", undefined],
    ["null", null],
    ["a plain Error", new Error("provider_401")],
    ["a status outside HTTP", callError({ statusCode: 1000 })],
    ["a fractional status", callError({ statusCode: 401.5 })],
  ])("%s is unknown", (_label, value) => {
    expect(embeddingFailureCause(value)).toBe("unknown");
  });

  it("a named code is read only as the provider's error code, never from another field", () => {
    expect(
      embeddingFailureCause(
        callError({ statusCode: 400, data: { error: { type: "invalid_api_key", code: 7 } } }),
      ),
    ).toBe("provider_400");
    expect(
      embeddingFailureCause(callError({ statusCode: 400, data: { code: "invalid_api_key" } })),
    ).toBe("provider_400");
  });

  it("every value maps into the closed vocabulary", () => {
    const callErrors = fc
      .record({
        statusCode: fc.option(
          fc.oneof(fc.integer({ min: 0, max: 700 }), fc.integer(), fc.double()),
          { nil: undefined },
        ),
        data: fc.oneof(
          fc.anything(),
          fc.record({ error: fc.record({ code: fc.anything() }) }),
          fc.record({
            error: fc.record({
              code: fc.constantFrom(
                "invalid_api_key",
                "insufficient_quota",
                "rate_limit_exceeded",
                "model_not_found",
              ),
            }),
          }),
        ),
      })
      .map(callError);
    const failures = fc.oneof(
      fc.anything(),
      callErrors,
      fc.constant(new EmbeddingUnavailableError()),
      fc.constant(new DegradedEmbeddingResponseError("degraded")),
      fc.constant(new DOMException("the limit passed", "TimeoutError")),
    );
    const wrapped = fc
      .array(failures, { minLength: 1, maxLength: 3 })
      .map((errors) => new RetryError({ message: "failed", reason: "maxRetriesExceeded", errors }));
    fc.assert(
      fc.property(fc.oneof(failures, wrapped), (value) => {
        expect(embeddingFailureCause(value)).toMatch(EMBEDDING_FAILURE_CAUSE_PATTERN);
      }),
    );
  });

  it("a value that cannot be read is unknown, never a throw", () => {
    const hostile = new Proxy(
      {},
      {
        has: () => {
          throw new Error("unreadable");
        },
        get: () => {
          throw new Error("unreadable");
        },
      },
    );
    expect(embeddingFailureCause(hostile)).toBe("unknown");
    const unreadableStatus = callError({});
    Object.defineProperty(unreadableStatus, "statusCode", {
      get: () => {
        throw new Error("unreadable");
      },
    });
    expect(embeddingFailureCause(unreadableStatus)).toBe("unknown");
    expect(() => new ReindexEmbeddingUnavailableError(hostile)).not.toThrow();
    expect(() => new QueryEmbeddingUnavailableError(hostile)).not.toThrow();
  });

  it("the pattern admits the vocabulary and nothing a provider could choose", () => {
    for (const word of [
      "key_missing",
      "provider_unreachable",
      "timeout",
      "degraded_response",
      "unknown",
      "provider_401",
      "provider_429_insufficient_quota",
    ]) {
      expect(word).toMatch(EMBEDDING_FAILURE_CAUSE_PATTERN);
    }
    for (const word of [
      "provider_",
      "provider_40",
      "provider_401_other",
      "provider_700",
      "provider_200",
      "",
    ]) {
      expect(word).not.toMatch(EMBEDDING_FAILURE_CAUSE_PATTERN);
    }
  });
});

describe("the typed unavailability errors carry the word and nothing else of the cause", () => {
  it.each([
    [
      "re-index",
      (cause: unknown) => new ReindexEmbeddingUnavailableError(cause),
      "re-index embedding unavailable (provider_401_invalid_api_key) — owner chunks cannot be updated",
    ],
    [
      "query",
      (cause: unknown) => new QueryEmbeddingUnavailableError(cause),
      "query embedding unavailable (provider_401_invalid_api_key) — free-word search cannot run",
    ],
  ])("%s: the SDK's 401 becomes one word in the message", async (_label, wrap, message) => {
    stubProvider(() => new Response(providerBody("invalid_api_key"), { status: 401 }));
    const cause = await failureOf(embedTexts([SENT_TEXT]));
    // The cause really holds what must stay out: the premise of the pin below.
    expect(APICallError.isInstance(cause) && cause.message).toBe(PROVIDER_WORDING);
    expect(APICallError.isInstance(cause) && cause.url).toBe(PROVIDER_URL);
    expect(JSON.stringify(APICallError.isInstance(cause) && cause.requestBodyValues)).toContain(
      SENT_TEXT,
    );

    const error = wrap(cause);
    expect(error.message).toBe(message);
    expect(error.cause).toBe(cause);
    // Graphile Worker writes `message` and `stack` to the log, `message` to `last_error`.
    for (const written of [error.message, error.stack ?? ""]) {
      expect(written).not.toContain("MARKER");
      expect(written).not.toContain("http");
    }
  });
});

function callError(fields: { statusCode?: unknown; data?: unknown }): APICallError {
  return new APICallError({
    message: PROVIDER_WORDING,
    url: PROVIDER_URL,
    requestBodyValues: { input: [SENT_TEXT] },
    // The classifier reads these two defensively, so the property feeds it values the type forbids.
    statusCode: fields.statusCode as number | undefined,
    data: fields.data,
  });
}
