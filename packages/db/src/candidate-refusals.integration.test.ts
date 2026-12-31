import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  addCandidateRefusal,
  CandidateRefusalRefusedError,
  confirmCandidateRefusalSuggestion,
  dismissCandidateRefusalSuggestion,
  listCandidateRefusalHistoryForPerson,
  listCandidateRefusals,
  listCandidateRefusalSuggestions,
  revokeCandidateRefusal,
} from "./candidate-refusals";
import { createOrganization, renameOrganization } from "./org";
import {
  candidacies,
  candidateRefusalSuggestionDismissals,
  candidateRefusals,
  jobs,
  notificationDeliveries,
  organizationKnownNames,
  organizations,
  persons,
  requisitions,
  threads,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/** Real-database tests for the candidate-refusal choke points (ADR-0137), as required by ADR-0056. */

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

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
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

async function seedPerson(name = "Test Person") {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
}

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CandidateRefusalRefusedError);
  expect((error as CandidateRefusalRefusedError).reason).toBe(reason);
}

describe("addCandidateRefusal / revokeCandidateRefusal", () => {
  it("rides the add → idempotent re-add → revoke (history kept) → re-add roundtrip", async () => {
    const person = await seedPerson();
    const ref = { personId: person.id, refusedOrgId: otherOrganizationId };

    const added = await addCandidateRefusal(t.db, ref);
    expect(added.refusedOrgId).toBe(otherOrganizationId);
    expect(added.revokedAt).toBeNull();

    // Idempotent: the same active row comes back, nothing new is written.
    const again = await addCandidateRefusal(t.db, ref);
    expect(again.id).toBe(added.id);
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);

    // Revoke by ROW id is one-shot and keeps the history row readable.
    const revoked = await revokeCandidateRefusal(t.db, {
      personId: person.id,
      refusalId: added.id,
    });
    expect(revoked?.id).toBe(added.id);
    expect(revoked?.revokedAt).toBeInstanceOf(Date);
    const rows = await t.db.select().from(candidateRefusals);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revokedAt).not.toBeNull();

    expect(
      await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: added.id }),
    ).toBeNull();

    // Re-add appends a NEW row; two historical rows, one active.
    const readded = await addCandidateRefusal(t.db, ref);
    expect(readded.id).not.toBe(added.id);
    expect(readded.revokedAt).toBeNull();
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(2);
    const active = await listCandidateRefusals(t.db, person.id);
    expect(active).toHaveLength(1);
    expect(active[0]?.id).toBe(readded.id);
  });

  it("listCandidateRefusalHistoryForPerson: every designation newest first, revoked rows kept, the person's words carried — a revocation adds no row, a re-designation adds one", async () => {
    const person = await seedPerson();
    const other = await seedPerson("Other Person");
    const first = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: organizationId,
    });
    await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: first.id });
    // The re-designation, typed this time — the row keeps THOSE words.
    const second = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Unlisted Trading",
    });
    await addCandidateRefusal(t.db, { personId: other.id, refusedOrgId: otherOrganizationId });

    const history = await listCandidateRefusalHistoryForPerson(t.db, person.id);
    expect(history.map((row) => row.id)).toEqual([second.id, first.id]);
    expect(history.map((row) => row.companyName)).toEqual(["Unlisted Trading", "organization A"]);
    expect(history.every((row) => row.createdAt instanceof Date)).toBe(true);
    // Only the person's own rows; garbage never reaches the uuid column.
    expect(await listCandidateRefusalHistoryForPerson(t.db, other.id)).toHaveLength(1);
    expect(await listCandidateRefusalHistoryForPerson(t.db, "not-a-uuid")).toEqual([]);
  });

  it("snapshots the org's official name at designation time — a rename moves neither the stored snapshot nor the block's FK; a re-designation snapshots the CURRENT name", async () => {
    const person = await seedPerson();
    const ref = { personId: person.id, refusedOrgId: otherOrganizationId };

    const added = await addCandidateRefusal(t.db, ref);
    expect(added.companyName).toBe("organization B");

    await t.db
      .update(organizations)
      .set({ name: "Renamed organization B" })
      .where(eq(organizations.id, otherOrganizationId));
    // The stored row keeps what the person designated…
    const [stored] = await listCandidateRefusals(t.db, person.id);
    expect(stored?.companyName).toBe("organization B");
    // …and the idempotent re-add returns that same row, not a re-snapshot.
    expect((await addCandidateRefusal(t.db, ref)).companyName).toBe("organization B");

    // A NEW designation (after revoke) copies the name in force at ITS moment,
    // so history reads what each act actually named.
    await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: added.id });
    const readded = await addCandidateRefusal(t.db, ref);
    expect(readded.companyName).toBe("Renamed organization B");
    // The block follows the org id, not the snapshot: the new active row still
    // keys the renamed org's FK.
    expect(readded.refusedOrgId).toBe(otherOrganizationId);
  });

  it("ruling 9: excluding an organization writes only a refusal and preserves active candidacies and live threads", async () => {
    const person = await seedPerson();
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Founding SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding SRE",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    const seat = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, jobId: job.id, state: "open" })
        .returning(),
    );
    await t.db.insert(candidacies).values({
      organizationId,
      requisitionId: seat.id,
      personId: person.id,
      state: "interviewing",
      appliedAt: new Date(),
      stateChangedAt: new Date(),
    });
    await t.db.insert(threads).values({ organizationId });
    const candidaciesBefore = await t.db.select().from(candidacies);
    const threadsBefore = await t.db.select().from(threads);

    await addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: organizationId });

    // Future matching stops at the eligibility seam (pinned in the rag match
    // suite); the running engagement's rows do not move by one byte here —
    // Closing the candidacy retains the room's withdrawal action.
    expect(await t.db.select().from(candidacies)).toEqual(candidaciesBefore);
    expect(await t.db.select().from(threads)).toEqual(threadsBefore);
    expect(await listCandidateRefusals(t.db, person.id)).toHaveLength(1);
  });

  it("refuses missing targets typed with ZERO writes; garbage org ids never reach the FK", async () => {
    const person = await seedPerson();
    await expectRefusal(
      addCandidateRefusal(t.db, {
        personId: "3b1f4f2e-0000-0000-0000-000000000000",
        refusedOrgId: otherOrganizationId,
      }),
      "person_not_found",
    );
    await expectRefusal(
      addCandidateRefusal(t.db, {
        personId: person.id,
        refusedOrgId: "3b1f4f2e-0000-0000-0000-000000000000",
      }),
      "refused_org_not_found",
    );
    await expectRefusal(
      addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: "garbage" }),
      "refused_org_not_found",
    );
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(0);
    // Revoking with garbage is the same no-op as an inactive row (no oracle).
    expect(
      await revokeCandidateRefusal(t.db, {
        personId: person.id,
        refusalId: "garbage",
      }),
    ).toBeNull();
  });

  it("revoke is ROW-id keyed: a name-only row leaves by the same door, and a foreign row is an untouchable no-op", async () => {
    const person = await seedPerson();
    const bystander = await seedPerson("Bystander");
    const bound = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: otherOrganizationId,
    });
    const nameOnly = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Unlisted Trading",
    });
    expect(nameOnly.refusedOrgId).toBeNull();

    // Another person's id never revokes this row — the person predicate
    // scopes the write, and the answer is the same no-op as a missing row.
    expect(
      await revokeCandidateRefusal(t.db, { personId: bystander.id, refusalId: bound.id }),
    ).toBeNull();
    expect(await listCandidateRefusals(t.db, person.id)).toHaveLength(2);

    // The name-only row revokes through the SAME door as the bound one.
    const revokedNameOnly = await revokeCandidateRefusal(t.db, {
      personId: person.id,
      refusalId: nameOnly.id,
    });
    expect(revokedNameOnly?.id).toBe(nameOnly.id);
    const revokedBound = await revokeCandidateRefusal(t.db, {
      personId: person.id,
      refusalId: bound.id,
    });
    expect(revokedBound?.id).toBe(bound.id);
    expect(await listCandidateRefusals(t.db, person.id)).toHaveLength(0);
  });
});

describe("certain name matches and name-only entries on addition (ADR-0203 ruling 3)", () => {
  async function seedOrg(name: string) {
    return first(await t.db.insert(organizations).values({ name }).returning());
  }

  it("exactly ONE certain match binds at add time — refused_org_id set, company_name = the typed words", async () => {
    const person = await seedPerson();
    const hoge = await seedOrg("株式会社Hoge");

    // Missing legal forms, width variants and prefix or suffix placement still match with certainty.
    const added = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "ｈｏｇｅ 株式会社",
    });
    expect(added.refusedOrgId).toBe(hoge.id);
    expect(added.companyName).toBe("ｈｏｇｅ 株式会社");
  });

  it("zero, several, and form-disagreeing matches stay NAME-ONLY (refused_org_id NULL)", async () => {
    const person = await seedPerson();
    await seedOrg("株式会社Hoge");
    await seedOrg("Hoge株式会社"); // certainly matches the first — a bare "Hoge" is ambiguous

    const unmatched = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Unknown Company",
    });
    expect(unmatched.refusedOrgId).toBeNull();
    expect(unmatched.companyName).toBe("Unknown Company");

    const ambiguous = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Hoge",
    });
    expect(ambiguous.refusedOrgId).toBeNull();

    // Form disagreement: 有限会社Hoge is NOT 株式会社Hoge.
    const formMismatch = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "有限会社Hoge",
    });
    expect(formMismatch.refusedOrgId).toBeNull();
  });

  it("a unique certain match binds even behind twenty form-disagreeing twins (the shared read's cap counts certain candidates)", async () => {
    const person = await seedPerson();
    for (let i = 0; i < 20; i += 1) await seedOrg("有限会社Hoge");
    const hoge = await seedOrg("株式会社Hoge");
    const added = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "(株)Hoge",
    });
    expect(added.refusedOrgId).toBe(hoge.id);
  });

  it("retyping an existing name including spelling variants leaves its name-only row unchanged", async () => {
    const person = await seedPerson();
    const added = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "未登録商事",
    });
    expect(added.refusedOrgId).toBeNull();

    // Same words modulo width/whitespace/case — certain match → no second row.
    const again = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "未登録　商事",
    });
    expect(again.id).toBe(added.id);
    // The person's original words stay — a fold never rewrites the snapshot.
    expect(again.companyName).toBe("未登録商事");
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);

    // A legal-form variant of the same core also folds (one side form-free).
    const withForm = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "株式会社未登録商事",
    });
    expect(withForm.id).toBe(added.id);
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);
  });

  it("picking an exact match binds the existing name-only row and preserves the person's words", async () => {
    const person = await seedPerson();
    const hogeA = await seedOrg("株式会社Hoge");
    await seedOrg("Hoge株式会社");

    // Ambiguous typed add → name-only.
    const nameOnly = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Hoge",
    });
    expect(nameOnly.refusedOrgId).toBeNull();

    // The person then PICKS org A: the existing row binds, no new row.
    const bound = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: hogeA.id,
    });
    expect(bound.id).toBe(nameOnly.id);
    expect(bound.refusedOrgId).toBe(hogeA.id);
    expect(bound.companyName).toBe("Hoge");
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);
  });

  it("adding a uniquely resolvable name also binds the existing matching row", async () => {
    const person = await seedPerson();
    const hogeA = await seedOrg("株式会社Hoge");
    const hogeB = await seedOrg("Hoge株式会社");

    const nameOnly = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Hoge",
    });
    expect(nameOnly.refusedOrgId).toBeNull();

    // Org B renames out of the collision; the same words now match ONE org.
    await t.db
      .update(organizations)
      .set({ name: "Another Company" })
      .where(eq(organizations.id, hogeB.id));
    const bound = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "株式会社Hoge",
    });
    expect(bound.id).toBe(nameOnly.id);
    expect(bound.refusedOrgId).toBe(hogeA.id);
    // Keep the existing wording to preserve the person's own words.
    expect(bound.companyName).toBe("Hoge");
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);
  });

  it("an active bound row absorbs a matching name without changes", async () => {
    const person = await seedPerson();
    const hoge = await seedOrg("株式会社Hoge");
    const picked = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: hoge.id,
    });
    const again = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Hoge",
    });
    expect(again.id).toBe(picked.id);
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);
  });

  it("a bare legal form has an empty core: it binds nothing and folds with nothing but its own spelling", async () => {
    const person = await seedPerson();
    await seedOrg("株式会社Hoge");
    const bare = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "株式会社",
    });
    expect(bare.refusedOrgId).toBeNull();
    // A second bare add of the SAME spelling still no-ops on the key backstop
    // re-read (empty cores never certain-match, key equality catches it).
    const again = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "株式会社",
    });
    expect(again.id).toBe(bare.id);
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);
  });

  it("the name-key backstop refuses a same-key double insert outside the choke", async () => {
    const person = await seedPerson();
    await t.db
      .insert(candidateRefusals)
      .values({ personId: person.id, refusedOrgId: null, companyName: "Unlisted Trading" });
    const error = await t.db
      .insert(candidateRefusals)
      .values({ personId: person.id, refusedOrgId: null, companyName: "UnlistedTrading" })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    // drizzle wraps the pg error; the constraint that fired sits in `cause`.
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).cause)).toMatch(/candidate_refusals_name_only_active_unique/);
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);
  });

  it("listCandidateRefusals joins the current official name for bound rows after renames and null for unbound rows", async () => {
    const person = await seedPerson();
    const hoge = await seedOrg("Original Business");
    await addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: hoge.id });
    await addCandidateRefusal(t.db, { personId: person.id, companyName: "Unlisted Trading" });

    await t.db
      .update(organizations)
      .set({ name: "Renamed Business" })
      .where(eq(organizations.id, hoge.id));

    const rows = await listCandidateRefusals(t.db, person.id);
    expect(rows).toHaveLength(2);
    const bound = rows.find((row) => row.refusedOrgId === hoge.id);
    // The words the person chose stay; the annotation source is live.
    expect(bound?.companyName).toBe("Original Business");
    expect(bound?.officialName).toBe("Renamed Business");
    const nameOnly = rows.find((row) => row.refusedOrgId === null);
    expect(nameOnly?.companyName).toBe("Unlisted Trading");
    expect(nameOnly?.officialName).toBeNull();
  });
});

describe("declared known names extend certain matching (ADR-0203 ruling 4)", () => {
  async function seedOrg(name: string) {
    return first(await t.db.insert(organizations).values({ name }).returning());
  }
  async function declareName(organizationId: string, name: string) {
    await t.db.insert(organizationKnownNames).values({ organizationId, name });
  }

  it("a typed name certainly matching ONE org's declaration binds — company_name = the typed words", async () => {
    const person = await seedPerson();
    const org = await seedOrg("日本マクドナルド株式会社");
    await declareName(org.id, "マクドナルド");

    const added = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "マクドナルド",
    });
    expect(added.refusedOrgId).toBe(org.id);
    expect(added.companyName).toBe("マクドナルド");
    // The bound row renders with the LIVE official name, not the declaration.
    expect(added.officialName).toBe("日本マクドナルド株式会社");
  });

  it("TWO orgs declaring the same name make the match ambiguous — NULL row, never a guess", async () => {
    const person = await seedPerson();
    const a = await seedOrg("Company A");
    const b = await seedOrg("Company B");
    await declareName(a.id, "Shared Brand");
    await declareName(b.id, "Shared Brand");

    const added = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Shared Brand",
    });
    expect(added.refusedOrgId).toBeNull();
  });

  it("an official-name match plus a DIFFERENT org's declaration match is ambiguous too (dedupe is by org)", async () => {
    const person = await seedPerson();
    await seedOrg("株式会社Hoge");
    const other = await seedOrg("Another Company");
    await declareName(other.id, "Hoge");

    const added = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Hoge",
    });
    expect(added.refusedOrgId).toBeNull();
  });

  it("kana spelling differences remain insufficient for a certain declared match (ruling 3)", async () => {
    const person = await seedPerson();
    const org = await seedOrg("日本マクドナルド株式会社");
    await declareName(org.id, "マクドナルド");

    const added = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "まくどなるど",
    });
    expect(added.refusedOrgId).toBeNull();
  });

  it("picking an organization binds a name-only row containing its declared name", async () => {
    const person = await seedPerson();
    const org = await seedOrg("日本マクドナルド株式会社");
    // Declared AFTER the row existed — the declaration is consulted at the
    // pick moment, not replayed backwards.
    const nameOnly = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "マクドナルド",
    });
    expect(nameOnly.refusedOrgId).toBeNull();
    await declareName(org.id, "マクドナルド");

    const bound = await addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: org.id });
    expect(bound.id).toBe(nameOnly.id);
    expect(bound.refusedOrgId).toBe(org.id);
    expect(bound.companyName).toBe("マクドナルド");
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);
  });

  it("adding a matching declaration leaves existing name-only rows unchanged", async () => {
    const person = await seedPerson();
    const org = await seedOrg("日本マクドナルド株式会社");
    const nameOnly = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "マクドナルド",
    });
    expect(nameOnly.refusedOrgId).toBeNull();

    await declareName(org.id, "マクドナルド");

    const [row] = await t.db
      .select()
      .from(candidateRefusals)
      .where(eq(candidateRefusals.id, nameOnly.id));
    expect(row?.refusedOrgId).toBeNull();
  });
});

describe("certain matches on later registration and renaming (ADR-0203 ruling 3)", () => {
  const founder = (email: string) => ({
    founderName: "Founder",
    email,
    passwordHash: "scrypt-placeholder",
  });

  it("registration binds a prior matching name atomically, preserves wording and return shape, joins the live name and publishes nothing", async () => {
    const person = await seedPerson();
    const nameOnly = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "株式会社 Newco",
    });
    expect(nameOnly.refusedOrgId).toBeNull();

    const created = await createOrganization(t.db, {
      name: "株式会社Newco",
      ...founder("founder@example.com"),
    });
    expect(Object.keys(created).sort()).toEqual([
      "organizationId",
      "personCreated",
      "personId",
      "staffUserId",
    ]);

    expect(await listCandidateRefusals(t.db, person.id)).toMatchObject([
      {
        id: nameOnly.id,
        refusedOrgId: created.organizationId,
        companyName: "株式会社 Newco",
        officialName: "株式会社Newco",
      },
    ]);
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("registration binds only the control while leaving same-core twins, kana differences and conflicting legal forms unbound", async () => {
    const person = await seedPerson();
    const twinWords = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Dupco",
    });
    const kanaWords = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "ニューコ",
    });
    const formWords = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "有限会社Formco",
    });
    const soloWords = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Solo Co",
    });
    // A raw insert registers nothing through the choke, so the twin's
    // arrival leaves the row name-only and the NEXT registration sees two.
    await t.db.insert(organizations).values({ name: "Dupco" });

    await createOrganization(t.db, { name: "Dupco", ...founder("dup@example.com") });
    await createOrganization(t.db, { name: "にゅーこ", ...founder("kana@example.com") });
    await createOrganization(t.db, { name: "株式会社Formco", ...founder("form@example.com") });
    const solo = await createOrganization(t.db, { name: "SoloCo", ...founder("solo@example.com") });

    expect(
      (await listCandidateRefusals(t.db, person.id)).map((row) => [row.id, row.refusedOrgId]),
    ).toEqual([
      [twinWords.id, null],
      [kanaWords.id, null],
      [formWords.id, null],
      [soloWords.id, solo.organizationId],
    ]);
  });

  it("renaming binds the new name and resolves old rows to the remaining unique twin", async () => {
    const person = await seedPerson();
    const twinA = first(
      await t.db.insert(organizations).values({ name: "株式会社Twin" }).returning(),
    );
    const twinB = first(
      await t.db.insert(organizations).values({ name: "Twin株式会社" }).returning(),
    );
    const ambiguous = await addCandidateRefusal(t.db, { personId: person.id, companyName: "Twin" });
    const future = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Renamed Co",
    });
    expect([ambiguous.refusedOrgId, future.refusedOrgId]).toEqual([null, null]);

    const renamed = await renameOrganization(
      t.db,
      { organizationId: twinA.id },
      { name: "Renamed Co" },
    );
    expect(renamed).toEqual({ id: twinA.id, name: "Renamed Co" });

    expect(
      (await listCandidateRefusals(t.db, person.id)).map((row) => [
        row.id,
        row.refusedOrgId,
        row.officialName,
      ]),
    ).toEqual([
      [ambiguous.id, twinB.id, "Twin株式会社"],
      [future.id, twinA.id, "Renamed Co"],
    ]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("renaming updates only the live annotation on an existing binding without duplicating the row", async () => {
    const person = await seedPerson();
    const bound = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: organizationId,
    });

    await renameOrganization(t.db, { organizationId }, { name: "organization A renamed" });

    expect(await listCandidateRefusals(t.db, person.id)).toMatchObject([
      {
        id: bound.id,
        refusedOrgId: organizationId,
        companyName: "organization A",
        officialName: "organization A renamed",
      },
    ]);
  });

  it("preserves the name-only row beside an active binding without violating partial uniqueness", async () => {
    const person = await seedPerson();
    const bound = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: organizationId,
    });
    const nameOnly = await addCandidateRefusal(t.db, { personId: person.id, companyName: "Orgco" });
    expect(nameOnly.refusedOrgId).toBeNull();

    await renameOrganization(t.db, { organizationId }, { name: "Orgco" });

    expect(
      (await listCandidateRefusals(t.db, person.id)).map((row) => [
        row.id,
        row.refusedOrgId,
        row.officialName,
      ]),
    ).toEqual([
      [bound.id, organizationId, "Orgco"],
      [nameOnly.id, null, null],
    ]);
  });

  it("another organization's declared name with the same core makes the rename ambiguous and prevents binding", async () => {
    const person = await seedPerson();
    const nameOnly = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Brandco",
    });
    expect(nameOnly.refusedOrgId).toBeNull();
    await t.db
      .insert(organizationKnownNames)
      .values({ organizationId: otherOrganizationId, name: "Brandco" });

    await renameOrganization(t.db, { organizationId }, { name: "Brandco" });

    expect((await listCandidateRefusals(t.db, person.id)).map((row) => row.refusedOrgId)).toEqual([
      null,
    ]);
  });

  it("migration: the late-match probe's partial expression index exists after replay", async () => {
    const result = await t.db.execute(
      sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'candidate_refusals_name_only_core_idx'`,
    );
    expect((result.rows as Array<{ indexdef: string }>).map((row) => row.indexdef)).toEqual([
      "CREATE INDEX candidate_refusals_name_only_core_idx ON public.candidate_refusals USING btree (mw_company_name_core(company_name)) WHERE ((refused_org_id IS NULL) AND (revoked_at IS NULL))",
    ]);
  });
});

describe("company suggestions below the certain match threshold (ADR-0203 ruling 3)", () => {
  async function seedOrg(name: string): Promise<string> {
    return first(await t.db.insert(organizations).values({ name }).returning()).id;
  }
  async function dismissals(): Promise<Array<{ personId: string; dismissedOrgId: string }>> {
    return (await t.db.select().from(candidateRefusalSuggestionDismissals)).map((row) => ({
      personId: row.personId,
      dismissedOrgId: row.dismissedOrgId,
    }));
  }

  it("migration: the dismissal rows die with the person and with the organization (AC1)", async () => {
    const person = await seedPerson();
    const other = await seedPerson("Other");
    await dismissCandidateRefusalSuggestion(t.db, {
      personId: person.id,
      organizationId: organizationId,
    });
    await dismissCandidateRefusalSuggestion(t.db, {
      personId: other.id,
      organizationId: otherOrganizationId,
    });
    await t.db.delete(persons).where(eq(persons.id, person.id));
    expect(await dismissals()).toEqual([
      { personId: other.id, dismissedOrgId: otherOrganizationId },
    ]);
    await t.db.delete(organizations).where(eq(organizations.id, otherOrganizationId));
    expect(await dismissals()).toEqual([]);
  });

  it("dismissed_at uses injected now or the database clock and preserves the first answer timestamp on retry", async () => {
    const dbNow = async (): Promise<Date> =>
      new Date(
        (await t.db.execute(sql`SELECT now() AS now`)).rows[0]?.now as string | number | Date,
      );
    const person = await seedPerson();
    const t0 = new Date("2020-01-01T00:00:00.000Z");
    const t1 = new Date("2020-01-02T00:00:00.000Z");
    const first = await dismissCandidateRefusalSuggestion(t.db, {
      personId: person.id,
      organizationId: organizationId,
      now: t0,
    });
    expect(first.dismissedAt).toEqual(t0);
    const again = await dismissCandidateRefusalSuggestion(t.db, {
      personId: person.id,
      organizationId: organizationId,
      now: t1,
    });
    expect(again.id).toBe(first.id);
    expect(again.dismissedAt).toEqual(t0);
    const stored = await t.db
      .select({ dismissedAt: candidateRefusalSuggestionDismissals.dismissedAt })
      .from(candidateRefusalSuggestionDismissals)
      .where(eq(candidateRefusalSuggestionDismissals.id, first.id));
    expect(stored).toEqual([{ dismissedAt: t0 }]);

    const before = await dbNow();
    const unstamped = await dismissCandidateRefusalSuggestion(t.db, {
      personId: person.id,
      organizationId: otherOrganizationId,
    });
    const after = await dbNow();
    expect(unstamped.dismissedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(unstamped.dismissedAt.getTime()).toBeLessThanOrEqual(after.getTime());
  });

  it("lists up to three unanswered near matches by name per row, includes both twins and skips empty rows (AC5)", async () => {
    const person = await seedPerson();
    // Four containments of `Hoge` and no certain match: the typed add stays
    // name-only and every registration is near.
    const alpha = await seedOrg("Alpha Hoge");
    const beta = await seedOrg("Hoge Beta");
    const delta = await seedOrg("Hoge Delta");
    const gamma = await seedOrg("Hoge Gamma");
    const hogeRow = await addCandidateRefusal(t.db, { personId: person.id, companyName: "Hoge" });
    expect(hogeRow.refusedOrgId).toBeNull();
    // Two organizations with the same name leave it unbound (the exact match refuses to
    // guess) — the lane offers both, in id order.
    const twins = (await Promise.all([seedOrg("Twin株式会社"), seedOrg("Twin株式会社")])).sort();
    const twinRow = await addCandidateRefusal(t.db, { personId: person.id, companyName: "Twin" });
    expect(twinRow.refusedOrgId).toBeNull();
    // A row nothing is near to is not listed at all.
    const lonely = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Unknown Trading",
    });
    expect(lonely.refusedOrgId).toBeNull();

    expect(await listCandidateRefusalSuggestions(t.db, person.id)).toEqual([
      {
        refusalId: hogeRow.id,
        suggestions: [
          { organizationId: alpha, officialName: "Alpha Hoge" },
          { organizationId: beta, officialName: "Hoge Beta" },
          { organizationId: delta, officialName: "Hoge Delta" },
        ],
      },
      {
        refusalId: twinRow.id,
        suggestions: twins.map((organizationId) => ({
          organizationId,
          officialName: "Twin株式会社",
        })),
      },
    ]);

    // Dismissing one admits the fourth. Selecting another
    // (an active BOUND row for that org) removes that one too.
    await dismissCandidateRefusalSuggestion(t.db, { personId: person.id, organizationId: alpha });
    expect((await listCandidateRefusalSuggestions(t.db, person.id))[0]?.suggestions).toEqual([
      { organizationId: beta, officialName: "Hoge Beta" },
      { organizationId: delta, officialName: "Hoge Delta" },
      { organizationId: gamma, officialName: "Hoge Gamma" },
    ]);
    await addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: beta });
    expect((await listCandidateRefusalSuggestions(t.db, person.id))[0]?.suggestions).toEqual([
      { organizationId: delta, officialName: "Hoge Delta" },
      { organizationId: gamma, officialName: "Hoge Gamma" },
    ]);
    // Another person's answers are their own: they still see the first three, `alpha` included.
    const other = await seedPerson("Other");
    await addCandidateRefusal(t.db, { personId: other.id, companyName: "Hoge" });
    expect(
      (await listCandidateRefusalSuggestions(t.db, other.id))[0]?.suggestions.map(
        (suggestion) => suggestion.organizationId,
      ),
    ).toEqual([alpha, beta, delta]);
  });

  it("includes legal-form twins and declared aliases and assigns matchedName only to aliases", async () => {
    const person = await seedPerson();
    const yugen = await seedOrg("有限会社Zeta");
    const example = await seedOrg("Example株式会社");
    await t.db
      .insert(organizationKnownNames)
      .values({ organizationId: example, name: "Zeta Brand" });
    const row = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "株式会社Zeta",
    });
    expect(row.refusedOrgId).toBeNull();
    const [listed] = await listCandidateRefusalSuggestions(t.db, person.id);
    expect(listed?.refusalId).toBe(row.id);
    expect(
      [...(listed?.suggestions ?? [])].sort((a, b) =>
        a.organizationId.localeCompare(b.organizationId),
      ),
    ).toEqual(
      [
        { organizationId: yugen, officialName: "有限会社Zeta" },
        { organizationId: example, officialName: "Example株式会社", matchedName: "Zeta Brand" },
      ].sort((a, b) => a.organizationId.localeCompare(b.organizationId)),
    );
  });

  it("acceptance binds refused_org_id without rechecking proximity, keeps the wording, joins the official name and publishes nothing (AC6)", async () => {
    const person = await seedPerson();
    const row = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Unknown Trading",
    });
    expect(row.refusedOrgId).toBeNull();
    // `organization A` is nowhere near the words: the answer is the
    // person's explicit designation and binds regardless.
    const bound = await confirmCandidateRefusalSuggestion(t.db, {
      personId: person.id,
      refusalId: row.id,
      organizationId,
    });
    expect(bound).toMatchObject({
      id: row.id,
      refusedOrgId: organizationId,
      companyName: "Unknown Trading",
      officialName: "organization A",
      revokedAt: null,
    });
    expect(await listCandidateRefusals(t.db, person.id)).toMatchObject([
      { id: row.id, refusedOrgId: organizationId, officialName: "organization A" },
    ]);
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(1);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await dismissals()).toEqual([]);
    // A bound row offers nothing.
    expect(await listCandidateRefusalSuggestions(t.db, person.id)).toEqual([]);
  });

  it("acceptance returns null without writes for invalid or unavailable rows, rejects missing organizations and merges existing active bindings (AC8)", async () => {
    const person = await seedPerson();
    const other = await seedPerson("Other");
    const nameOnly = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Unknown Trading",
    });
    const stillNameOnly = async () =>
      expect(
        first(
          await t.db.select().from(candidateRefusals).where(eq(candidateRefusals.id, nameOnly.id)),
        ),
      ).toMatchObject({ refusedOrgId: null, revokedAt: null });

    // Foreign row, malformed row id, missing row.
    expect(
      await confirmCandidateRefusalSuggestion(t.db, {
        personId: other.id,
        refusalId: nameOnly.id,
        organizationId,
      }),
    ).toBeNull();
    expect(
      await confirmCandidateRefusalSuggestion(t.db, {
        personId: person.id,
        refusalId: "not-a-uuid",
        organizationId,
      }),
    ).toBeNull();
    expect(
      await confirmCandidateRefusalSuggestion(t.db, {
        personId: person.id,
        refusalId: randomUUID(),
        organizationId,
      }),
    ).toBeNull();
    // Malformed or missing org: typed, zero-write.
    await expectRefusal(
      confirmCandidateRefusalSuggestion(t.db, {
        personId: person.id,
        refusalId: nameOnly.id,
        organizationId: "garbage",
      }),
      "refused_org_not_found",
    );
    await expectRefusal(
      confirmCandidateRefusalSuggestion(t.db, {
        personId: person.id,
        refusalId: nameOnly.id,
        organizationId: randomUUID(),
      }),
      "refused_org_not_found",
    );
    await stillNameOnly();

    // A revoked row and a bound row are not answerable.
    const revokedRow = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Other Trading",
    });
    await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: revokedRow.id });
    expect(
      await confirmCandidateRefusalSuggestion(t.db, {
        personId: person.id,
        refusalId: revokedRow.id,
        organizationId,
      }),
    ).toBeNull();
    const boundRow = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: otherOrganizationId,
    });
    expect(
      await confirmCandidateRefusalSuggestion(t.db, {
        personId: person.id,
        refusalId: boundRow.id,
        organizationId,
      }),
    ).toBeNull();
    expect(
      first(
        await t.db.select().from(candidateRefusals).where(eq(candidateRefusals.id, boundRow.id)),
      ).refusedOrgId,
    ).toBe(otherOrganizationId);
    expect(
      first(
        await t.db.select().from(candidateRefusals).where(eq(candidateRefusals.id, revokedRow.id)),
      ).refusedOrgId,
    ).toBeNull();
    await stillNameOnly();

    // The fold: an active bound row for the org already exists → the
    // name-only row is revoked and the bound row returned; no partial-unique violation.
    const picked = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: organizationId,
    });
    const folded = await confirmCandidateRefusalSuggestion(t.db, {
      personId: person.id,
      refusalId: nameOnly.id,
      organizationId,
    });
    expect(folded).toMatchObject({
      id: picked.id,
      refusedOrgId: organizationId,
      officialName: "organization A",
    });
    expect(
      first(
        await t.db.select().from(candidateRefusals).where(eq(candidateRefusals.id, nameOnly.id)),
      ),
    ).toMatchObject({ refusedOrgId: null });
    expect(
      first(
        await t.db.select().from(candidateRefusals).where(eq(candidateRefusals.id, nameOnly.id)),
      ).revokedAt,
    ).toBeInstanceOf(Date);
    expect((await listCandidateRefusals(t.db, person.id)).map((row) => row.id)).toEqual([
      boundRow.id,
      picked.id,
    ]);
  });

  it("dismissal hides an organization across all current and future spellings for one person, is idempotent and rejects missing records without writes (AC9)", async () => {
    const person = await seedPerson();
    const yugen = await seedOrg("有限会社Hoge");
    const formRow = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "株式会社Hoge",
    });
    expect(formRow.refusedOrgId).toBeNull();
    expect(await listCandidateRefusalSuggestions(t.db, person.id)).toEqual([
      {
        refusalId: formRow.id,
        suggestions: [{ organizationId: yugen, officialName: "有限会社Hoge" }],
      },
    ]);

    const recorded = await dismissCandidateRefusalSuggestion(t.db, {
      personId: person.id,
      organizationId: yugen,
    });
    const again = await dismissCandidateRefusalSuggestion(t.db, {
      personId: person.id,
      organizationId: yugen,
    });
    expect(again.id).toBe(recorded.id);
    expect(await dismissals()).toEqual([{ personId: person.id, dismissedOrgId: yugen }]);
    expect(await listCandidateRefusalSuggestions(t.db, person.id)).toEqual([]);

    // A later row under another spelling (a containment) is near the same
    // org — and still not offered it.
    const laterRow = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Hoge Solutions",
    });
    expect(laterRow.refusedOrgId).toBeNull();
    expect(await listCandidateRefusalSuggestions(t.db, person.id)).toEqual([]);
    // Another person's same words: the pair is theirs to answer.
    const other = await seedPerson("Other");
    const otherRow = await addCandidateRefusal(t.db, {
      personId: other.id,
      companyName: "株式会社Hoge",
    });
    expect(await listCandidateRefusalSuggestions(t.db, other.id)).toEqual([
      {
        refusalId: otherRow.id,
        suggestions: [{ organizationId: yugen, officialName: "有限会社Hoge" }],
      },
    ]);

    await expectRefusal(
      dismissCandidateRefusalSuggestion(t.db, { personId: person.id, organizationId: "garbage" }),
      "refused_org_not_found",
    );
    await expectRefusal(
      dismissCandidateRefusalSuggestion(t.db, {
        personId: person.id,
        organizationId: randomUUID(),
      }),
      "refused_org_not_found",
    );
    await expectRefusal(
      dismissCandidateRefusalSuggestion(t.db, { personId: randomUUID(), organizationId: yugen }),
      "person_not_found",
    );
    expect(await dismissals()).toHaveLength(1);
  });

  it("dismissal prevents automatic binding after a rename while identical words still bind for another person (AC10)", async () => {
    // Only a RENAME can reach a dismissed pair: a registration's id is new,
    // so no dismissal of it can exist — the registration arm of the late
    // match is unaffected by construction.
    const person = await seedPerson();
    const other = await seedPerson("Other");
    const yugen = await seedOrg("有限会社Newco");
    const declined = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "株式会社Newco",
    });
    const accepted = await addCandidateRefusal(t.db, {
      personId: other.id,
      companyName: "株式会社Newco",
    });
    expect([declined.refusedOrgId, accepted.refusedOrgId]).toEqual([null, null]);
    await dismissCandidateRefusalSuggestion(t.db, { personId: person.id, organizationId: yugen });

    await renameOrganization(t.db, { organizationId: yugen }, { name: "株式会社Newco" });

    expect(await listCandidateRefusals(t.db, person.id)).toMatchObject([
      { id: declined.id, refusedOrgId: null, officialName: null },
    ]);
    expect(await listCandidateRefusals(t.db, other.id)).toMatchObject([
      { id: accepted.id, refusedOrgId: yugen, officialName: "株式会社Newco" },
    ]);
    // The dismissed org is not offered either — the person answered.
    expect(await listCandidateRefusalSuggestions(t.db, person.id)).toEqual([]);
  });

  it("explicit selection or typing a unique certain name still binds a previously dismissed pair (AC11)", async () => {
    const person = await seedPerson();
    const hoge = await seedOrg("株式会社Hoge");
    await dismissCandidateRefusalSuggestion(t.db, { personId: person.id, organizationId: hoge });

    const typed = await addCandidateRefusal(t.db, { personId: person.id, companyName: "Hoge" });
    expect(typed).toMatchObject({
      refusedOrgId: hoge,
      companyName: "Hoge",
      officialName: "株式会社Hoge",
    });
    await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: typed.id });
    const picked = await addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: hoge });
    expect(picked.refusedOrgId).toBe(hoge);
    expect(picked.id).not.toBe(typed.id);
  });
});
