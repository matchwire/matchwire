import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { agreements } from "./schema";

describe("the row (AC2 structure pin)", () => {
  it("agreements holds the fact only — its column set is pinned by identity, and no column is free text about the terms", () => {
    expect(Object.keys(getTableColumns(agreements)).sort()).toEqual(
      [
        "id",
        "organizationId",
        "personId",
        "threadId",
        "origin",
        "recordedByPersonId",
        "recordedAt",
        "answer",
        "answeredAt",
        "createdAt",
        "updatedAt",
      ].sort(),
    );
    // The only text columns are closed vocabularies (the CHECKs in the
    // migration): nothing a company could write the terms into.
    const textColumns = Object.entries(getTableColumns(agreements))
      .filter(([, column]) => column.columnType === "PgText")
      .map(([name]) => name)
      .sort();
    expect(textColumns).toEqual(["answer", "origin"]);
  });
});
