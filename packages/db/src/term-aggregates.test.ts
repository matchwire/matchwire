import { describe, expect, it } from "vitest";
import {
  lookupJobSkillTermDisplays,
  searchCertTerms,
  searchJobSkillTerms,
  searchSkillTerms,
} from "./term-aggregates";

/**
 * An empty or whitespace-only query answers `[]` before any statement. The
 * double below throws on the first query-builder call, so a query that
 * reaches the database fails here; against a real database the same query
 * would answer `[]` from an empty table and prove nothing.
 */
const untouchable = {
  select() {
    throw new Error("db touched on an empty query");
  },
} as never;

describe("the term searches short-circuit an empty query", () => {
  it("searchSkillTerms answers [] for an empty and a whitespace-only query without touching the database", async () => {
    expect(await searchSkillTerms(untouchable, { query: "" })).toEqual([]);
    expect(await searchSkillTerms(untouchable, { query: "  " })).toEqual([]);
  });

  it("searchCertTerms answers [] for an empty and a whitespace-only query without touching the database", async () => {
    expect(await searchCertTerms(untouchable, { query: "" })).toEqual([]);
    expect(await searchCertTerms(untouchable, { query: "  " })).toEqual([]);
  });
});

describe("searchJobSkillTerms (the typeahead read)", () => {
  it("an empty or whitespace-only query never touches the database", async () => {
    expect(await searchJobSkillTerms(untouchable, { query: "" })).toEqual([]);
    expect(await searchJobSkillTerms(untouchable, { query: "  " })).toEqual([]);
    expect(await searchJobSkillTerms(untouchable, { query: "　" })).toEqual([]);
  });
});

describe("lookupJobSkillTermDisplays (the exact read — the interpretation seam's vocabulary choke)", () => {
  it("AC8: empty input never touches the database", async () => {
    expect(await lookupJobSkillTermDisplays(untouchable, [])).toEqual(new Map());
  });
});
