import { modelIdFor } from "@matchwire/agent";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import ProductCallProvider from "../promptfoo/generate.mjs";

/** Stands for what a provider can write into an answer; it must never reach a result or a log. */
const MARK = "MARK-WORDING-4733";

/**
 * The provider these tests call: a server on 127.0.0.1, put in place BEFORE the
 * imports above run, because the SDK reads where to send requests once, when it
 * is loaded.
 */
const wire = await vi.hoisted(async () => {
  const { createServer } = await import("node:http");
  const state = {
    status: 200,
    text: "",
    sent: [] as Array<Record<string, unknown>>,
    close: async () => {},
  };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      state.sent.push(JSON.parse(body));
      const answer =
        state.status === 200
          ? {
              id: "msg_probe",
              type: "message",
              role: "assistant",
              model: "probe",
              content: [{ type: "text", text: state.text }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 7, output_tokens: 3 },
            }
          : { type: "error", error: { type: "authentication_error", message: state.text } };
      response
        .writeHead(state.status, { "content-type": "application/json" })
        .end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
  process.env.ANTHROPIC_API_KEY = "fake-key";
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
});

afterAll(() => wire.close());

const provider = new ProductCallProvider();
const REPLY = { questions: [], reply: "Yes, I can attend." };

beforeEach(() => {
  wire.status = 200;
  wire.text = "";
  wire.sent = [];
});

// A truncated response would make the grader report a model error.
function expectRoomForTheAnswer(sent: Record<string, unknown> | undefined) {
  expect(sent?.model).toBe(modelIdFor("fast"));
  expect(sent?.max_tokens).toBeGreaterThan(8192);
}

describe("the generation provider", () => {
  it("sends a structured-output lane with a schema and returns the answer as JSON", async () => {
    wire.text = JSON.stringify(REPLY);
    const result = await provider.callApi("the prompt", {
      vars: { task: "draft_conversation_reply" },
    });
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.output ?? "")).toEqual(REPLY);
    expect(result.tokenUsage).toEqual({ prompt: 7, completion: 3, total: 10, numRequests: 1 });
    const [sent] = wire.sent;
    expect(JSON.stringify(sent)).toContain("profileLines");
    expect(sent).not.toHaveProperty("temperature");
    expectRoomForTheAnswer(sent);
  });

  it("sends a message-list prompt as system and user, and a text lane without a schema", async () => {
    wire.text = "{}";
    const prompt = JSON.stringify([
      { role: "system", content: "the rules" },
      { role: "user", content: "the document" },
    ]);
    const result = await provider.callApi(prompt, { vars: { task: "extract_job_import" } });
    expect(result.output).toBe("{}");
    const [sent] = wire.sent;
    expect(sent?.system).toEqual([{ type: "text", text: "the rules" }]);
    expect(sent?.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "the document" }] },
    ]);
    for (const unset of ["temperature", "output_format", "output_config", "tools"]) {
      expect(sent).not.toHaveProperty(unset);
    }
    expectRoomForTheAnswer(sent);
  });

  it("names a refused call by its status and leaves the provider's wording out", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    wire.status = 401;
    wire.text = MARK;
    const result = await provider.callApi("the prompt", { vars: { task: "rewrite" } });
    expect(result).toEqual({ error: "generation failed (provider_401)" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(MARK);
    warn.mockRestore();
  });

  it("fails an answer the schema refuses, and counts what it cost", async () => {
    wire.text = JSON.stringify({ reply: 1, note: MARK });
    const result = await provider.callApi("the prompt", {
      vars: { task: "draft_conversation_reply" },
    });
    expect(result).toEqual({
      error: "generation failed (invalid_model_output)",
      tokenUsage: { prompt: 7, completion: 3, total: 10, numRequests: 1 },
    });
  });
});
