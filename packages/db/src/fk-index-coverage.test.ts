import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { index, pgTable, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  DELETE_PATH_GROWTH_TABLES,
  findDeletePathFkIndexGaps,
  findStrictPrefixIndexes,
  findUnknownGrowthTables,
  listDeletePathFkColumns,
  listSchemaTableShapes,
  tableShape,
} from "./fk-index-coverage";
import { persons } from "./schema";

/**
 * The DB-free index coverage (the FK-index convention in `schema.ts`'s
 * header) runs under `pnpm test` — the PR gate — with no database; the
 * behavioural counterpart (pg_indexes after the migration chain) is
 * `index-hygiene.integration.test.ts` in the `db-int` lane.
 */

const drizzleDir = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
const INDEX_MIGRATION_TAG = "0000_initial_schema";

// A shorter index can still have a different predicate or purpose.
const STRICT_PREFIX_RESIDUE: readonly string[] = [];

describe("DELETE_PATH_GROWTH_TABLES", () => {
  it("names only tables that exist in src/schema.ts", () => {
    expect(findUnknownGrowthTables()).toEqual([]);
    expect(findUnknownGrowthTables(["match_rankings", "no_such_table"])).toEqual(["no_such_table"]);
  });

  it("enumerates the persons / jobs FK columns of the growth set by walking the schema", () => {
    expect(listDeletePathFkColumns()).toEqual([
      "candidacy_decision_records.job_id",
      "candidacy_decision_records.person_id",
      "candidate_job_assessments.job_id",
      "candidate_job_assessments.person_id",
      "evaluation_request_items.person_id",
      "evaluation_requests.evaluator_person_id",
      "evaluation_requests.job_id",
      "evaluation_requests.requester_person_id",
      "job_fit_reports.job_id",
      "job_fit_reports.person_id",
      "match_rankings.job_id",
      "match_rankings.person_id",
      "sms_code_sends.person_id",
      "sms_spend_ledger.person_id",
    ]);
  });

  it("every such column is led by a non-partial index", () => {
    expect(findDeletePathFkIndexGaps()).toEqual([]);
  });

  it("the walk fires on a growth table whose persons FK column leads no index", () => {
    const bare = pgTable("probe_bare", {
      personId: uuid("person_id")
        .notNull()
        .references(() => persons.id, { onDelete: "cascade" }),
      jobId: uuid("job_id").notNull(),
    });
    const covered = pgTable(
      "probe_covered",
      {
        personId: uuid("person_id")
          .notNull()
          .references(() => persons.id, { onDelete: "cascade" }),
      },
      (table) => [index("probe_covered_person_id_idx").on(table.personId)],
    );
    const partialOnly = pgTable(
      "probe_partial_fk",
      {
        personId: uuid("person_id")
          .notNull()
          .references(() => persons.id, { onDelete: "cascade" }),
        jobId: uuid("job_id"),
      },
      (table) => [
        index("probe_partial_fk_person_id_idx")
          .on(table.personId)
          .where(sql`${table.jobId} IS NOT NULL`),
      ],
    );
    const shapes = [tableShape(bare), tableShape(covered), tableShape(partialOnly)];
    expect(
      findDeletePathFkIndexGaps(["probe_bare", "probe_covered", "probe_partial_fk"], shapes),
    ).toEqual(["probe_bare.person_id", "probe_partial_fk.person_id"]);
  });

  it("is spelled the way the convention names it", () => {
    expect([...DELETE_PATH_GROWTH_TABLES].sort()).toEqual([
      "candidacy_decision_records",
      "candidate_job_assessments",
      "evaluation_request_items",
      "evaluation_requests",
      "job_fit_reports",
      "match_rankings",
      "sms_code_sends",
      "sms_spend_ledger",
    ]);
  });
});

describe("strict-prefix single-column indexes", () => {
  it("are exactly the declared residue", () => {
    expect(findStrictPrefixIndexes()).toEqual(STRICT_PREFIX_RESIDUE);
  });

  it("the walk fires on a non-partial wider sibling and stays silent on a partial-only one", () => {
    const strict = pgTable(
      "probe_strict",
      { a: uuid("a").notNull(), b: uuid("b").notNull() },
      (table) => [
        index("probe_strict_a_idx").on(table.a),
        index("probe_strict_a_b_idx").on(table.a, table.b),
      ],
    );
    const partialOnly = pgTable(
      "probe_partial",
      { a: uuid("a").notNull(), b: uuid("b").notNull() },
      (table) => [
        index("probe_partial_a_idx").on(table.a),
        index("probe_partial_a_b_idx").on(table.a, table.b).where(sql`${table.b} IS NOT NULL`),
      ],
    );
    expect(findStrictPrefixIndexes([tableShape(strict), tableShape(partialOnly)])).toEqual([
      "probe_strict_a_idx",
    ]);
  });

  it("the walk reads every schema table", () => {
    const shapes = listSchemaTableShapes();
    expect(shapes.length).toBeGreaterThan(100);
    expect(shapes.map((shape) => shape.table)).toContain("impressions");
  });
});

describe(`migration ${INDEX_MIGRATION_TAG}`, () => {
  const ddl = readFileSync(join(drizzleDir, `${INDEX_MIGRATION_TAG}.sql`), "utf8");

  it("creates the delete-path indexes directly without destructive DDL", () => {
    for (const target of [...listDeletePathFkColumns(), "disclosure_events.person_token"]) {
      const [table, column] = target.split(".");
      expect(ddl).toContain(`ON public.${table} USING btree (${column})`);
    }
    expect(ddl).not.toMatch(/^(DROP (INDEX|TABLE)|ALTER TABLE .* DROP COLUMN)/m);
  });
});
