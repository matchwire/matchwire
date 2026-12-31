import { randomUUID } from "node:crypto";
import {
  addCandidateRefusal,
  closeDb,
  consentRecords,
  createImportSources,
  getDb,
  grantConsent,
  grantMaterialShareByAnswer,
  organizations,
  persons,
  recordSharingEndMaterialClosures,
  revokeCandidateRefusal,
  setMaterialDisclosurePolicy,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadPrivacyLedger } from "./privacy-ledger.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * With a real database (ADR-0056), the ledger read composes the five choke
 * reads into one page: the streams arrive through their own seams, the R2
 * exclusions apply against real rows, and the total counts what the page
 * shape shows.
 */

let t: TestDb;
let previousDbUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

async function seed() {
  const [person] = await t.db
    .insert(persons)
    .values({
      name: "Hana Record",
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Record" } },
    })
    .returning();
  const [orgA] = await t.db.insert(organizations).values({ name: "Company A" }).returning();
  const [orgB] = await t.db.insert(organizations).values({ name: "Company B" }).returning();
  const hasSeedFailed = person === undefined || orgA === undefined || orgB === undefined;
  if (hasSeedFailed) {
    throw new Error("seed failed");
  }
  return { person, orgA, orgB };
}

describe("loadPrivacyLedger", () => {
  it("merges the five streams newest first, applies the R2 exclusions, and counts the rest", async () => {
    const { person, orgA, orgB } = await seed();
    const db = getDb();
    // consent: the name opens toward A (hand-written, no trigger).
    await grantConsent(db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: orgA.id,
      level: "full",
    });
    // designation: designate B, revoke, designate again by typed words — two facts.
    const first = await addCandidateRefusal(db, { personId: person.id, refusedOrgId: orgB.id });
    await revokeCandidateRefusal(db, { personId: person.id, refusalId: first.id });
    await addCandidateRefusal(db, { personId: person.id, companyName: "Unregistered Trading" });
    const [material] = await createImportSources(db, {
      personId: person.id,
      sources: [{ kind: "file_document", ref: "imports/test/resume.pdf", label: "Resume" }],
    });
    if (material === undefined) throw new Error("material seed failed");
    await setMaterialDisclosurePolicy(db, {
      personId: person.id,
      actorPersonId: person.id,
      materialId: material.id,
      policy: "on_match",
    });
    await grantMaterialShareByAnswer(db, {
      personId: person.id,
      actorPersonId: person.id,
      materialId: material.id,
      granteeOrganizationId: orgA.id,
    });
    // clock: the pair closes — both legs at one instant, the consent leg's row
    // carrying the trigger exactly as the sweep writes it.
    const closedAt = new Date(Date.now() + 1_000);
    await t.db.transaction(async (tx) => {
      const closed = await recordSharingEndMaterialClosures(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId: orgA.id,
        occurredAt: closedAt,
      });
      expect(closed).toEqual({ closed: 1 });
      await tx.insert(consentRecords).values({
        provenance: "provided",
        occurredAt: closedAt,
        personToken: person.subjectToken,
        granteeOrganizationId: orgA.id,
        kind: "withdrawn",
        level: null,
        endTrigger: "engagement_ended",
      });
    });

    const page = await loadPrivacyLedger(person.id, { page: 1, pageSize: 50 });
    if (page === null) throw new Error("ledger read returned null for a live person");
    expect(page).toMatchObject({ page: 1, pageCount: 1 });
    expect(page.total).toBe(page.entries.length);

    // Newest first, in one order across every stream.
    const stamps = page.entries.map((entry) => entry.entry.occurredAt);
    expect([...stamps].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))).toEqual(stamps);

    // The consent side tells the closure; the material side's clock row is gone.
    const consent = page.entries.flatMap((entry) =>
      entry.type === "consent" ? [entry.entry] : [],
    );
    expect(consent.map((row) => [row.kind, row.endTrigger])).toEqual([
      ["withdrawn", "engagement_ended"],
      ["granted", null],
    ]);
    const materialRows = page.entries.flatMap((entry) =>
      entry.type === "material" ? [entry.entry] : [],
    );
    expect(materialRows.map((row) => row.verb)).toEqual(["company_granted"]);
    expect(materialRows[0]).toMatchObject({
      organizationName: "Company A",
      materialLabel: "Resume",
      grantTrigger: "request",
    });
    // Both designations are rows, in the person's words; the revocation is not.
    const refusals = page.entries.flatMap((entry) =>
      entry.type === "refusal" ? [entry.entry.companyName] : [],
    );
    expect(refusals).toEqual(["Unregistered Trading", "Company B"]);
    expect(page.entries.filter((entry) => entry.type === "request")).toEqual([]);
    expect(page.entries.filter((entry) => entry.type === "contact")).toEqual([]);

    // The rail's read: three rows, the same total.
    const rail = await loadPrivacyLedger(person.id, { page: 1, pageSize: 3 });
    expect(rail?.entries).toHaveLength(3);
    expect(rail?.total).toBe(page.total);
    expect(rail?.pageCount).toBe(Math.ceil(page.total / 3));
  });

  it("answers null for a person who is gone, and empty page 1/1 for a person with no history", async () => {
    const { person } = await seed();
    expect(await loadPrivacyLedger(randomUUID(), { page: 1, pageSize: 50 })).toBeNull();
    expect(await loadPrivacyLedger("not-a-uuid", { page: 1, pageSize: 50 })).toBeNull();
    expect(await loadPrivacyLedger(person.id, { page: 3, pageSize: 50 })).toEqual({
      entries: [],
      total: 0,
      page: 1,
      pageCount: 1,
    });
  });
});
