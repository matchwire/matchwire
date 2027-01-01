import { CANDIDATE_PROFILE_VERSION, REPLY_ASSIST_NOTICE_VERSION } from "@matchwire/schema";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deletePerson } from "./delete-person";
import {
  grantReplyAssistConsent,
  hasReplyAssistConsent,
  ReplyAssistConsentRefusedError,
  withdrawReplyAssistConsent,
} from "./reply-assist-consent";
import { persons, replyAssistConsents } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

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

async function seedPerson(name = "Hana Reader") {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
}

const rowsOf = async (personId: string) =>
  await t.db
    .select()
    .from(replyAssistConsents)
    .where(eq(replyAssistConsents.personId, personId))
    .orderBy(asc(replyAssistConsents.grantedAt), asc(replyAssistConsents.id));

const current = { noticeVersion: REPLY_ASSIST_NOTICE_VERSION };

describe("the consent to reply assistance", () => {
  it("does not stand for a person who never consented, and a garbage id reads the same", async () => {
    const person = await seedPerson();
    expect(await hasReplyAssistConsent(t.db, person.id)).toBe(false);
    expect(await hasReplyAssistConsent(t.db, "not-a-uuid")).toBe(false);
    expect(await rowsOf(person.id)).toHaveLength(0);
  });

  it("stands after the person consents to the notice in force, for that person alone, and a repeat writes nothing", async () => {
    const person = await seedPerson();
    const other = await seedPerson("Other Person");
    await grantReplyAssistConsent(t.db, { personId: person.id, ...current });
    await grantReplyAssistConsent(t.db, { personId: person.id, ...current });
    expect(await hasReplyAssistConsent(t.db, person.id)).toBe(true);
    expect(await hasReplyAssistConsent(t.db, other.id)).toBe(false);
    const rows = await rowsOf(person.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      noticeVersion: REPLY_ASSIST_NOTICE_VERSION,
      withdrawnAt: null,
    });
  });

  it("refuses a notice other than the one in force and an unknown person, writing nothing", async () => {
    const person = await seedPerson();
    for (const noticeVersion of ["0", "", "x".repeat(300)]) {
      const refusal = await grantReplyAssistConsent(t.db, {
        personId: person.id,
        noticeVersion,
      }).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ReplyAssistConsentRefusedError);
      expect((refusal as ReplyAssistConsentRefusedError).reason).toBe("stale_notice");
    }
    for (const personId of ["not-a-uuid", "00000000-0000-4000-8000-000000000000"]) {
      const refusal = await grantReplyAssistConsent(t.db, { personId, ...current }).catch(
        (error: unknown) => error,
      );
      expect((refusal as ReplyAssistConsentRefusedError).reason).toBe("person_not_found");
    }
    expect(await t.db.select().from(replyAssistConsents)).toHaveLength(0);
  });

  it("stops when the person stops it, keeps the stopped row, and a second stop writes nothing", async () => {
    const person = await seedPerson();
    await grantReplyAssistConsent(t.db, { personId: person.id, ...current });
    expect(await withdrawReplyAssistConsent(t.db, { personId: person.id })).toBe(true);
    expect(await hasReplyAssistConsent(t.db, person.id)).toBe(false);
    expect(await withdrawReplyAssistConsent(t.db, { personId: person.id })).toBe(false);
    expect(await withdrawReplyAssistConsent(t.db, { personId: "not-a-uuid" })).toBe(false);
    const rows = await rowsOf(person.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.withdrawnAt).toBeInstanceOf(Date);
  });

  it("consenting again after a stop appends a new row and leaves the stopped one as it was", async () => {
    const person = await seedPerson();
    await grantReplyAssistConsent(t.db, { personId: person.id, ...current });
    await withdrawReplyAssistConsent(t.db, { personId: person.id });
    const [stopped] = await rowsOf(person.id);
    await grantReplyAssistConsent(t.db, { personId: person.id, ...current });
    expect(await hasReplyAssistConsent(t.db, person.id)).toBe(true);
    const rows = await rowsOf(person.id);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === stopped?.id)).toEqual(stopped);
    expect(rows.filter((row) => row.withdrawnAt === null)).toHaveLength(1);
  });

  it("a consent to an earlier notice does not stand, and consenting to the notice in force stops it and appends", async () => {
    const person = await seedPerson();
    // An earlier notice's row can only be seeded directly: the writer refuses every version but the one in force.
    await t.db.insert(replyAssistConsents).values({ personId: person.id, noticeVersion: "0" });
    expect(await hasReplyAssistConsent(t.db, person.id)).toBe(false);
    await grantReplyAssistConsent(t.db, { personId: person.id, ...current });
    expect(await hasReplyAssistConsent(t.db, person.id)).toBe(true);
    const rows = await rowsOf(person.id);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.noticeVersion === "0")?.withdrawnAt).toBeInstanceOf(Date);
    expect(rows.find((row) => row.noticeVersion === REPLY_ASSIST_NOTICE_VERSION)?.withdrawnAt).toBe(
      null,
    );
  });

  it("two consents at once leave one standing row", async () => {
    const person = await seedPerson();
    await Promise.all([
      grantReplyAssistConsent(t.db, { personId: person.id, ...current }),
      grantReplyAssistConsent(t.db, { personId: person.id, ...current }),
    ]);
    expect(await rowsOf(person.id)).toHaveLength(1);
  });

  it("the database refuses a second standing row for one person", async () => {
    const person = await seedPerson();
    await grantReplyAssistConsent(t.db, { personId: person.id, ...current });
    const error = await t.db
      .insert(replyAssistConsents)
      .values({ personId: person.id, noticeVersion: REPLY_ASSIST_NOTICE_VERSION })
      .then(
        () => undefined,
        (e: unknown) => e as Error & { cause?: Error },
      );
    expect(`${error?.message} ${error?.cause?.message ?? ""}`).toMatch(
      /reply_assist_consents_active_unique/,
    );
  });

  it("the rows die with their person", async () => {
    const person = await seedPerson();
    await grantReplyAssistConsent(t.db, { personId: person.id, ...current });
    await withdrawReplyAssistConsent(t.db, { personId: person.id });
    await grantReplyAssistConsent(t.db, { personId: person.id, ...current });
    await deletePerson(t.db, person.id);
    expect(await rowsOf(person.id)).toHaveLength(0);
  });
});
