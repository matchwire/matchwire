import { createServer, type Server } from "node:http";
import { EMBEDDING_DIMENSIONS } from "@matchwire/db";
import { E2E_PORT } from "./db";

/**
 * Deterministic, key-free embedding plumbing for the search suite: text-derived
 * unit vectors make identical text align. The same function seeds chunk embeddings and answers the
 * web server's query-embedding calls (the OpenAI-compatible stub below,
 * wired via `OPENAI_BASE_URL`), so a query matches exactly the seeded text.
 */

/** Port-keyed like the e2e database (ADR-0071) so parallel worktrees never collide. */
export const E2E_EMBEDDINGS_PORT = E2E_PORT + 10_000;

/**
 * The embedder every seeded chunk row records, and the value
 * `playwright.config.ts` pins as `EMBEDDING_MODEL` on every webServer
 * process (pinned, never inherited — ADR-0125): their distance reads carry
 * this id, and a seeded row must say the same or it is "stale" and outside
 * every pool. The literal of `packages/rag/src/embed.ts`'s default.
 */
export const E2E_EMBEDDING_MODEL = "text-embedding-3-large";

/** Deterministic unit vector on a text-derived axis (identical text → aligned). */
export function embeddingFor(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vector[hash % EMBEDDING_DIMENSIONS] = 1;
  return vector;
}

/**
 * The same server handles embeddings and messages. A condition can only
 * be saved after classification, so the stub answers both the private
 * and job-side classification prompts. Conditions matching no rule
 * get a `subjective` result.
 *
 * Other messages get an immediate 404. Refusing the connection instead
 * would trigger SDK retries that can outlast the production lane's assertion timeout.
 */
function classifyStubResult(body: string): Record<string, unknown> {
  // The prompts include worked examples. Match only the submitted condition.
  const prompt = /The condition:\\n(.*?)\\n\\nClassify/.exec(body)?.[1] ?? "";
  // The job-side lane shares the prompt skeleton but not the vocabulary: one full-remote
  // reject rule, everything else is subjective.
  if (body.includes(JOB_CLASSIFY_PROMPT_MARKER)) {
    if (prompt === "Reject candidates who prefer fully remote work") {
      return {
        statedValues: ["fully remote"],
        classification: "auto",
        rule: { when: [{ field: "remote", anyOf: ["full"] }] },
      };
    }
    return {
      statedValues: [],
      classification: "subjective",
      rule: null,
    };
  }
  if (prompt.includes("Reject jobs that are not fully remote")) {
    return {
      classification: "auto",
      conceptTags: ["remote-work"],
      rule: { kind: "reject", when: [{ field: "remote", anyOf: ["none", "hybrid"] }] },
    };
  }
  if (prompt.includes("For engineering roles I would accept JPY 8 million a year")) {
    return {
      classification: "auto",
      conceptTags: ["annual-salary"],
      rule: {
        kind: "relax_salary",
        accept: { currency: "JPY", min: 8_000_000 },
        scope: [{ field: "occupation", anyOfTerms: ["エンジニア", "engineer"] }],
      },
    };
  }
  return { classification: "subjective", conceptTags: ["company-culture"], rule: null };
}

const CLASSIFY_PROMPT_MARKER = "You compile ONE private job-search condition";
const JOB_CLASSIFY_PROMPT_MARKER = "You compile ONE screening condition, written by a hiring team";
const CLASSIFY_PROMPT_MARKERS = [CLASSIFY_PROMPT_MARKER, JOB_CLASSIFY_PROMPT_MARKER];

export function startEmbeddingsStub(): Promise<Server> {
  const stub = createServer((req, res) => {
    const url = req.url ?? "";
    if (url.includes("/messages")) {
      let body = "";
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (!CLASSIFY_PROMPT_MARKERS.some((marker) => body.includes(marker))) {
          res.statusCode = 404;
          res.end(
            JSON.stringify({
              type: "error",
              error: { type: "not_found_error", message: "e2e stub: 404" },
            }),
          );
          return;
        }
        // AI SDK v6 + anthropic use structured outputs (`output_config`): the object
        // arrives as ONE text block of pure JSON, not a tool_use.
        res.end(
          JSON.stringify({
            id: "msg_e2e_stub",
            type: "message",
            role: "assistant",
            model: "e2e-stub",
            content: [{ type: "text", text: JSON.stringify(classifyStubResult(body)) }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
      });
      return;
    }
    if (!url.includes("/embeddings")) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          type: "error",
          error: { type: "not_found_error", message: "e2e stub: 404" },
        }),
      );
      return;
    }
    let body = "";
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const { input } = JSON.parse(body) as { input: string[] };
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          object: "list",
          data: input.map((text, index) => ({
            object: "embedding",
            embedding: embeddingFor(text),
            index,
          })),
          model: "stub",
          usage: { prompt_tokens: 0, total_tokens: 0 },
        }),
      );
    });
  });
  return new Promise((resolve) =>
    stub.listen(E2E_EMBEDDINGS_PORT, "127.0.0.1", () => resolve(stub)),
  );
}
