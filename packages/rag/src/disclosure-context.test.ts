import type { AnyDb } from "@matchwire/db";
import { describe, expect, it } from "vitest";
import { bm25Search } from "./bm25";
import { hybridSearch } from "./hybrid";
import * as rag from "./index";
import { search, searchByEmbedding } from "./search";

// TypeScript checks these calls without executing them. A caller without an organization must
// pass null explicitly.
export function unscopedReadsMustNotCompile(): void {
  const db = {} as AnyDb;
  const context = { organizationId: "t" };
  // @ts-expect-error search requires (db, context, input)
  void search("query");
  // @ts-expect-error search's no-organization arm is an explicit null, never an omission
  void search(db, undefined, { query: "query", viewerToken: "v" });
  // @ts-expect-error search input requires a viewerToken (exposure must be attributable)
  void search(db, context, { query: "query" });
  // @ts-expect-error searchByEmbedding requires (db, context, input)
  void searchByEmbedding([0.1]);
  // @ts-expect-error searchByEmbedding's no-organization arm is an explicit null, never an omission
  void searchByEmbedding(db, undefined, { embedding: [0.1] });
  // @ts-expect-error bm25Search requires a DisclosureContext
  void bm25Search("query");
  // @ts-expect-error hybridSearch requires a DisclosureContext
  void hybridSearch("query");
  // @ts-expect-error SearchOptions is not a DisclosureContext (organizationId is required)
  void search(db, { limit: 5 }, { query: "query", viewerToken: "v" });
}

describe("disclosure context seam", () => {
  it("keeps searchByEmbedding out of the public export surface", () => {
    // The primitive records no impressions — exporting it would open an
    // unlogged exposure path a surface could wire to (ADR-0072).
    expect("searchByEmbedding" in rag).toBe(false);
    expect("search" in rag).toBe(true);
  });
});
