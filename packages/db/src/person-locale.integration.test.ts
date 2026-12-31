import { repeatUpgrade } from "./testing/initial-schema";
import type { CandidateProfile, SupportedLocale } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getPersonLocale, setPersonLocale } from "./candidate-profile";
import { persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
} as CandidateProfile;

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
  return first(await t.db.insert(persons).values({ name: "Test Person", resume }).returning());
}

describe("setPersonLocale", () => {
  it("defaults existing/new persons to en and persists a supported locale", async () => {
    const person = await seedPerson();
    expect(person.locale).toBe("en");
    await setPersonLocale(t.db, { personId: person.id, locale: "zh-Hant" });
    const [updated] = await t.db.select().from(persons);
    expect(updated?.locale).toBe("zh-Hant");
  });

  it("keeps the migrated English fallback and leaves unknown out-of-band values alone", async () => {
    await t.db.insert(persons).values([
      { name: "French", resume, locale: "en" },
      { name: "Spanish", resume, locale: "en" },
      { name: "Unknown", resume, locale: "x-private" },
    ]);
    await repeatUpgrade(t);
    const rows = await t.db.select({ name: persons.name, locale: persons.locale }).from(persons);
    expect(Object.fromEntries(rows.map((row) => [row.name, row.locale]))).toEqual({
      French: "en",
      Spanish: "en",
      Unknown: "x-private",
    });
  });

  it("rejects unsupported values before writing", async () => {
    const person = await seedPerson();
    await expect(
      setPersonLocale(t.db, {
        personId: person.id,
        locale: "de" as SupportedLocale,
      }),
    ).rejects.toThrow();
    const [unchanged] = await t.db.select().from(persons);
    expect(unchanged?.locale).toBe("en");
  });

  it("refuses a nonexistent person without writing", async () => {
    const person = await seedPerson();
    await expect(
      setPersonLocale(t.db, { personId: "00000000-0000-4000-8000-00000000dead", locale: "ja" }),
    ).rejects.toThrow(/does not exist/);
    const [unchanged] = await t.db.select().from(persons).where(eq(persons.id, person.id));
    expect(unchanged?.locale).toBe("en");
  });
});

describe("getPersonLocale", () => {
  it("answers each of the four supported locales as saved", async () => {
    const person = await seedPerson();
    for (const locale of ["en", "ja", "zh-Hans", "zh-Hant"] as const) {
      await setPersonLocale(t.db, { personId: person.id, locale });
      expect(await getPersonLocale(t.db, { personId: person.id })).toBe(locale);
    }
  });

  it("answers null for a person that does not exist and for an id that is not a uuid", async () => {
    await seedPerson();
    expect(await getPersonLocale(t.db, { personId: "00000000-0000-4000-8000-00000000dead" })).toBe(
      null,
    );
    expect(await getPersonLocale(t.db, { personId: "not-a-uuid" })).toBe(null);
  });

  it("answers null for a stored value outside the supported vocabulary — the caller owns the fallback", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Unknown", resume, locale: "x-private" })
        .returning(),
    );
    expect(await getPersonLocale(t.db, { personId: person.id })).toBe(null);
  });
});
