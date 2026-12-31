import { describe, expect, it, vi } from "vitest";
import { undeclaredTextFields } from "./other-party-text";
import { type AnyToolDefinition, toolServesRealm } from "./tool";
import { productTools } from "./tools";

/**
 * Every text field of an output schema names who writes its value
 * (`writtenBy` of `@matchwire/schema`, ADR-0073). The mark on the other
 * party's text is built from those declarations, so a field without one
 * would reach the other side's AI unmarked and no other test would notice.
 *
 * When this fails, wrap the field named in the failure:
 * `writtenBy("candidate" | "company" | "either" | "matchwire", z.string())`.
 * The author is the side whose action stores the value; text that matchwire
 * derives from one side's text keeps that side.
 */

// The same DB-free module mocks as tool-surface.test.ts: the registry reads
// these when its modules load.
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

/** The three listings a connection can be served: each entrance, and the seat of an evaluator. */
const listings: Record<string, AnyToolDefinition[]> = {
  "the candidate entrance": productTools.filter((tool) => toolServesRealm(tool, "candidate")),
  "the company entrance": productTools.filter((tool) => toolServesRealm(tool, "employer")),
  "the evaluator seat": productTools.filter(
    (tool) => toolServesRealm(tool, "employer") && tool.evaluatorSeat === true,
  ),
};

describe("every text field of an output schema declares its author", () => {
  for (const [listing, tools] of Object.entries(listings)) {
    it(`on ${listing}`, () => {
      expect(tools.length).toBeGreaterThan(0);
      const undeclared = tools.flatMap((tool) =>
        undeclaredTextFields(tool.outputSchema).map((path) => `${tool.name}: ${path}`),
      );
      expect(undeclared).toEqual([]);
    });
  }

  it("the listings together hold the whole registry", () => {
    const listed = new Set(
      Object.values(listings).flatMap((tools) => tools.map((tool) => tool.name)),
    );
    expect(productTools.filter((tool) => !listed.has(tool.name)).map((tool) => tool.name)).toEqual(
      [],
    );
  });
});
