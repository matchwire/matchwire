import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { jobPublicationDeliveries } from "./schema";

const table = getTableConfig(jobPublicationDeliveries);

/** A receipt says a destination accepted a notification — never where a URL stands in search results. */
const SEARCH_RESULT_CLAIM = /index|crawl|rank|listed|visible|live|search|serp/i;

describe("job_publication_deliveries (ADR-0251)", () => {
  it("holds exactly the receipt's columns, keyed by destination, job and version", () => {
    expect(table.columns.map((column) => column.name)).toEqual([
      "destination",
      "job_id",
      "public_version",
      "organization_id",
      "notification",
      "status",
      "last_outcome",
      "attempts",
      "next_attempt_at",
      "accepted_at",
      "created_at",
      "updated_at",
    ]);
    expect(table.primaryKeys.map((key) => key.columns.map((column) => column.name))).toEqual([
      ["destination", "job_id", "public_version"],
    ]);
  });

  it("references its organization, cascading, and never `jobs`", () => {
    const references = table.foreignKeys.map((key) => {
      const reference = key.reference();
      return {
        columns: reference.columns.map((column) => column.name),
        table: getTableConfig(reference.foreignTable).name,
        onDelete: key.onDelete,
      };
    });
    expect(references).toEqual([
      { columns: ["organization_id"], table: "organizations", onDelete: "cascade" },
    ]);
  });

  it("names no column that claims a place in search results", () => {
    const names = table.columns.map((column) => column.name);
    for (const name of names) expect(name, name).not.toMatch(SEARCH_RESULT_CLAIM);
  });
});
