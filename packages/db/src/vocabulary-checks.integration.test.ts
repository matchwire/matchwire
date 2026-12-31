import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./testing/harness";

/**
 * The vocabulary CHECKs the conventions migration adds where a table's
 * sibling vocabulary columns had split (the capture banner's line in
 * `schema.ts`): the database refuses a value outside the Zod set with
 * SQLSTATE 23514, naming the constraint. Random uuids stand in for the FK
 * targets on purpose — Postgres evaluates a row's CHECK constraints before
 * the referential AFTER triggers run, so the refusal under test is the
 * CHECK's, never the FK's.
 */

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

function checkViolation(constraint: string) {
  // pg 23514 check_violation, wrapped by drizzle — the constraint name rides the cause message.
  return {
    cause: expect.objectContaining({
      code: "23514",
      message: expect.stringContaining(constraint),
    }),
  };
}

describe("consent_records — every vocabulary column is CHECKed, not only end_trigger", () => {
  it("refuses a kind outside consentEventKindSchema", async () => {
    await expect(
      t.db.execute(sql`
        INSERT INTO consent_records (provenance, occurred_at, person_token, grantee_organization_id, kind)
        VALUES ('provided', now(), ${randomUUID()}::uuid, ${randomUUID()}::uuid, 'other')
      `),
    ).rejects.toMatchObject(checkViolation("consent_records_kind_check"));
  });

  it("refuses a level outside visibilityLevelSchema (NULL still passes — a withdrawal carries none)", async () => {
    await expect(
      t.db.execute(sql`
        INSERT INTO consent_records (provenance, occurred_at, person_token, grantee_organization_id, kind, level)
        VALUES ('provided', now(), ${randomUUID()}::uuid, ${randomUUID()}::uuid, 'granted', 'partial')
      `),
    ).rejects.toMatchObject(checkViolation("consent_records_level_check"));
  });

  it("refuses a grant_trigger outside identityGrantTriggerSchema — `request` is the contact vocabulary, not this one", async () => {
    await expect(
      t.db.execute(sql`
        INSERT INTO consent_records (provenance, occurred_at, person_token, grantee_organization_id, kind, level, grant_trigger)
        VALUES ('provided', now(), ${randomUUID()}::uuid, ${randomUUID()}::uuid, 'granted', 'full', 'request')
      `),
    ).rejects.toMatchObject(checkViolation("consent_records_grant_trigger_check"));
  });
});

describe("the import-source trays — error joins kind / status / stage under a CHECK", () => {
  it("profile_import_sources refuses an error outside importSourceErrorCodeSchema", async () => {
    await expect(
      t.db.execute(sql`
        INSERT INTO profile_import_sources (person_id, kind, ref, label, status, error)
        VALUES (${randomUUID()}::uuid, 'url', 'https://example.com/cv', 'cv', 'failed', 'not_a_code')
      `),
    ).rejects.toMatchObject(checkViolation("profile_import_sources_error_check"));
  });

  it("organization_import_sources refuses the same shape", async () => {
    await expect(
      t.db.execute(sql`
        INSERT INTO organization_import_sources (organization_id, kind, ref, label, status, error)
        VALUES (${randomUUID()}::uuid, 'url', 'https://example.com/about', 'about', 'failed', 'not_a_code')
      `),
    ).rejects.toMatchObject(checkViolation("organization_import_sources_error_check"));
  });
});
