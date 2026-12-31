import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  LegalAcceptanceRefusedError,
  listLegalAcceptancesForPerson,
  recordLegalAcceptance,
} from "./legal-acceptance";
import { legalAcceptances, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Acceptance Person" } };

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

async function seedPerson() {
  return first(
    await t.db.insert(persons).values({ name: "Acceptance Person", resume }).returning(),
  );
}

const TERMS = {
  kind: "terms" as const,
  version: "rev-initial",
  url: "https://legal.example/terms",
};
const PRIVACY = {
  kind: "privacy" as const,
  version: "rev-initial",
  url: "https://legal.example/privacy",
};

describe("recordLegalAcceptance", () => {
  it("appends one row per document sharing entrance/realm/instant (AC3: who, when, which)", async () => {
    const person = await seedPerson();
    const before = new Date();
    const events = await recordLegalAcceptance(t.db, {
      personId: person.id,
      realm: "candidate",
      entrance: "email",
      documents: [TERMS, PRIVACY],
    });
    const after = new Date();

    expect(events).toHaveLength(2);
    // The stored rows are the receipt.
    const rows = await t.db.select().from(legalAcceptances);
    expect(rows.map((row) => row.id).sort()).toEqual(events.map((event) => event.id).sort());
    for (const row of rows) {
      expect(row.provenance).toBe("provided");
      // Who: the rows carry the person's subject token (join while they live).
      expect(row.personToken).toBe(person.subjectToken);
      expect(row.realm).toBe("candidate");
      expect(row.entrance).toBe("email");
      // When: server-fixed, one shared instant for the ceremony.
      expect(row.occurredAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(row.occurredAt.getTime()).toBeLessThanOrEqual(after.getTime());
      expect(row.occurredAt.getTime()).toBe(rows[0]?.occurredAt.getTime());
    }
    // Which identified document: kind + opaque version + presented URL.
    expect(
      rows.map((row) => [row.documentKind, row.documentVersion, row.documentUrl]).sort(),
    ).toEqual([
      ["privacy", "rev-initial", "https://legal.example/privacy"],
      ["terms", "rev-initial", "https://legal.example/terms"],
    ]);

    // The returned events carry the same facts, in the order of the documents.
    expect(
      events.map((e) => [e.personToken, e.documentKind, e.documentVersion, e.occurredAt]),
    ).toEqual([
      [person.subjectToken, "terms", "rev-initial", rows[0]?.occurredAt],
      [person.subjectToken, "privacy", "rev-initial", rows[0]?.occurredAt],
    ]);

    // The fold's read joins back through the person id.
    const listed = await listLegalAcceptancesForPerson(t.db, person.id);
    expect(listed).toHaveLength(2);
  });

  it("appends without dedupe", async () => {
    const person = await seedPerson();
    await recordLegalAcceptance(t.db, {
      personId: person.id,
      realm: "candidate",
      entrance: "email",
      documents: [TERMS],
    });
    await recordLegalAcceptance(t.db, {
      personId: person.id,
      realm: "candidate",
      entrance: "email",
      documents: [{ ...TERMS, version: "rev-amended" }],
    });
    const listed = await listLegalAcceptancesForPerson(t.db, person.id);
    expect(listed).toHaveLength(2);
  });

  it("refuses an unknown person and writes nothing — garbage and missing are indistinguishable", async () => {
    for (const personId of ["not-a-uuid", "99999999-9999-4999-8999-999999999999"]) {
      const refusal = await recordLegalAcceptance(t.db, {
        personId,
        realm: "candidate",
        entrance: "email",
        documents: [TERMS],
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(LegalAcceptanceRefusedError);
      expect((refusal as LegalAcceptanceRefusedError).reason).toBe("person_not_found");
    }
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
  });

  it("refuses an empty document set before touching the DB", async () => {
    const person = await seedPerson();
    await expect(
      recordLegalAcceptance(t.db, {
        personId: person.id,
        realm: "candidate",
        entrance: "email",
        documents: [],
      }),
    ).rejects.toThrow();
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(0);
  });

  it("rows are append-only: UPDATE and DELETE are refused by the capture trigger", async () => {
    const person = await seedPerson();
    const [event] = await recordLegalAcceptance(t.db, {
      personId: person.id,
      realm: "candidate",
      entrance: "magic_link",
      documents: [TERMS],
    });
    const id = (event as NonNullable<typeof event>).id;
    // Drizzle wraps the pg error; the trigger text lives on `cause` (the
    // capture-layer suite's expectDbError shape).
    const failure = async (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (e: unknown) => e as Error & { cause?: Error },
      );
    const updateError = await failure(
      t.db
        .update(legalAcceptances)
        .set({ documentVersion: "tampered" })
        .where(eq(legalAcceptances.id, id)),
    );
    expect(`${updateError?.message} ${updateError?.cause?.message ?? ""}`).toMatch(/append-only/);
    const deleteError = await failure(
      t.db.delete(legalAcceptances).where(eq(legalAcceptances.id, id)),
    );
    expect(`${deleteError?.message} ${deleteError?.cause?.message ?? ""}`).toMatch(/append-only/);
    expect(await t.db.select().from(legalAcceptances)).toHaveLength(1);
  });

  it("admits both revision entrances through the widened CHECK (migration 0163)", async () => {
    const person = await seedPerson();
    // The interstitial's two ceremonies: an acknowledged notice and a
    // re-consent, appended over the existing creation row. The CHECK swap
    // (migration 0163) is what lets these rows land at all.
    await recordLegalAcceptance(t.db, {
      personId: person.id,
      realm: "candidate",
      entrance: "email",
      documents: [TERMS],
    });
    await recordLegalAcceptance(t.db, {
      personId: person.id,
      realm: "candidate",
      entrance: "revision_notice",
      documents: [{ ...TERMS, version: "rev-2" }],
    });
    await recordLegalAcceptance(t.db, {
      personId: person.id,
      realm: "staff",
      entrance: "revision_consent",
      documents: [{ ...TERMS, version: "rev-3" }, PRIVACY],
    });
    const rows = await t.db.select().from(legalAcceptances);
    expect(rows.map((row) => row.entrance).sort()).toEqual([
      "email",
      "revision_consent",
      "revision_consent",
      "revision_notice",
    ]);
  });

  it("survives the person's erasure unlinkably (pseudonymous_survivor)", async () => {
    const person = await seedPerson();
    await recordLegalAcceptance(t.db, {
      personId: person.id,
      realm: "candidate",
      entrance: "social",
      documents: [TERMS],
    });
    await t.db.delete(persons).where(eq(persons.id, person.id));
    const rows = await t.db.select().from(legalAcceptances);
    expect(rows).toHaveLength(1);
    // The person row is gone; the token no longer joins to anyone.
    expect(await listLegalAcceptancesForPerson(t.db, person.id)).toBeNull();
  });
});
