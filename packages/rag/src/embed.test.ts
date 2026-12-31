import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EmbeddingUnavailableError,
  embeddingConfigured,
  embedTexts,
  QUERY_EMBEDDING_FAILED_LOG,
} from "./embed";

// The Docker example leaves the key empty. That must behave like an unset key.

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("embeddingConfigured", () => {
  it("AC1 — false for an unset key and for the empty string; true for a value", () => {
    expect(embeddingConfigured({})).toBe(false);
    expect(embeddingConfigured({ OPENAI_API_KEY: undefined })).toBe(false);
    expect(embeddingConfigured({ OPENAI_API_KEY: "" })).toBe(false);
    expect(embeddingConfigured({ OPENAI_API_KEY: "sk-test" })).toBe(true);
  });

  it("AC1 — reads process.env when called bare", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    expect(embeddingConfigured()).toBe(true);
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(embeddingConfigured()).toBe(false);
  });
});

describe("embedTexts on a keyless deployment", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn(() => {
      throw new Error("embedTexts must not reach the network without a key");
    });
    vi.stubGlobal("fetch", fetchSpy);
  });

  it.each([
    ["unset", undefined],
    ["empty string", ""],
  ])(
    "AC2 — with the key %s, rejects with EmbeddingUnavailableError and never calls fetch",
    async (_label, value) => {
      vi.stubEnv("OPENAI_API_KEY", value);
      const attempt = embedTexts(["backend developer"]);
      await expect(attempt).rejects.toBeInstanceOf(EmbeddingUnavailableError);
      await expect(attempt).rejects.toMatchObject({
        name: "EmbeddingUnavailableError",
        message: expect.stringContaining("OPENAI_API_KEY is not set"),
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["unset", undefined],
    ["empty string", ""],
  ])(
    "AC2 — with the key %s, an empty input returns [] without a key and without fetch",
    async (_label, value) => {
      vi.stubEnv("OPENAI_API_KEY", value);
      await expect(embedTexts([])).resolves.toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("the error carries no cause — nothing was attempted", () => {
    const error = new EmbeddingUnavailableError();
    expect(error).toBeInstanceOf(Error);
    expect(error.cause).toBeUndefined();
  });
});

describe("embedTexts with a signal", () => {
  it("ends the one request when the signal fires and sends no further attempt", async () => {
    // A provider that accepts the request and never answers: the request
    // ends only when the signal it was sent with fires.
    const fetchSpy = vi.fn(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubGlobal("fetch", fetchSpy);
    const controller = new AbortController();
    let settled = false;
    const attempt = embedTexts(["backend developer"], { abortSignal: controller.signal }).finally(
      () => {
        settled = true;
      },
    );
    attempt.catch(() => {});
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);

    const reason = new DOMException("the limit passed", "TimeoutError");
    controller.abort(reason);

    await expect(attempt).rejects.toBe(reason);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // The request itself was ended, not left running behind the rejection.
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});

describe("embedTexts — the log line of a failed query embedding", () => {
  // Every part of a failure that must stay out of the log carries this marker:
  // the text sent, the key and the provider's own sentence.
  const MARKER = "MUST-NOT-REACH-THE-LOG";
  const SENT_TEXT = `${MARKER} the words a person searched for`;
  const KEY = `sk-${MARKER}`;
  const CONSOLE_METHODS = ["debug", "error", "info", "log", "trace", "warn"] as const;

  type ConsoleSpies = Record<(typeof CONSOLE_METHODS)[number], ReturnType<typeof vi.fn>>;

  /** Silence and record every console method, so a line on any of them is seen. */
  function spyOnConsole(): ConsoleSpies {
    const spies = {} as ConsoleSpies;
    for (const method of CONSOLE_METHODS) {
      const spy = vi.fn();
      vi.spyOn(console, method).mockImplementation(spy);
      spies[method] = spy;
    }
    return spies;
  }

  /**
   * Everything any console method was handed, as one string. `inspect` reads
   * an error's message, stack and chained causes, which `JSON.stringify` drops.
   */
  function everythingWritten(spies: ConsoleSpies): string {
    return inspect(
      CONSOLE_METHODS.map((method) => spies[method].mock.calls),
      {
        depth: Infinity,
        maxArrayLength: Infinity,
        maxStringLength: Infinity,
        breakLength: Infinity,
      },
    );
  }

  /** What {@link everythingWritten} reads when nothing was written. */
  const NOTHING_WRITTEN = inspect(CONSOLE_METHODS.map(() => []));

  /** The provider's refusal of the key, in whose sentence the key is quoted. */
  function refusedKey(): Response {
    return new Response(
      JSON.stringify({
        error: {
          message: `Incorrect API key provided: ${KEY}`,
          type: "invalid_request_error",
          param: null,
          code: "invalid_api_key",
        },
      }),
      { status: 401 },
    );
  }

  /** A provider that accepts the request and answers only when its signal fires. */
  function providerThatNeverAnswers(): ReturnType<typeof vi.fn> {
    return vi.fn(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
  }

  it("a time limit that passes writes exactly one line, with the cause timeout", async () => {
    const spies = spyOnConsole();
    vi.stubEnv("OPENAI_API_KEY", KEY);
    vi.stubGlobal("fetch", providerThatNeverAnswers());

    await expect(
      embedTexts([SENT_TEXT], { abortSignal: AbortSignal.timeout(20) }),
    ).rejects.toMatchObject({ name: "TimeoutError" });

    expect(QUERY_EMBEDDING_FAILED_LOG).toBe("query_embedding_failed");
    expect(spies.warn.mock.calls).toEqual([["query_embedding_failed", { cause: "timeout" }]]);
    expect(everythingWritten(spies)).not.toContain(MARKER);
  });

  it("a provider that refuses the key writes one line with the provider's status and code", async () => {
    const spies = spyOnConsole();
    const fetchSpy = vi.fn(async () => refusedKey());
    vi.stubEnv("OPENAI_API_KEY", KEY);
    vi.stubGlobal("fetch", fetchSpy);

    await expect(
      embedTexts([SENT_TEXT], { abortSignal: new AbortController().signal }),
    ).rejects.toMatchObject({ statusCode: 401 });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls).toEqual([
      ["query_embedding_failed", { cause: "provider_401_invalid_api_key" }],
    ]);
    expect(everythingWritten(spies)).not.toContain(MARKER);
  });

  it("a deployment without a key writes one line with key_missing and sends nothing", async () => {
    const spies = spyOnConsole();
    const fetchSpy = vi.fn(async () => refusedKey());
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubGlobal("fetch", fetchSpy);

    await expect(
      embedTexts([SENT_TEXT], { abortSignal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(EmbeddingUnavailableError);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(spies.warn.mock.calls).toEqual([["query_embedding_failed", { cause: "key_missing" }]]);
    expect(everythingWritten(spies)).not.toContain(MARKER);
  });

  it("a call the SDK tried several times writes one line, not one per attempt", async () => {
    const spies = spyOnConsole();
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubEnv("OPENAI_API_KEY", KEY);
    vi.stubGlobal("fetch", fetchSpy);
    vi.useFakeTimers();

    const attempt = embedTexts([SENT_TEXT], { abortSignal: new AbortController().signal });
    const settled = expect(attempt).rejects.toBeDefined();
    await vi.runAllTimersAsync();
    await settled;

    expect(fetchSpy.mock.calls.length).toBeGreaterThan(1);
    expect(spies.warn.mock.calls).toEqual([["query_embedding_failed", { cause: "provider_500" }]]);
    expect(everythingWritten(spies)).not.toContain(MARKER);
  });

  it("a limit that passes while the SDK pauses before a retry writes timeout, not the provider's status", async () => {
    // The provider answers 500 at once, so the limit passes in the SDK's
    // pause before its second attempt (about two seconds), on the real clock.
    const spies = spyOnConsole();
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubEnv("OPENAI_API_KEY", KEY);
    vi.stubGlobal("fetch", fetchSpy);

    await expect(
      embedTexts([SENT_TEXT], { abortSignal: AbortSignal.timeout(300) }),
    ).rejects.toMatchObject({ name: "TimeoutError" });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls).toEqual([["query_embedding_failed", { cause: "timeout" }]]);
    expect(everythingWritten(spies)).not.toContain(MARKER);
  });

  it("a call that was handed no signal writes no line, whatever fails", async () => {
    const spies = spyOnConsole();
    vi.stubEnv("OPENAI_API_KEY", KEY);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => refusedKey()),
    );

    await expect(embedTexts([SENT_TEXT])).rejects.toMatchObject({ statusCode: 401 });
    vi.stubEnv("OPENAI_API_KEY", "");
    await expect(embedTexts([SENT_TEXT])).rejects.toBeInstanceOf(EmbeddingUnavailableError);

    expect(everythingWritten(spies)).toBe(NOTHING_WRITTEN);
  });

  it("a log that cannot be written leaves the caller the provider's failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("the log is closed");
    });
    vi.stubEnv("OPENAI_API_KEY", KEY);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => refusedKey()),
    );

    await expect(
      embedTexts([SENT_TEXT], { abortSignal: new AbortController().signal }),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a call that succeeds, and a call with no texts, writes no line", async () => {
    const spies = spyOnConsole();
    const vector = Array.from({ length: 1536 }, () => 0.5);
    vi.stubEnv("OPENAI_API_KEY", KEY);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              object: "list",
              data: [{ object: "embedding", index: 0, embedding: vector }],
              model: "text-embedding-3-large",
              usage: { prompt_tokens: 1, total_tokens: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const { signal } = new AbortController();

    await expect(embedTexts([SENT_TEXT], { abortSignal: signal })).resolves.toEqual([vector]);
    await expect(embedTexts([], { abortSignal: signal })).resolves.toEqual([]);

    expect(everythingWritten(spies)).toBe(NOTHING_WRITTEN);
  });
});
