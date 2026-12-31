import type { ViewerContext } from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedViewer } from "./auth";
import type { SeatSurface } from "./seat-surface";
import { createMcpServer } from "./server";
import { resetToolsListCache, type ToolsListSurface } from "./tools-list-memo";

/**
 * A ceiling on what each listing costs the model that is given it (ADR-0073).
 *
 * A client that loads the whole list hands its model the name, the description
 * and the input schema of every tool before the person has said anything. The
 * size counted here is the compact JSON of those three fields, in bytes of
 * UTF-8, per listing of the community edition. The server controls these
 * bytes. The token count for the same listing depends on the tokenizer.
 *
 * The number exists so that a change which makes a listing larger shows a
 * number in its own pull request. A pull request that has to raise a ceiling
 * says in its body what the added bytes buy. A pull request that cuts a
 * listing lowers the ceiling to the new size plus 1%, rounded up to the next
 * 1,000 bytes, which is how each value below was set.
 */
const CEILING_BYTES: Readonly<Record<ToolsListSurface, number>> = {
  candidate: 116_000,
  candidateUnbound: 131_000,
  employer: 134_000,
  employerUnbound: 139_000,
  employerEvaluator: 8_000,
};

// Count the text itself. Smaller input schemas cannot buy more room for prose.
const DESCRIPTION_BUDGET_BYTES = 52_000;

// The same DB-free module mocks as tool-surface.test.ts: the registry reads
// these at module evaluation, and a listing needs no database.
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
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

const viewer: ViewerContext = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const PERSON = "11111111-1111-4111-8111-111111111111";

const CONNECTIONS: Readonly<
  Record<ToolsListSurface, Pick<ResolvedViewer, "realm" | "personId"> & { seat?: SeatSurface }>
> = {
  candidate: { realm: "candidate", personId: PERSON },
  candidateUnbound: { realm: "candidate", personId: null },
  employer: { realm: "employer", personId: PERSON },
  employerUnbound: { realm: "employer", personId: null },
  employerEvaluator: { realm: "employer", personId: PERSON, seat: "evaluator" },
};

/** The bytes a model is given for one listing: name, description and input schema of each tool. */
function modelFacingBytes(
  tools: readonly { name: string; description?: string; inputSchema: unknown }[],
): number {
  return Buffer.byteLength(
    JSON.stringify(
      tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    ),
  );
}

async function listedTo(surface: ToolsListSurface) {
  const { seat, ...credential } = CONNECTIONS[surface];
  const server = createMcpServer({ viewer, scopes: ["*"], ...credential }, { seatSurface: seat });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

beforeEach(() => {
  resetToolsListCache();
});

describe("the model-facing size of each listing", () => {
  it.each(Object.keys(CEILING_BYTES) as ToolsListSurface[])(
    "%s stays under its ceiling",
    async (surface) => {
      const tools = await listedTo(surface);
      expect(tools.length).toBeGreaterThan(0);
      const descriptions = tools.reduce(
        (sum, tool) => sum + Buffer.byteLength(tool.description ?? "", "utf8"),
        0,
      );
      expect(descriptions, `${surface} descriptions in UTF-8 bytes`).toBeLessThanOrEqual(
        DESCRIPTION_BUDGET_BYTES,
      );
      const bytes = modelFacingBytes(tools);
      const ceiling = CEILING_BYTES[surface];
      expect(
        bytes,
        `the ${surface} listing is ${bytes} bytes of name, description and input schema, over its ceiling of ${ceiling}`,
      ).toBeLessThanOrEqual(ceiling);
    },
  );
});
