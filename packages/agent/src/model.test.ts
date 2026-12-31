import {
  recordProviderFailure,
  reportProviderRefusal,
} from "@matchwire/observability/provider-failure";
import { APICallError, generateText, RetryError } from "ai";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { llmFailureReason } from "./llm-failure";
import { MODEL_CALL_FAILED_LOG, type ModelRole, modelFor, modelIdFor } from "./model";

// Stand for what a provider can write into an answer, and for the key; none has a key's shape.
const MARKS = {
  wording: "MARK-WORDING-71ce",
  quoted: "MARK-QUOTED-0a3f",
  sentQuote: "MARK-SENTQUOTE-d582",
  header: "MARK-HEADER-9b14",
  body: "MARK-BODY-e6a7",
} as const;

/**
 * The provider these tests call: a server on 127.0.0.1, put in place BEFORE the
 * imports above run. The provider module reads where to send requests once,
 * when it is loaded, so this block is hoisted above every import; and from
 * here on a request to any other host is refused and counted, never sent.
 */
const wire = await vi.hoisted(async () => {
  const { createServer } = await import("node:http");
  const state = {
    answer: 200 as 200 | 400 | 401 | 429 | "unreadable" | "drop" | "429-then-401",
    hits: [] as string[],
    refusedElsewhere: 0,
    close: async () => {},
  };
  const send = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.hostname !== "127.0.0.1") {
      state.refusedElsewhere += 1;
      return Promise.reject(new Error("a request to a host other than 127.0.0.1 was refused"));
    }
    return send(input, init);
  };
  const refusal = (type: string) =>
    JSON.stringify({
      type: "error",
      error: {
        type,
        message: `MARK-WORDING-71ce; key MARK-QUOTED-0a3f; you sent MARK-SENTQUOTE-d582`,
      },
    });
  const server = createServer((request, response) => {
    let sent = "";
    request.on("data", (chunk) => {
      sent += chunk;
    });
    request.on("end", () => {
      state.hits.push(sent);
      const answer = (status: number, text: string, headers: Record<string, string> = {}) =>
        response
          .writeHead(status, {
            "content-type": "application/json",
            "x-mark": "MARK-HEADER-9b14",
            ...headers,
          })
          .end(text);
      if (state.answer === 401 || (state.answer === "429-then-401" && state.hits.length > 1))
        return answer(401, refusal("authentication_error"));
      if (state.answer === "429-then-401")
        return answer(429, refusal("rate_limit_error"), { "retry-after-ms": "1" });
      if (state.answer === 400) return answer(400, refusal("invalid_request_error"));
      if (state.answer === "drop") return void request.socket.destroy();
      // The SDK waits this long before its next attempt instead of its own seconds.
      if (state.answer === 429)
        return answer(429, refusal("rate_limit_error"), { "retry-after-ms": "1" });
      if (state.answer === "unreadable")
        return answer(200, JSON.stringify({ unexpected: "MARK-BODY-e6a7" }));
      return answer(
        200,
        JSON.stringify({
          id: "msg_probe",
          type: "message",
          role: "assistant",
          model: "probe",
          content: [{ type: "text", text: "probe-answer" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
  process.env.ANTHROPIC_API_KEY = "fake-MARK-QUOTED-0a3f";
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
});

vi.mock(import("@matchwire/observability/provider-failure"), async (importOriginal) => ({
  ...(await importOriginal()),
  recordProviderFailure: vi.fn(),
  reportProviderRefusal: vi.fn(),
}));

afterAll(() => wire.close());

const ENV_KEYS = ["MW_MODEL_FAST", "MW_MODEL_REASONING"];

describe("modelIdFor", () => {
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

  it("maps each role to its built-in default", () => {
    expect(modelIdFor("fast")).toBe("claude-haiku-4-5-20251001");
    expect(modelIdFor("reasoning")).toBe("claude-opus-5");
  });

  it("prefers the per-role override env var", () => {
    process.env.MW_MODEL_REASONING = "claude-custom-x";
    expect(modelIdFor("reasoning")).toBe("claude-custom-x");
    expect(modelIdFor("fast")).toBe("claude-haiku-4-5-20251001");
  });
});

describe("modelFor — an attempt the provider failed names the provider's answer", () => {
  const ROLES = ["fast", "reasoning"] as const satisfies readonly ModelRole[];
  const written = vi.mocked(recordProviderFailure);
  const reported = vi.mocked(reportProviderRefusal);
  let warn: MockInstance<typeof console.warn>;

  beforeEach(() => {
    wire.hits.length = 0;
    written.mockClear();
    reported.mockClear();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    const said = JSON.stringify([warn.mock.calls, written.mock.calls, reported.mock.calls]);
    warn.mockRestore();
    // Every request these tests made went to the server above.
    expect(wire.refusedElsewhere).toBe(0);
    // Nothing a provider wrote, and nothing of the key, is in a line or a word.
    expect(Object.values(MARKS).filter((mark) => said.includes(mark))).toEqual([]);
  });

  const call = (role: ModelRole, abortSignal?: AbortSignal) =>
    generateText({ model: modelFor(role), prompt: "probe-prompt", abortSignal }).then(
      (result) => ({ text: result.text, thrown: undefined }),
      (thrown: unknown) => ({ text: undefined, thrown }),
    );

  it.each(ROLES)(
    "%s: a 401 is one word, one line and one report, and the caller gets the SDK's own error",
    async (role) => {
      wire.answer = 401;
      const { thrown } = await call(role);

      expect(wire.hits).toHaveLength(1);
      expect(written.mock.calls).toEqual([["provider_401"]]);
      expect(reported.mock.calls).toEqual([["provider_401", role]]);
      expect(warn.mock.calls).toEqual([[MODEL_CALL_FAILED_LOG, { cause: "provider_401", role }]]);
      // The provider's own wording is still the caller's to read: the error is not replaced.
      expect(APICallError.isInstance(thrown) && thrown.statusCode).toBe(401);
      expect((thrown as Error).message).toContain(MARKS.wording);
    },
  );

  it("a 400 is reported by its word and the role", async () => {
    wire.answer = 400;
    const { thrown } = await call("reasoning");

    expect(wire.hits).toHaveLength(1);
    expect(reported.mock.calls).toEqual([["provider_400", "reasoning"]]);
    expect(APICallError.isInstance(thrown) && thrown.statusCode).toBe(400);
  });

  it("a 429 tried three times is three words and three lines, and no report", async () => {
    wire.answer = 429;
    const { thrown } = await call("reasoning");

    expect(wire.hits).toHaveLength(3);
    expect(written.mock.calls).toEqual([["provider_429"], ["provider_429"], ["provider_429"]]);
    expect(warn.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [
        MODEL_CALL_FAILED_LOG,
        { cause: "provider_429", role: "reasoning" },
      ]),
    );
    expect(reported).not.toHaveBeenCalled();
    expect(RetryError.isInstance(thrown)).toBe(true);
  });

  it("a 429 retried into a 401 is reported once, and the caller reads the refusal", async () => {
    wire.answer = "429-then-401";
    const { thrown } = await call("reasoning");

    expect(wire.hits).toHaveLength(2);
    expect(written.mock.calls).toEqual([["provider_429"], ["provider_401"]]);
    expect(reported.mock.calls).toEqual([["provider_401", "reasoning"]]);
    // The SDK wraps the refused attempt; a seam that classifies what it caught reads the refusal.
    expect(RetryError.isInstance(thrown)).toBe(true);
    expect(llmFailureReason(thrown)).toBe("provider_rejected");
  });

  it("a dropped connection is `provider_unreachable`, and no report", async () => {
    wire.answer = "drop";
    // One attempt: the SDK's own backoff between three would take seconds.
    const thrown = await generateText({
      model: modelFor("reasoning"),
      prompt: "probe",
      maxRetries: 0,
    })
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(wire.hits).toHaveLength(1);
    expect(written.mock.calls).toEqual([["provider_unreachable"]]);
    expect(reported).not.toHaveBeenCalled();
    expect(APICallError.isInstance(thrown) && thrown.isRetryable).toBe(true);
  });

  it("the caller gets the provider's failure when the line cannot be written", async () => {
    wire.answer = 401;
    warn.mockImplementation(() => {
      throw new Error("the log is closed");
    });
    const { thrown } = await call("fast");

    expect(reported.mock.calls).toEqual([["provider_401", "fast"]]);
    expect(APICallError.isInstance(thrown) && thrown.statusCode).toBe(401);
  });

  it("a success status the SDK cannot read is `degraded_response`", async () => {
    wire.answer = "unreadable";
    await call("fast");

    expect(wire.hits).toHaveLength(1);
    expect(written.mock.calls).toEqual([["degraded_response"]]);
    // The SDK does not retry it, so it is reported as a refusal is.
    expect(reported.mock.calls).toEqual([["degraded_response", "fast"]]);
    expect(warn.mock.calls).toEqual([
      [MODEL_CALL_FAILED_LOG, { cause: "degraded_response", role: "fast" }],
    ]);
  });

  it.each(ROLES)(
    "%s: an answered call writes nothing, and the answer is the model's",
    async (role) => {
      wire.answer = 200;
      const { text } = await call(role);

      expect(text).toBe("probe-answer");
      expect(wire.hits).toHaveLength(1);
      expect(written).not.toHaveBeenCalled();
      expect(reported).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      // The role's default effort still rides on the request, and `fast` still sends none.
      expect(wire.hits[0]?.includes('"effort":"high"')).toBe(role !== "fast");
    },
  );

  it("a call given up before the provider answered has no word and writes nothing", async () => {
    wire.answer = 200;
    const { thrown } = await call("fast", AbortSignal.abort());

    expect(thrown).toBeInstanceOf(Error);
    expect(written).not.toHaveBeenCalled();
    expect(reported).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
