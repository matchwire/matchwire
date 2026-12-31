import { describe, expect, it } from "vitest";
import { dsnForTbls, reportDrift } from "./generate-docs";

/**
 * DB-free coverage of the two pure decisions in the docs renderer: the DSN it
 * hands to tbls, and what counts as drift. The rendering itself needs a real
 * Postgres and is exercised by CI's db-int job (`db:docs --check`), not here.
 */

describe("dsnForTbls", () => {
  it("spells out sslmode, which lib/pq would otherwise default to require", () => {
    expect(dsnForTbls("postgresql://u:p@localhost:5432/mw_docs_5173")).toBe(
      "postgresql://u:p@localhost:5432/mw_docs_5173?sslmode=disable",
    );
  });

  it("leaves a caller's own sslmode alone — a managed host may require it", () => {
    expect(dsnForTbls("postgresql://u:p@example.test:5432/db?sslmode=require")).toBe(
      "postgresql://u:p@example.test:5432/db?sslmode=require",
    );
  });
});

describe("reportDrift", () => {
  const fresh = new Map([
    ["README.md", "# matchwire"],
    ["public.jobs.md", "# jobs"],
  ]);

  it("passes when the committed docs are what the schema renders", () => {
    expect(reportDrift(fresh, new Map(fresh))).toEqual([]);
  });

  it("names an edited page rather than only reporting a mismatch", () => {
    const committed = new Map(fresh).set("public.jobs.md", "# jobs (hand-edited)");
    expect(reportDrift(fresh, committed)).toEqual(["stale or hand-edited: docs/db/public.jobs.md"]);
  });

  it("catches both a page never committed and one the schema no longer renders", () => {
    const committed = new Map([
      ["README.md", "# matchwire"],
      ["public.dropped.md", "# dropped"],
    ]);
    expect(reportDrift(fresh, committed)).toEqual([
      "missing: docs/db/public.jobs.md",
      "no longer generated: docs/db/public.dropped.md",
    ]);
  });
});
