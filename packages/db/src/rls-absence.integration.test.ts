import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./testing/harness";

/**
 * Permanent absence sweep: the tenant-isolation machinery must never
 * reappear — not as live database objects (policies, RLS flags, group
 * roles) and not as schema-level declarations. The DB side runs against the
 * fully migrated database, so a migration that recreates any of it turns
 * this red.
 */

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

describe("tenant-isolation absence (the migrated database)", () => {
  it("has zero tenant_isolation / single_mode policies", async () => {
    const result = await t.db.execute(sql`
      SELECT schemaname, tablename, policyname
      FROM pg_policies
      WHERE policyname LIKE '%tenant_isolation' OR policyname LIKE '%single_mode'
    `);
    expect(result.rows).toEqual([]);
  });

  it("has zero application tables with RLS enabled or forced", async () => {
    const result = await t.db.execute(sql`
      SELECT n.nspname AS schema_name, c.relname AS table_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname IN ('public', 'restricted')
        AND (c.relrowsecurity OR c.relforcerowsecurity)
    `);
    expect(result.rows).toEqual([]);
  });

  it("has neither of the group roles (shared dev cluster: no grants to them here)", async () => {
    const roles = await t.db.execute(sql`
      SELECT rolname FROM pg_roles
      WHERE rolname IN ('matchwire_app', 'matchwire_single')
    `);
    if (process.env.CI) {
      // CI's db-int cluster is fresh and single-lineage: the migration's
      // DROP ROLE must have succeeded outright.
      expect(roles.rows).toEqual([]);
      return;
    }
    if (roles.rows.length === 0) {
      return;
    }
    // The shared local dev cluster: databases of not-yet-migrated checkouts
    // may still hold grants that block DROP ROLE (the migration downgrades
    // to a warning). THIS database must still grant the roles nothing.
    const dependencies = await t.db.execute(sql`
      SELECT count(*)::int AS held
      FROM pg_shdepend d
      JOIN pg_database db ON db.oid = d.dbid
      JOIN pg_roles r ON r.oid = d.refobjid
      WHERE db.datname = current_database()
        AND r.rolname IN ('matchwire_app', 'matchwire_single')
    `);
    expect(dependencies.rows).toEqual([{ held: 0 }]);
  });
});

describe("tenant-isolation absence (the schema definition)", () => {
  it("src/schema.ts declares no pgPolicy and no pgRole", () => {
    const schemaSource = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "schema.ts"),
      "utf8",
    );
    expect(schemaSource).not.toMatch(/\bpgPolicy\b/);
    expect(schemaSource).not.toMatch(/\bpgRole\b/);
  });
});
