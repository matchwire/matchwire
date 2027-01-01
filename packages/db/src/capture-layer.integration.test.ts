import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deletePerson } from "./delete-person";
import { GLOBAL_COLLECTOR_TABLES } from "./occupations";
import { PERSON_OWNED_TABLES } from "./testing/person-owned-tables";
import { qualifiedTableName } from "./schema-tables";
import {
  availabilitySignals,
  chunks,
  contactShareRecords,
  EMBEDDING_DIMENSIONS,
  impressions,
  interests,
  matchOutcomes,
  organizations,
  persons,
  profileVersions,
  protectedAttributes,
  verificationAnnotations,
} from "./schema";
import { APPEND_ONLY_TABLES } from "./capture-partition-registry";
import { createTestDb, first, truncateAll, type TestDb } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage of the person/organization identity foundation and the
 * append-only capture layer.
 */

const embedding = Array.from({ length: 1536 }, () => 0.1);
const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

/**
 * Assert a DB write fails for the expected reason. Drizzle wraps the pg error
 * (`DrizzleQueryError`), so the constraint/trigger text lives on `cause`.
 */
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
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

describe("service-global email uniqueness", () => {
  it("rejects the same email twice — one email, one person, service-wide", async () => {
    await t.db.insert(persons).values({ name: "A", email: "dup@x.test", resume });
    await expectDbError(
      t.db.insert(persons).values({ name: "B", email: "dup@x.test", resume }),
      /persons_email_unique/,
    );
  });

  it("allows multiple NULL emails", async () => {
    await t.db.insert(persons).values({ name: "A", resume });
    await expect(t.db.insert(persons).values({ name: "B", resume })).resolves.toBeDefined();
  });
});

/**
 * `information_schema` addresses a table by (schema, name); the registries
 * key on the `listSchemaTables()` form (ADR-0225). One direction back.
 */
function splitQualified(qualified: string): [schema: string, table: string] {
  const dot = qualified.indexOf(".");
  return dot === -1 ? ["public", qualified] : [qualified.slice(0, dot), qualified.slice(dot + 1)];
}

describe("tenancy ruling everywhere (schema metadata)", () => {
  it("person-owned tables carry no organization-family column; every other table has a NOT NULL organization FK", async () => {
    // Extension-owned tables (e.g. PostGIS's spatial_ref_sys in the ParadeDB
    // image) are not app tables — exclude anything owned by an extension.
    // Child partitions (ADR-0114) are physical shards of their
    // parent, not app tables either: the parent carries the organization_id
    // FK and clones it onto every child.
    const tables = await t.db.execute(sql`
      SELECT t.table_schema, t.table_name FROM information_schema.tables t
      WHERE t.table_schema IN ('public', 'restricted') AND t.table_type = 'BASE TABLE'
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          JOIN pg_class c ON c.oid = d.objid AND d.classid = 'pg_class'::regclass
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE d.deptype = 'e' AND c.relname = t.table_name AND n.nspname = t.table_schema
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_class pc
          JOIN pg_namespace pn ON pn.oid = pc.relnamespace
          WHERE pc.relname = t.table_name AND pn.nspname = t.table_schema AND pc.relispartition
        )
    `);
    // Normalised to the registry key form before any comparison, so the
    // person-owned list and the two global carve-outs are read in ONE
    // spelling (ADR-0225).
    const names = tables.rows.map((r) =>
      qualifiedTableName(
        (r as { table_name: string }).table_name,
        (r as { table_schema: string }).table_schema,
      ),
    );
    expect(names).toContain("organizations");
    expect(names).toContain("restricted.protected_attributes");
    // The retired cross-organization identity link must stay gone: person rows are
    // service-global, so there is nothing left to link.
    expect(names).not.toContain("person_link");

    // PERSON-OWNED side: the organization axis must be fully absent —
    // including on partitioned children, which clone the parent's columns
    // (checked via the parent; DROP COLUMN cascades to every child).
    for (const qualified of PERSON_OWNED_TABLES) {
      expect(names, `${qualified} must exist`).toContain(qualified);
      const [schema, table] = splitQualified(qualified);
      const columns = await t.db.execute(sql`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = ${schema} AND table_name = ${table}
          AND column_name IN ('tenant_id', 'organization_id')
      `);
      expect(columns.rows, `${qualified} must carry no organization-family column`).toHaveLength(0);
    }

    // Deliberate exemptions from the org-attributed side:
    // - better-auth child tables (ADR-0098): staff sessions/accounts/
    //   two_factors/passkeys derive their org via the NOT NULL user_id FK
    //   chain to staff_auth_users (which DOES carry organization_id);
    //   verifications are the library's linkage-free token store. The
    //   candidate realm's child tables chain to candidate_auth_users, itself
    //   person-owned above. The MCP OAuth trio is the same shape:
    //   tokens/consents chain via NOT NULL user_id to candidate_auth_users,
    //   and the client registry is third-party client metadata with no
    //   organization axis by construction.
    // - Global reference tables (ADR-0102): shared vocabulary that
    //   deliberately carries no org. The explicit list lives with the owning
    //   choke module.
    // - Global collector tables: org-less cross-org counters
    //   (the growth queue), same list-only carve-out discipline.
    const AUTH_CHILD_TABLE =
      /_auth_(sessions|accounts|verifications|two_factors|passkeys|oauth_clients|oauth_access_tokens|oauth_refresh_tokens|oauth_consents|oauth_resources|oauth_client_resources|oauth_client_assertions)$/;
    const expectOrg = names.filter(
      (qualified) =>
        qualified !== "organizations" &&
        !PERSON_OWNED_TABLES.includes(qualified) &&
        !AUTH_CHILD_TABLE.test(qualified) &&
        !GLOBAL_COLLECTOR_TABLES.includes(qualified),
    );
    expect(expectOrg.length).toBeGreaterThanOrEqual(10);

    // ORG-ATTRIBUTED side: an unclassified new table lands here and fails
    // the assertion — the ruling admits no third category. The attribution
    // column is `organization_id`, exactly once, NOT NULL, FK to
    // organizations(id) (the absence sweep below keeps the old name
    // `tenant_id` extinct).
    for (const qualified of expectOrg) {
      const [schema, table] = splitQualified(qualified);
      const columns = await t.db.execute(sql`
        SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = ${schema} AND table_name = ${table}
          AND column_name = 'organization_id'
      `);
      expect(
        columns.rows.length,
        `${qualified} must have organization_id (or be classified person-owned)`,
      ).toBe(1);
      for (const orgColumn of columns.rows as { column_name: string; is_nullable: string }[]) {
        expect(orgColumn.is_nullable, `${qualified}.${orgColumn.column_name}`).toBe("NO");

        // DISTINCT because a partitioned parent's FK is cloned onto each child
        // under the same constraint name, so information_schema joins
        // on constraint_name and would otherwise multiply per child.
        const fk = await t.db.execute(sql`
        SELECT DISTINCT 1
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
        JOIN information_schema.constraint_column_usage ccu
          ON tc.constraint_name = ccu.constraint_name AND tc.constraint_schema = ccu.constraint_schema
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND tc.table_schema = ${schema} AND tc.table_name = ${table}
          AND kcu.column_name = ${orgColumn.column_name}
          AND ccu.table_name = 'organizations' AND ccu.column_name = 'id'
      `);
        expect(
          fk.rows.length,
          `${qualified}.${orgColumn.column_name} must reference organizations(id)`,
        ).toBe(1);
      }
    }
  });

  it("the tenant vocabulary is extinct: no column, index, or constraint carries it", async () => {
    // Columns — EVERY schema and every relation kind (partitioned children
    // included: information_schema.columns lists each child).
    const columns = await t.db.execute(sql`
      SELECT table_schema, table_name, column_name FROM information_schema.columns
      WHERE table_schema IN ('public', 'restricted') AND column_name LIKE '%tenant%'
    `);
    expect(columns.rows, "tenant-named columns").toHaveLength(0);

    // Index names — pg_indexes covers partitioned children's cloned indexes.
    const indexes = await t.db.execute(sql`
      SELECT schemaname, indexname FROM pg_indexes
      WHERE schemaname IN ('public', 'restricted') AND indexname LIKE '%tenant%'
    `);
    expect(indexes.rows, "tenant-named indexes").toHaveLength(0);

    // Constraint names — pg_constraint rows exist per child for cloned FKs.
    const constraints = await t.db.execute(sql`
      SELECT cl.relname, c.conname
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname IN ('public', 'restricted') AND c.conname LIKE '%tenant%'
    `);
    expect(constraints.rows, "tenant-named constraints").toHaveLength(0);

    // Function bodies/signatures — the resolve_api_credential /
    // one-shot-trigger class of runtime breakage stays impossible to
    // reintroduce silently.
    const functions = await t.db.execute(sql`
      SELECT p.proname FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname IN ('public', 'restricted')
        AND p.prokind IN ('f', 'p')
        AND pg_get_functiondef(p.oid) ILIKE '%tenant%'
    `);
    expect(functions.rows, "tenant-referencing functions").toHaveLength(0);
  });

  it("every partitioned child of notification_deliveries carries the organization axis, and the retired one never returns", async () => {
    // ADD/DROP COLUMN on a partitioned parent cascades, but pin it
    // explicitly: children are created by partition maintenance and must
    // inherit the CURRENT shape — organization_id present,
    // tenant_id gone for good.
    const children = await t.db.execute(sql`
      SELECT c.relname AS child FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = 'notification_deliveries'
    `);
    expect(children.rows.length).toBeGreaterThan(0);
    const columns = await t.db.execute(sql`
      SELECT c.relname AS child, col.column_name FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
      JOIN information_schema.columns col
        ON col.table_name = c.relname AND col.column_name IN ('tenant_id', 'organization_id')
      WHERE p.relname = 'notification_deliveries'
    `);
    expect(columns.rows.map((row) => (row as { column_name: string }).column_name).sort()).toEqual(
      children.rows.map(() => "organization_id"),
    );
  });
});

describe("capture read-model indexes (schema metadata)", () => {
  it("the composite indexes exist with the expected columns in the expected order, including the organization-free reconstructions", async () => {
    const expected: Record<string, string[]> = {
      // Org-attributed capture read models keep their organization-leading shapes.
      impressions_organization_id_item_kind_item_ref_occurred_at_idx: [
        "organization_id",
        "item_kind",
        "item_ref",
        "occurred_at",
      ],
      interests_organization_id_person_token_job_id_idx: [
        "organization_id",
        "person_token",
        "job_id",
      ],
      interests_organization_id_job_id_idx: ["organization_id", "job_id"],
      // Indexes that carry no organization column.
      consent_records_person_token_idx: ["person_token"],
      notification_deliveries_inbox_read_idx: ["kind", "channel", "recipient_token", "occurred_at"],
      notification_deliveries_kind_occurred_at_idx: ["kind", "occurred_at"],
      notification_deliveries_occurred_at_id_idx: ["occurred_at", "id"],
      // A non-unique lookup index: the dedupe lock is the notification_dedupe ledger's composite
      // PK.
      notification_deliveries_dedupe_lookup_idx: [
        "recipient_token",
        "kind",
        "channel",
        "dedupe_key",
      ],
      notification_dedupe_pk: ["recipient_token", "kind", "channel", "dedupe_key"],
      persons_email_unique: ["email"],
      persons_updated_at_id_idx: ["updated_at", "id"],
      notification_preferences_cell_unique: ["person_id", "kind", "channel"],
      drafting_instructions_person_moment_unique: ["person_id", "moment"],
      conversation_reply_drafts_thread_person_unique: ["thread_id", "person_id"],
      conversation_reply_drafts_person_id_idx: ["person_id"],
      conversation_reply_drafts_message_id_idx: ["message_id"],
      reply_assist_consents_active_unique: ["person_id"],
      reply_assist_consents_person_id_idx: ["person_id"],
      interest_note_drafts_person_job_unique: ["person_id", "job_id"],
      interest_note_drafts_job_id_idx: ["job_id"],
      conversation_asked_facts_person_message_section_unique: [
        "person_id",
        "message_id",
        "section_id",
      ],
      conversation_asked_facts_thread_id_idx: ["thread_id"],
      conversation_asked_facts_message_id_idx: ["message_id"],
      availability_slots_person_starts_at_idx: ["person_id", "starts_at"],
      suggestion_dismissals_person_idx: ["person_id"],
      profile_import_sources_person_created_at_idx: ["person_id", "created_at"],
    };
    for (const [indexName, columns] of Object.entries(expected)) {
      const result = await t.db.execute(sql`
        SELECT a.attname AS column_name
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
        WHERE c.relname = ${indexName}
        ORDER BY k.ord
      `);
      const actual = result.rows.map((r) => (r as { column_name: string }).column_name);
      expect(actual, indexName).toEqual(columns);
    }
  });
});

describe("persons.subject_token", () => {
  it("is auto-generated, unique, and distinct from the primary key", async () => {
    const person = first(await t.db.insert(persons).values({ name: "T", resume }).returning());
    expect(person.subjectToken).toBeTruthy();
    expect(person.subjectToken).not.toBe(person.id);

    await expectDbError(
      t.db.insert(persons).values({
        name: "U",
        resume,
        subjectToken: person.subjectToken,
      }),
      /persons_subject_token_unique/,
    );
  });
});

describe("profile_versions", () => {
  it("rejects a duplicate (person_id, version)", async () => {
    const person = first(await t.db.insert(persons).values({ name: "T", resume }).returning());
    await t.db.insert(profileVersions).values({ personId: person.id, version: 1, resume });
    await expectDbError(
      t.db.insert(profileVersions).values({ personId: person.id, version: 1, resume }),
      /profile_versions_person_id_version_unique/,
    );
  });

  it("is cascade-deleted with its person", async () => {
    const person = first(await t.db.insert(persons).values({ name: "T", resume }).returning());
    await t.db.insert(profileVersions).values({ personId: person.id, version: 1, resume });
    await t.db.delete(persons).where(eq(persons.id, person.id));
    expect(await t.db.select().from(profileVersions)).toHaveLength(0);
  });
});

interface CaptureCase {
  name: string;
  // biome-ignore lint/suspicious/noExplicitAny: parameterized over heterogeneous capture tables.
  table: any;
  row: Record<string, unknown>;
}

/** One minimal valid row for some of the append-only tables (tokens are arbitrary uuids). */
function captureRows(organization: string): CaptureCase[] {
  const token = crypto.randomUUID();
  const occurredAt = new Date();
  // Org-attributed capture rows still carry the org axis; person-owned
  // capture rows are organization-free.
  const base = { provenance: "observed" as const, occurredAt };
  const orgBase = { ...base, organizationId: organization };
  return [
    {
      name: "impressions",
      table: impressions,
      row: {
        ...orgBase,
        viewerToken: token,
        itemKind: "job" as const,
        itemRef: crypto.randomUUID(),
        surface: "search",
        rank: 1,
        setHash: "abc123",
        rankerVersion: "v0",
      },
    },
    {
      name: "interests",
      table: interests,
      row: {
        ...orgBase,
        actorToken: token,
        direction: "person_to_job" as const,
        personToken: token,
        jobId: crypto.randomUUID(),
        kind: "interested",
      },
    },
    {
      name: "contact_share_records",
      table: contactShareRecords,
      row: {
        ...base,
        personToken: token,
        granteeOrganizationId: organization,
        subject: "email",
        grantTrigger: "request",
      },
    },
    {
      name: "availability_signals",
      table: availabilitySignals,
      row: { ...base, personToken: token, kind: "actively_looking" },
    },
    {
      name: "match_outcomes",
      table: matchOutcomes,
      row: { ...orgBase, personToken: token, jobId: crypto.randomUUID(), kind: "agreed" },
    },
    {
      name: "verification_annotations",
      table: verificationAnnotations,
      row: {
        ...base,
        personToken: token,
        claimPath: "work[0].name",
        state: "verified" as const,
        method: "document_review" as const,
        verifiedAt: occurredAt,
        verifiedByToken: crypto.randomUUID(),
        issuerTrustLevel: "trusted" as const,
      },
    },
  ];
}

describe("capture layer is append-only", () => {
  it("the live catalog's trigger-locked tables are exactly APPEND_ONLY_TABLES — both directions", async () => {
    // Partition children inherit a clone of the parent's trigger (tgparentid
    // <> 0); only the parents count, so the set reads as the declaration does.
    const result = await t.db.execute(sql`
      SELECT DISTINCT c.relname AS table_name
      FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT tg.tgisinternal
        AND tg.tgparentid = 0
        AND n.nspname = 'public'
        AND tg.tgname ~ '_forbid_mutation$'
    `);
    const locked = (result.rows as { table_name: string }[]).map((row) => row.table_name).sort();
    expect(locked).toEqual([...APPEND_ONLY_TABLES].sort());
  });

  const samples = captureRows("")
    .map(({ name }) => name)
    .join(", ");
  it(`accepts INSERT but raises on UPDATE and DELETE for ${samples}`, async () => {
    for (const { name, table, row } of captureRows(organizationId)) {
      const returned = (await t.db.insert(table).values(row).returning()) as { id: string }[];
      const inserted = first(returned);
      expect(inserted.id, name).toBeTruthy();

      await expectDbError(
        t.db.execute(sql.raw(`UPDATE ${name} SET provenance = 'inferred'`)),
        /append-only/,
        `${name} UPDATE`,
      );

      await expectDbError(
        t.db.execute(sql.raw(`DELETE FROM ${name}`)),
        /append-only/,
        `${name} DELETE`,
      );

      const countResult = await t.db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${name}`));
      expect((first(countResult.rows) as { n: number }).n, name).toBe(1);
    }
  });
});

describe("capture layer is PII-free (schema metadata)", () => {
  const allowedColumns: Record<string, string[]> = {
    impressions: [
      "id",
      "organization_id",
      "provenance",
      "occurred_at",
      "created_at",
      "viewer_token",
      "item_kind",
      "item_ref",
      "surface",
      "rank",
      "set_hash",
      "ranker_version",
      "score",
      "context",
    ],
    interests: [
      "id",
      "organization_id",
      "provenance",
      "occurred_at",
      "created_at",
      "actor_token",
      "direction",
      "person_token",
      "job_id",
      "kind",
      "rationale",
      "note",
    ],
    availability_signals: [
      "id",
      "provenance",
      "occurred_at",
      "created_at",
      "person_token",
      "kind",
      "effective_from",
    ],
    match_outcomes: [
      "id",
      "organization_id",
      "provenance",
      "occurred_at",
      "created_at",
      "person_token",
      "job_id",
      // The seat's agreement axis (0221, ADR-0066): an opaque seat key beside job_id, not PII.
      "agreement_id",
      "kind",
      "detail",
    ],
    verification_annotations: [
      "id",
      "provenance",
      "occurred_at",
      "created_at",
      "person_token",
      "claim_path",
      "state",
      "method",
      "verified_at",
      "verified_by_token",
      "issuer_trust_level",
      "evidence_ref",
    ],
  };

  it("capture tables carry exactly the allowlisted columns (no name/email/PII)", async () => {
    for (const [table, allowed] of Object.entries(allowedColumns)) {
      const result = await t.db.execute(sql`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${table}
      `);
      const actual = result.rows.map((r) => (r as { column_name: string }).column_name).sort();
      expect(actual, table).toEqual([...allowed].sort());
    }
  });

  it("capture tables have no foreign key to persons", async () => {
    const captureTables = Object.keys(allowedColumns);
    const result = await t.db.execute(sql`
      SELECT tc.table_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.constraint_column_usage ccu
        ON tc.constraint_name = ccu.constraint_name AND tc.constraint_schema = ccu.constraint_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND ccu.table_name = 'persons'
    `);
    const referencingPersons = result.rows.map((r) => (r as { table_name: string }).table_name);
    for (const table of captureTables) {
      expect(referencingPersons, `${table} must not FK persons`).not.toContain(table);
    }
  });
});

describe("restricted.protected_attributes", () => {
  it("lives in the restricted schema and allows UPDATE and DELETE (no append-only trigger)", async () => {
    const inSchema = await t.db.execute(sql`
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'restricted' AND table_name = 'protected_attributes'
    `);
    expect(inSchema.rows).toHaveLength(1);

    const person = first(await t.db.insert(persons).values({ name: "T", resume }).returning());
    const attribute = first(
      await t.db
        .insert(protectedAttributes)
        .values({ personId: person.id, kind: "gender" })
        .returning(),
    );
    await expect(
      t.db
        .update(protectedAttributes)
        .set({ consentRef: "consent-1" })
        .where(eq(protectedAttributes.id, attribute.id)),
    ).resolves.toBeDefined();
    await expect(
      t.db.delete(protectedAttributes).where(eq(protectedAttributes.id, attribute.id)),
    ).resolves.toBeDefined();
    expect(await t.db.select().from(protectedAttributes)).toHaveLength(0);
  });
});

describe("deletePerson (erasure sweep)", () => {
  it("removes the person, versions, chunks, and protected attributes; capture rows survive unlinkably", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Erase Me", email: "erase@x.test", resume })
        .returning(),
    );
    await t.db.insert(profileVersions).values({ personId: person.id, version: 1, resume });
    await t.db.insert(chunks).values({
      ownerType: "person",
      ownerId: person.id,
      source: "resume",
      section: "summary",
      text: "senior engineer",
      embedding,
      embeddingModel: "fake-model",
      embeddingDims: EMBEDDING_DIMENSIONS,
    });
    await t.db.insert(protectedAttributes).values({ personId: person.id, kind: "gender" });
    await t.db.insert(availabilitySignals).values({
      provenance: "provided",
      occurredAt: new Date(),
      personToken: person.subjectToken,
      kind: "actively_looking",
    });

    await deletePerson(t.db, person.id);

    expect(await t.db.select().from(persons)).toHaveLength(0);
    expect(await t.db.select().from(profileVersions)).toHaveLength(0);
    expect(await t.db.select().from(chunks)).toHaveLength(0);
    expect(await t.db.select().from(protectedAttributes)).toHaveLength(0);

    // The capture row survives — but its token resolves to no person.
    const signals = await t.db.select().from(availabilitySignals);
    expect(signals).toHaveLength(1);
    const resolved = await t.db
      .select()
      .from(persons)
      .where(eq(persons.subjectToken, first(signals).personToken));
    expect(resolved).toHaveLength(0);
  });
});
