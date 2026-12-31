import type { ViewerContext } from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import {
  CANDIDATE_INSTRUCTIONS,
  EMPLOYER_INSTRUCTIONS,
  EVALUATOR_INSTRUCTIONS,
} from "./instructions";
import type { ResolvedViewer } from "./auth";
import { createMcpServer } from "./server";
import { productTools } from "./tools";

/**
 * The honesty guard ensures the first-voice surface promises no watching, push, or auto-execution, so none of
 * the forbidden tokens may appear in any server-instructions variant, in any prompt's rendered
 * surface/messages, or in any tool description. The prompt surface additionally carries no internal ticket
 * token (registry-vocab's rule, extended to the new wire surface).
 *
 * The token list is the spec's canon: the Japanese watch/push/auto tokens the copy must never smuggle in, plus
 * their English equivalents (the copy IS English). "watch" is word-anchored so the "watchlist" noun in the
 * talent-pool descriptions is not a false positive.
 */
const FORBIDDEN: readonly RegExp[] = [
  /\bwatch(es|ing)?\b/i,
  /\bmonitor(s|ing|ed)?\b/i,
  /\bautomatical/i, // automatic / automatically
  /\bauto-execute\b/i,
  /push notification/i,
  /\bin real ?time\b/i,
  /\binstantly\b/i,
  /見張/,
  /監視/,
  /自動/,
  /即時/,
  /常時/,
];

const TICKET_TOKEN = /MW-\d+/;

function assertClean(label: string, text: string): void {
  for (const re of FORBIDDEN) {
    expect(re.test(text), `${label} contains forbidden-promise token ${re}`).toBe(false);
  }
}

// Same DB-free module mocks as server.test.ts — the surface must enumerate in
// the unit lane without a configured database.
vi.mock("@matchwire/rag", () => ({
  search: vi.fn(),
  matchJobsForPerson: vi.fn(),
  matchPersonsForJob: vi.fn(),
  matchDegradation: vi.fn(),
  searchJobsForViewer: vi.fn(),
  QueryEmbeddingUnavailableError: class extends Error {},
}));
vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => ({}) as never),
  SAVED_SEARCH_LIMIT: 50,
  // Referenced at module-evaluation time by the report tools' jobIds input.
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

const viewer: ViewerContext = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
// The candidate face: the prompt menu is served there only (ADR-0171), and
// the prompt sweep below is the one thing this file reads through a server.
const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId: null, realm: "candidate" };

async function connectedClient() {
  const server = createMcpServer(resolved);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("forbidden-promise words are absent", () => {
  it("neither instructions variant promises watching / push / auto-execution", () => {
    assertClean("CANDIDATE_INSTRUCTIONS", CANDIDATE_INSTRUCTIONS);
    assertClean("EMPLOYER_INSTRUCTIONS", EMPLOYER_INSTRUCTIONS);
    assertClean("EVALUATOR_INSTRUCTIONS", EVALUATOR_INSTRUCTIONS);
  });

  it("no tool description carries a forbidden-promise token", () => {
    for (const tool of productTools) {
      assertClean(`${tool.name} description`, tool.description);
      assertClean(`${tool.name} title`, tool.title);
    }
  });

  it("no prompt surface or message carries a forbidden token or a ticket number", async () => {
    const { client, close } = await connectedClient();
    try {
      const { prompts } = await client.listPrompts();
      expect(prompts.length).toBe(3);
      for (const prompt of prompts) {
        const surface = `${prompt.title ?? ""} ${prompt.description ?? ""} ${JSON.stringify(
          prompt.arguments ?? [],
        )}`;
        assertClean(`prompt ${prompt.name} surface`, surface);
        expect(surface, `prompt ${prompt.name} surface must carry no ticket token`).not.toMatch(
          TICKET_TOKEN,
        );
        const result = await client.getPrompt({ name: prompt.name, arguments: {} });
        const messageText = result.messages
          .map((message) => (message.content.type === "text" ? message.content.text : ""))
          .join("\n");
        assertClean(`prompt ${prompt.name} messages`, messageText);
        expect(messageText, `prompt ${prompt.name} messages carry no ticket token`).not.toMatch(
          TICKET_TOKEN,
        );
      }
    } finally {
      await close();
    }
  });
});
