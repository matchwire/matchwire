import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deletePerson } from "./delete-person";
import {
  consentRecords,
  disclosureEvents,
  materialConsentRecords,
  organizations,
  persons,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage of the consent and disclosure event tables.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

/** Drizzle wraps the pg error; the constraint/trigger text lives on `cause`. */
async function expectDbError(
  promise: Promise<unknown>,
  pattern: RegExp,
  label?: string,
): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e as Error & { cause?: Error },
  );
  expect(error, `${label ?? "write"} should have failed`).toBeDefined();
  expect(`${error?.message} ${error?.cause?.message ?? ""}`, label).toMatch(pattern);
}

let t: TestDb;
let granteeOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  granteeOrganizationId = first(
    await t.db.insert(organizations).values({ name: "grantee organization" }).returning(),
  ).id;
});

async function insertConsent(personToken: string) {
  return first(
    await t.db
      .insert(consentRecords)
      .values({
        provenance: "provided",
        occurredAt: new Date(),
        personToken,
        granteeOrganizationId,
        kind: "granted",
        level: "anonymous",
      })
      .returning(),
  );
}

describe("table structure (schema metadata)", () => {
  it("the three tables exist with the specified columns", async () => {
    const expected: Record<string, string[]> = {
      consent_records: [
        "id",
        "provenance",
        "occurred_at",
        "created_at",
        "person_token",
        "grantee_organization_id",
        "kind",
        "level",
        "grant_trigger",
        // The sharing-end clock's closure trigger.
        "end_trigger",
      ],
      disclosure_events: [
        "id",
        "provenance",
        "occurred_at",
        "created_at",
        "person_token",
        "grantee_organization_id",
        "material_id",
        "material_action",
      ],
      material_consent_records: [
        "id",
        "provenance",
        "occurred_at",
        "created_at",
        "person_token",
        "material_id",
        "kind",
        "policy",
        "grantee_organization_id",
        "grant_trigger",
        // The sharing-end clock's closure trigger.
        "end_trigger",
      ],
    };
    for (const [table, columns] of Object.entries(expected)) {
      const result = await t.db.execute(sql`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${table}
      `);
      const actual = result.rows.map((r) => (r as { column_name: string }).column_name).sort();
      expect(actual, table).toEqual([...columns].sort());
    }
  });

  it("FKs use NO ACTION as specified", async () => {
    const rules = await t.db.execute(sql`
      SELECT tc.table_name, kcu.column_name, rc.delete_rule, ccu.table_name AS target
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      JOIN information_schema.referential_constraints rc
        ON tc.constraint_name = rc.constraint_name AND tc.constraint_schema = rc.constraint_schema
      JOIN information_schema.constraint_column_usage ccu
        ON tc.constraint_name = ccu.constraint_name AND tc.constraint_schema = ccu.constraint_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_name IN ('consent_records', 'disclosure_events', 'material_consent_records')
    `);
    const byKey = new Map(
      rules.rows.map((r) => {
        const row = r as {
          table_name: string;
          column_name: string;
          delete_rule: string;
          target: string;
        };
        return [
          `${row.table_name}.${row.column_name}`,
          { rule: row.delete_rule, target: row.target },
        ];
      }),
    );
    expect(byKey.get("consent_records.grantee_organization_id")).toEqual({
      rule: "NO ACTION",
      target: "organizations",
    });
    expect(byKey.get("disclosure_events.grantee_organization_id")).toEqual({
      rule: "NO ACTION",
      target: "organizations",
    });
    expect(byKey.get("material_consent_records.grantee_organization_id")).toEqual({
      rule: "NO ACTION",
      target: "organizations",
    });
  });

  it("no FK to persons from the two event tables (erasure unlinkability)", async () => {
    const result = await t.db.execute(sql`
      SELECT tc.table_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.constraint_column_usage ccu
        ON tc.constraint_name = ccu.constraint_name AND tc.constraint_schema = ccu.constraint_schema
      WHERE tc.constraint_type = 'FOREIGN KEY' AND ccu.table_name = 'persons'
    `);
    const referencing = result.rows.map((r) => (r as { table_name: string }).table_name);
    expect(referencing).not.toContain("consent_records");
    expect(referencing).not.toContain("disclosure_events");
    expect(referencing).not.toContain("material_consent_records");
  });
});

describe("append-only (forbid_mutation trigger)", () => {
  it("consent_records, disclosure_events, and material_consent_records accept INSERT but raise on UPDATE and DELETE; TRUNCATE works", async () => {
    const personToken = crypto.randomUUID();
    await insertConsent(personToken);
    await t.db.insert(disclosureEvents).values({
      provenance: "observed",
      occurredAt: new Date(),
      personToken,
      granteeOrganizationId,
      materialId: crypto.randomUUID(),
      materialAction: "opened",
    });
    await t.db.insert(materialConsentRecords).values({
      provenance: "provided",
      occurredAt: new Date(),
      personToken,
      materialId: crypto.randomUUID(),
      kind: "policy_set",
      policy: "on_match",
    });

    for (const table of ["consent_records", "disclosure_events", "material_consent_records"]) {
      await expectDbError(
        t.db.execute(sql.raw(`UPDATE ${table} SET provenance = 'inferred'`)),
        /append-only/,
        `${table} UPDATE`,
      );
      await expectDbError(
        t.db.execute(sql.raw(`DELETE FROM ${table}`)),
        /append-only/,
        `${table} DELETE`,
      );
      const tableCountResult = await t.db.execute(
        sql.raw(`SELECT count(*)::int AS n FROM ${table}`),
      );
      expect((first(tableCountResult.rows) as { n: number }).n, table).toBe(1);
    }

    // TRUNCATE stays allowed (test resets) — truncateAll covers all three tables.
    await truncateAll(t.db);
    const consentCountResult = await t.db.execute(
      sql`SELECT count(*)::int AS n FROM consent_records`,
    );
    expect((first(consentCountResult.rows) as { n: number }).n).toBe(0);
  });
});

describe("erasure preserves unlinkable consent and disclosure capture", () => {
  it("deletePerson leaves consent/disclosure rows surviving unlinkably", async () => {
    const [erased] = await t.db.insert(persons).values({ name: "Erase Me", resume }).returning();
    if (!erased) throw new Error("expected a person");

    await insertConsent(erased.subjectToken);
    await t.db.insert(disclosureEvents).values({
      provenance: "observed",
      occurredAt: new Date(),
      personToken: erased.subjectToken,
      granteeOrganizationId,
      materialId: crypto.randomUUID(),
      materialAction: "opened",
    });

    await deletePerson(t.db, erased.id);

    const consents = await t.db.select().from(consentRecords);
    const disclosures = await t.db.select().from(disclosureEvents);
    expect(consents).toHaveLength(1);
    expect(disclosures).toHaveLength(1);
    const resolved = await t.db
      .select()
      .from(persons)
      .where(eq(persons.subjectToken, first(consents).personToken));
    expect(resolved).toHaveLength(0);
  });

  it("blocks deleting an organization referenced as grantee (NO ACTION)", async () => {
    await insertConsent(crypto.randomUUID());
    await expectDbError(
      t.db.delete(organizations).where(eq(organizations.id, granteeOrganizationId)),
      /consent_records_grantee_organization_id_organizations_id_fk|violates foreign key/,
    );
  });
});

describe("material columns and CHECK pairings (ADR-0159)", () => {
  const base = () => ({
    provenance: "provided" as const,
    occurredAt: new Date(),
    personToken: crypto.randomUUID(),
    materialId: crypto.randomUUID(),
  });

  it("accepts each valid material consent event shape", async () => {
    await t.db
      .insert(materialConsentRecords)
      .values({ ...base(), kind: "policy_set", policy: "private" });
    await t.db
      .insert(materialConsentRecords)
      .values({ ...base(), kind: "company_granted", granteeOrganizationId });
    await t.db
      .insert(materialConsentRecords)
      .values({ ...base(), kind: "company_withdrawn", granteeOrganizationId });
    const rows = await t.db.select().from(materialConsentRecords);
    expect(rows).toHaveLength(3);
  });

  it("rejects an unknown kind and an unknown policy (vocabulary CHECKs mirror the Zod enums)", async () => {
    // The probe satisfies both presence pairings so only the kind CHECK trips.
    await expectDbError(
      t.db.execute(sql`
        INSERT INTO material_consent_records (provenance, occurred_at, person_token, material_id, kind, grantee_organization_id)
        VALUES ('provided', now(), gen_random_uuid(), gen_random_uuid(), 'granted', ${granteeOrganizationId})
      `),
      /material_consent_records_kind_check/,
      "unknown kind",
    );
    await expectDbError(
      t.db.execute(sql`
        INSERT INTO material_consent_records (provenance, occurred_at, person_token, material_id, kind, policy)
        VALUES ('provided', now(), gen_random_uuid(), gen_random_uuid(), 'policy_set', 'on_offer')
      `),
      /material_consent_records_policy_check/,
      "unknown policy",
    );
  });

  it("pairs policy with policy_set and grantee with company_* exactly", async () => {
    await expectDbError(
      t.db.insert(materialConsentRecords).values({ ...base(), kind: "policy_set" }),
      /material_consent_records_policy_presence_check/,
      "policy_set without policy",
    );
    await expectDbError(
      t.db
        .insert(materialConsentRecords)
        .values({ ...base(), kind: "company_granted", policy: "private", granteeOrganizationId }),
      /material_consent_records_policy_presence_check/,
      "company_granted with policy",
    );
    await expectDbError(
      t.db.insert(materialConsentRecords).values({ ...base(), kind: "company_granted" }),
      /material_consent_records_grantee_presence_check/,
      "company_granted without grantee",
    );
    await expectDbError(
      t.db
        .insert(materialConsentRecords)
        .values({ ...base(), kind: "policy_set", policy: "private", granteeOrganizationId }),
      /material_consent_records_grantee_presence_check/,
      "policy_set with grantee",
    );
  });

  it("refuses an end trigger on a grant and on a policy: only a withdrawal carries one", async () => {
    await expectDbError(
      t.db.insert(materialConsentRecords).values({
        ...base(),
        kind: "company_granted",
        granteeOrganizationId,
        endTrigger: "engagement_ended",
      }),
      /material_consent_records_end_trigger_check/,
      "company_granted with end trigger",
    );
    await expectDbError(
      t.db.insert(materialConsentRecords).values({
        ...base(),
        kind: "policy_set",
        policy: "on_match",
        endTrigger: "engagement_ended",
      }),
      /material_consent_records_end_trigger_check/,
      "policy_set with end trigger",
    );
  });

  it("disclosure_events carries material_id and material_action together or not at all", async () => {
    const personToken = crypto.randomUUID();
    const shared = {
      provenance: "observed" as const,
      occurredAt: new Date(),
      personToken,
      granteeOrganizationId,
    };
    await t.db
      .insert(disclosureEvents)
      .values({ ...shared, materialId: crypto.randomUUID(), materialAction: "opened" });
    await expectDbError(
      t.db.insert(disclosureEvents).values({ ...shared, materialId: crypto.randomUUID() }),
      /disclosure_events_material_pair_check/,
      "material_id without action",
    );
    await expectDbError(
      t.db.insert(disclosureEvents).values({ ...shared, materialAction: "viewed" }),
      /disclosure_events_material_pair_check/,
      "action without material_id",
    );
    await expectDbError(
      t.db.execute(sql`
        INSERT INTO disclosure_events (provenance, occurred_at, person_token, grantee_organization_id, material_id, material_action)
        VALUES ('observed', now(), gen_random_uuid(), ${granteeOrganizationId}, gen_random_uuid(), 'printed')
      `),
      /disclosure_events_material_action_check/,
      "unknown action",
    );
  });
});
