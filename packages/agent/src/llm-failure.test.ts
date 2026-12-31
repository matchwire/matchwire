import { PROVIDER_FAILURE_PATTERN } from "@matchwire/observability/provider-failure";
import { APICallError, NoObjectGeneratedError, RetryError } from "ai";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  isNonTransientLlmFailure,
  isTimeoutError,
  llmFailureReason,
  providerFailureWord,
  providerRejectionDetail,
} from "./llm-failure";

const apiCallError = (overrides: {
  statusCode: number;
  isRetryable: boolean;
  message: string;
  cause?: unknown;
}) =>
  new APICallError({
    message: overrides.message,
    url: "https://api.anthropic.com/v1/messages",
    requestBodyValues: {},
    statusCode: overrides.statusCode,
    isRetryable: overrides.isRetryable,
    cause: overrides.cause,
  });

describe("llmFailureReason", () => {
  it("classifies a non-retryable provider refusal as the alerting band", () => {
    // The outage this vocabulary exists for: a schema whose compiled grammar the provider will not accept
    // fails every call, in every environment, until the schema changes.
    const error = apiCallError({
      statusCode: 400,
      isRetryable: false,
      message: "The compiled grammar is too large",
    });
    expect(llmFailureReason(error)).toBe("provider_rejected");
    expect(isNonTransientLlmFailure(llmFailureReason(error))).toBe(true);
  });

  it("reads a failure the SDK wrapped after retrying by its last attempt", () => {
    const overload = apiCallError({ statusCode: 529, isRetryable: true, message: "Overloaded" });
    const refusal = apiCallError({ statusCode: 401, isRetryable: false, message: "invalid key" });
    // An overload retried into a refusal: the SDK stops at the attempt no retry helps.
    const refused = new RetryError({
      message: "gave up",
      reason: "errorNotRetryable",
      errors: [overload, refusal],
    });
    expect(llmFailureReason(refused)).toBe("provider_rejected");
    // Retries used up on overload alone stay weather.
    const exhausted = new RetryError({
      message: "gave up",
      reason: "maxRetriesExceeded",
      errors: [overload, overload, overload],
    });
    expect(llmFailureReason(exhausted)).toBe("model_error");
  });

  it("keeps a retryable provider failure transient — overload is weather, not a defect", () => {
    const error = apiCallError({ statusCode: 529, isRetryable: true, message: "Overloaded" });
    expect(llmFailureReason(error)).toBe("model_error");
    expect(isNonTransientLlmFailure(llmFailureReason(error))).toBe(false);
  });

  it("reads a timeout ahead of the provider verdict, however deeply it is wrapped", () => {
    const abort = Object.assign(new Error("aborted"), { name: "TimeoutError" });
    expect(llmFailureReason(abort)).toBe("timeout");
    expect(llmFailureReason(new Error("wrapped", { cause: abort }))).toBe("timeout");
    expect(llmFailureReason(new AggregateError([abort], "retries"))).toBe("timeout");
    // An aborted call can surface as an APICallError too; the timeout reading wins.
    expect(
      llmFailureReason(
        apiCallError({ statusCode: 400, isRetryable: false, message: "aborted", cause: abort }),
      ),
    ).toBe("timeout");
  });

  it("classifies an unparseable model answer as the model-quality band", () => {
    const error = new NoObjectGeneratedError({
      message: "no object generated",
      response: { id: "res-1", timestamp: new Date(0), modelId: "test" },
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        inputTokenDetails: {
          noCacheTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        outputTokenDetails: { textTokens: 1, reasoningTokens: 0 },
      },
      finishReason: "stop",
    });
    expect(llmFailureReason(error)).toBe("invalid_model_output");
    expect(isNonTransientLlmFailure(llmFailureReason(error))).toBe(false);
  });

  it("falls back to the transient band for anything unclassified", () => {
    expect(llmFailureReason(new Error("socket hang up"))).toBe("model_error");
    expect(llmFailureReason("not an error")).toBe("model_error");
  });

  it("bounds the cause walk so a cyclic chain cannot hang the seam", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(isTimeoutError(a)).toBe(false);
  });
});

describe("providerRejectionDetail", () => {
  // One marker per field of the SDK's error a log line could be built from. Built by hand: no provider is
  // called.
  const MARKERS = [
    "MARK-WORDING-4d1c",
    "MARK-URL-9e27",
    "MARK-SENT-b630",
    "MARK-HEADER-51fa",
    "MARK-BODY-c08d",
    "MARK-DATA-7a92",
  ] as const;
  const [wording, url, sent, header, body, data] = MARKERS;
  const refusal = (statusCode: unknown, message = `invalid x-api-key ${wording}`) =>
    new APICallError({
      message,
      url: `https://provider.invalid/v1/messages?trace=${url}`,
      requestBodyValues: { prompt: sent },
      // The SDK types the status as a number; a provider-side surprise is what the reading guards against.
      statusCode: statusCode as number | undefined,
      responseHeaders: { "request-id": header },
      responseBody: JSON.stringify({ error: { message: body } }),
      isRetryable: false,
      data: { error: { message: data } },
    });
  const markersIn = (text: string) => MARKERS.filter((marker) => text.includes(marker));

  it("keeps the provider's wording for a 400 — the reason a schema is refused lives nowhere else", () => {
    expect(providerRejectionDetail(refusal(400, "The compiled grammar is too large"))).toBe(
      "The compiled grammar is too large",
    );
  });

  it.each([401, 403, 404, 402, 413, 422, 100, 599])(
    "names a %i by its status alone, with nothing the provider wrote",
    (status) => {
      const detail = providerRejectionDetail(refusal(status));
      expect(detail).toBe(`provider_${status}`);
      expect(markersIn(detail)).toEqual([]);
    },
  );

  it.each([
    ["no status", undefined],
    ["a status below the HTTP range", 99],
    ["a status above the HTTP range", 600],
    ["a fractional status", 400.5],
    ["a status that is not a number", "400"],
    ["NaN", Number.NaN],
  ])("names a refusal with %s `provider_rejected`", (_label, status) => {
    const detail = providerRejectionDetail(refusal(status));
    expect(detail).toBe("provider_rejected");
    expect(markersIn(detail)).toEqual([]);
  });

  it("names a value that is not the SDK's call error `provider_rejected`, and never throws", () => {
    const refuses = (): never => {
      throw new Error(wording);
    };
    for (const value of [
      new Error(wording),
      wording,
      undefined,
      null,
      { statusCode: 400, message: wording },
      new Proxy({}, { has: refuses }),
      new Proxy(refusal(400), { get: refuses }),
    ]) {
      expect(providerRejectionDetail(value)).toBe("provider_rejected");
    }
  });
});

describe("providerFailureWord", () => {
  // One marker per field of the SDK's error a word could be built from. Built by hand: no provider is
  // called.
  const MARKERS = [
    "MARK-WORDING-2b7e",
    "MARK-URL-83c1",
    "MARK-SENT-f04a",
    "MARK-HEADER-6d95",
    "MARK-BODY-a1e3",
    "MARK-DATA-5c48",
  ] as const;
  const [wording, url, sent, header, body, data] = MARKERS;
  const failed = (statusCode: unknown, overrides: { cause?: unknown; message?: string } = {}) =>
    new APICallError({
      message: overrides.message ?? `invalid x-api-key ${wording}`,
      url: `https://provider.invalid/v1/messages?trace=${url}`,
      requestBodyValues: { prompt: sent },
      // The SDK types the status as a number; a provider-side surprise is what the reading guards against.
      statusCode: statusCode as number | undefined,
      responseHeaders: { "request-id": header },
      responseBody: JSON.stringify({ error: { message: body } }),
      isRetryable: false,
      data: { error: { message: data } },
      cause: overrides.cause,
    });
  const afterRetries = (errors: unknown[]) =>
    new RetryError({ message: `gave up ${wording}`, reason: "maxRetriesExceeded", errors });
  const timeout = Object.assign(new Error("aborted"), { name: "TimeoutError" });

  it.each([401, 400, 429, 500, 529, 100, 302, 599])(
    "names an answer with status %i `provider_<status>`",
    (status) => {
      expect(providerFailureWord(failed(status))).toBe(`provider_${status}`);
    },
  );

  it("names a call that failed without a status `provider_unreachable`", () => {
    expect(providerFailureWord(failed(undefined))).toBe("provider_unreachable");
  });

  it.each([200, 204, 299])("names a %i the SDK could not read `degraded_response`", (status) => {
    expect(providerFailureWord(failed(status))).toBe("degraded_response");
  });

  it("reads a failure the SDK gave up retrying by its last attempt", () => {
    expect(providerFailureWord(afterRetries([failed(500), failed(429)]))).toBe("provider_429");
    expect(providerFailureWord(afterRetries([failed(429), failed(undefined)]))).toBe(
      "provider_unreachable",
    );
    expect(providerFailureWord(afterRetries([failed(429), new Error(wording)]))).toBeUndefined();
  });

  it.each([
    ["a timeout", timeout],
    ["a timeout the SDK surfaced as a call error", failed(400, { cause: timeout })],
    ["an error that is not the SDK's call error", new Error(wording)],
    ["a string", wording],
    ["undefined", undefined],
    ["null", null],
    ["a look-alike object", { statusCode: 401, message: wording }],
    ["a status below the HTTP range", failed(99)],
    ["a status above the HTTP range", failed(600)],
    ["a fractional status", failed(400.5)],
    ["a status that is not a number", failed("401")],
    ["NaN", failed(Number.NaN)],
    ["a null status", failed(null)],
  ])("has no word for %s", (_label, value) => {
    expect(providerFailureWord(value)).toBeUndefined();
  });

  it("never throws, and answers only with a word of the closed vocabulary", () => {
    const refuses = (): never => {
      throw new Error(wording);
    };
    expect(providerFailureWord(new Proxy({}, { has: refuses }))).toBeUndefined();
    expect(providerFailureWord(new Proxy(failed(401), { get: refuses }))).toBeUndefined();

    const text = fc.oneof(fc.string(), fc.constantFrom(...MARKERS));
    const status = fc.oneof(
      fc.integer({ min: -1000, max: 1000 }),
      fc.double(),
      text,
      fc.constantFrom(undefined, null),
    );
    const callError = fc
      .tuple(status, text)
      .map(([statusCode, message]) => failed(statusCode, { message }));
    const value = fc.oneof(
      callError,
      fc.array(fc.oneof(callError, fc.anything()), { maxLength: 3 }).map(afterRetries),
      fc.anything(),
    );
    fc.assert(
      fc.property(value, (thrown) => {
        const word = providerFailureWord(thrown);
        expect(word === undefined || PROVIDER_FAILURE_PATTERN.test(word)).toBe(true);
      }),
    );
  });
});
