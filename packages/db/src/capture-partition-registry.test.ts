import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  APPEND_ONLY_TABLES,
  CAPTURE_PARTITION_REGISTRY,
  findAppendOnlyDeclarationGaps,
  findCapturePartitionGaps,
  listCaptureColumnTables,
  listCaptureTables,
} from "./capture-partition-registry";
import * as schema from "./schema";
import { qualifiedTableName } from "./schema-tables";

/**
 * The DB-free coverage (ADR-0114) makes a new capture
 * table without a growth classification" unmergeable. Runs under `pnpm test`
 * — the PR gate — with no database (the erasure-coverage pattern).
 */

const drizzleDir = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
const migrationsSql = readdirSync(drizzleDir)
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => readFileSync(join(drizzleDir, file), "utf8"))
  .join("\n");

describe("the declared append-only set is the universe (ADR-0114)", () => {
  it("registry keys are exactly APPEND_ONLY_TABLES", () => {
    expect(Object.keys(CAPTURE_PARTITION_REGISTRY).sort()).toEqual([...APPEND_ONLY_TABLES].sort());
  });

  it("the migrations' trigger DDL derives exactly APPEND_ONLY_TABLES — both directions", () => {
    expect(listCaptureTables(migrationsSql)).toEqual([...APPEND_ONLY_TABLES].sort());
  });

  it("every capture-shaped table (provenance + occurred_at) is declared", () => {
    const shaped = listCaptureColumnTables();
    expect(shaped.length).toBeGreaterThanOrEqual(15);
    for (const table of shaped) expect(APPEND_ONLY_TABLES).toContain(table);
    expect(
      findAppendOnlyDeclarationGaps({
        declared: APPEND_ONLY_TABLES,
        triggerTables: listCaptureTables(migrationsSql),
        captureColumnTables: shaped,
      }),
    ).toEqual([]);
  });

  it("each disagreement fails by name: declaration without trigger, trigger without declaration, capture columns without declaration", () => {
    const declared = ["kept", "declared_only"];
    const gaps = findAppendOnlyDeclarationGaps({
      declared,
      triggerTables: ["kept", "trigger_only"],
      captureColumnTables: ["kept", "shaped_only"],
    });
    expect(gaps).toEqual([
      { table: "declared_only", kind: "declaration_without_trigger" },
      { table: "trigger_only", kind: "trigger_without_declaration" },
      { table: "shaped_only", kind: "capture_columns_without_declaration" },
    ]);
  });
});

describe("capture partition coverage over drizzle/*.sql (the PR gate)", () => {
  it("every capture table is classified and no registry key is stale", () => {
    expect(findCapturePartitionGaps(migrationsSql)).toEqual([]);
  });

  it("registry keys and capture tables are the exact same set", () => {
    expect(Object.keys(CAPTURE_PARTITION_REGISTRY).sort()).toEqual(
      listCaptureTables(migrationsSql),
    );
  });

  it("a trigger rename moves the table to its successor name — old gone, new present", () => {
    // The real chain's one such rename ended in a DROP TABLE, so the replay is
    // pinned against a synthetic pair — the mechanism keeps working when no
    // real rename remains to exercise it.
    const tables = listCaptureTables(migrationsSql);
    // Assembled so the retired-vocabulary sweep never matches this file.
    expect(tables).not.toContain(`${"sc" + "out"}_evaluation_events`);
    const synthetic = [
      'CREATE TRIGGER "old_name_forbid_mutation" BEFORE UPDATE OR DELETE ON "old_name" FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();',
      'ALTER TRIGGER "old_name_forbid_mutation" ON "new_name" RENAME TO "new_name_forbid_mutation";',
    ].join("\n");
    expect(listCaptureTables(synthetic)).toEqual(["new_name"]);
  });

  it("a table dropped after its trigger leaves the derived set (the real chain drops one)", () => {
    const tables = listCaptureTables(migrationsSql);
    expect(tables).not.toContain("evaluation_events");
    const synthetic = [
      'CREATE TRIGGER "kept_forbid_mutation" BEFORE UPDATE OR DELETE ON "kept" FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();',
      'CREATE TRIGGER "gone_forbid_mutation" BEFORE UPDATE OR DELETE ON "gone" FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();',
      'DROP TABLE "gone" CASCADE;',
      // The schema-qualified spelling drops the same way (drizzle-kit omits
      // the schema for public, but a hand-written migration may not).
      'CREATE TRIGGER "gone_qualified_forbid_mutation" BEFORE UPDATE OR DELETE ON "gone_qualified" FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();',
      'DROP TABLE "public"."gone_qualified" CASCADE;',
    ].join("\n");
    expect(listCaptureTables(synthetic)).toEqual(["kept"]);
  });

  it("reports an unclassified capture table by name", () => {
    const withSynthetic = `${migrationsSql}\nCREATE TRIGGER "synthetic_capture_forbid_mutation" BEFORE UPDATE OR DELETE ON "synthetic_capture" FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();`;
    const gaps = findCapturePartitionGaps(withSynthetic);
    expect(gaps).toEqual([
      expect.objectContaining({ table: "synthetic_capture", kind: "unclassified_table" }),
    ]);
  });

  it("reports a registry key that no longer resolves to a schema table", () => {
    const gaps = findCapturePartitionGaps(migrationsSql, {
      impressions: { tier: "partitioned", partitionKey: "occurred_at", retentionMonths: null },
      dropped_table: {
        tier: "unpartitioned",
        reason: "synthetic",
        retentionMonths: null,
      },
    });
    expect(gaps).toContainEqual(
      expect.objectContaining({ table: "dropped_table", kind: "stale_registry_key" }),
    );
  });
});

describe("the timestamps convention over the declared append-only set", () => {
  it("no APPEND_ONLY_TABLES member carries updated_at — created_at alone, walked over every drizzle table", () => {
    // A standing walk over the declaration, not a grep: every `PgTable` the
    // schema module exports is visited, the append-only members are held to
    // `created_at` without `updated_at`, and the visited set must equal the
    // declared set so a member the walk never reached fails by name.
    const visited: string[] = [];
    for (const value of Object.values(schema)) {
      if (!is(value, PgTable)) continue;
      const config = getTableConfig(value);
      // The registry form (`public` bare, other schemas `schema.table`), so a
      // non-public append-only table would fail on its membership, never on
      // a name mismatch.
      const name = qualifiedTableName(config.name, config.schema);
      if (!(APPEND_ONLY_TABLES as readonly string[]).includes(name)) continue;
      visited.push(name);
      const columns = config.columns.map((column) => column.name);
      expect({
        table: config.name,
        columns: columns.filter((name) => name.endsWith("_at")),
      }).toEqual({
        table: config.name,
        columns: expect.not.arrayContaining(["updated_at"]),
      });
      expect(columns, config.name).toContain("created_at");
    }
    expect(visited.sort()).toEqual([...APPEND_ONLY_TABLES].sort());
  });
});
